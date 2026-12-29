import { createStore, del, get, set } from 'idb-keyval'
import { photosShell } from '../native/shell'
import { siteOrigin } from '../native/site'
import { base64, decode, type VaultKey } from './crypto'
import { getSessionUser } from '@/boot/session'

const native = Boolean(import.meta.env.VITE_NATIVE)
const shared = (site: string) => 'photos.trust:' + site
const marker = (site: string) => {
  const user = native ? null : getSessionUser()
  return user ? shared(site) + '|' + user : shared(site)
}
const saving = 'saving:'
const held = (value: string | null) => !!value && !value.startsWith(saving)
export function hasDeviceKey(site: string) {
  return ownsDeviceKey(site) || held(localStorage.getItem(shared(site)))
}
export const ownsDeviceKey = (site: string) => held(localStorage.getItem(marker(site)))

export async function openDevice(site: string) {
  if (navigator.onLine === false) return
  try {
    const scope = localStorage.getItem(marker(site))
    if (!scope || !held(scope)) return
    const { saved, biometric } = await trustStatus(scope)
    if (saved && !biometric) return { scope, key: await restore(site, scope) }
  } catch {
    return
  }
}

let prepared: { site: string; user: string | null; opened: ReturnType<typeof openDevice> } | undefined

export function prepareDevice() {
  prepared = { site: siteOrigin(), user: getSessionUser(), opened: openDevice(siteOrigin()) }
}

export function takeDevice(site: string, user: string) {
  const early = prepared
  prepared = undefined
  if (early?.site === site && early.user === user) return early.opened
  void early?.opened.then((opened) => opened?.key.fill(0))
  return openDevice(site)
}

export async function maySignOut(action: 'lock' | 'signOut' = 'lock', confirmed = false) {
  try {
    if (!hasDeviceKey(siteOrigin())) return true
  } catch { /* Check the account if storage is unavailable. */ }
  const { vaultStatus } = await import('./session')
  const account = await vaultStatus().catch(() => null)
  if (!account || (account.envelope && !account.second_way)) {
    const { toast } = await import('frappe-ui')
    toast.error(
      account
        ? __('This device holds the only key to your photos. Create a passkey or a Photos password in Settings, then Security, before you lock Photos or sign out.')
        : __('Could not check your photo key. Connect to the internet and try again.'),
    )
    return false
  }
  let message = confirmed ? '' : reopenWarning()
  if (message && (await import('../data/actions')).libraryDownload.running) message += ' ' + __('Your download will stop.')
  return !message || (await import('./confirmForget')).confirmForget(message, action === 'signOut')
}

export function reopenWarning(site = siteOrigin()) {
  try {
    if (!hasDeviceKey(site)) return ''
  } catch { /* Show the warning if storage is unavailable. */ }
  return __('You will need your passkey, your Photos password or another device to open your photos again.')
}

const store = createStore('photos-trust', 'keys')
const utf8 = new TextEncoder()

export async function trustScope(site: string, user: string, envelope: string) {
  const data = utf8.encode(JSON.stringify([site, user, envelope]))
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', data))
  return Array.from(digest, (x) => x.toString(16).padStart(2, '0')).join('')
}

export async function trustStatus(scope: string) {
  try {
    const site = siteOrigin()
    if (marker(site) !== shared(site) && localStorage.getItem(shared(site)) === scope) {
      localStorage.setItem(marker(site), scope)
      localStorage.removeItem(shared(site))
    }
    const mark = localStorage.getItem(marker(site))
    const saved = mark === scope
    const changed = held(mark) && !saved
    if (!native) return { available: !!window.indexedDB, saved, changed, biometric: false }
    const status = await (await photosShell()).plugin.vaultTrustStatus({ scope })
    return {
      available: status.available,
      saved: saved && status.saved,
      changed,
      biometric: status.biometric ?? true,
    }
  } catch {
    return { available: false, saved: false, changed: false, biometric: false }
  }
}

async function remove(scope: string) {
  if (native) await (await photosShell()).plugin.forgetVaultKey({ scope })
  else await del(scope, store)
}

// Manual lock keeps an existing biometric gate. Logout always forgets the key.
export async function lockDevice() {
  try {
    const scope = native && localStorage.getItem(marker(siteOrigin()))
    if (scope && (await trustStatus(scope)).biometric) return
  } catch {
    // Lock even if storage is unavailable.
  }
  await forgetDevice()
}

export async function forgetDevice(site = siteOrigin()) {
  try {
    const scope = localStorage.getItem(marker(site))
    localStorage.removeItem(marker(site))
    if (scope) await remove(scope.replace(/^saving:/, ''))
    await (await import('./packets')).forgetPackets()
  } catch {
    // Storage failures must not prevent logout.
  }
}

export async function remember(site: string, scope: string, key: VaultKey, current: () => boolean) {
  // A missing or invalidated device key must not silently drop a biometric requirement.
  const previous = localStorage.getItem(marker(site))
  const replaced = native && held(previous) ? previous : null
  if (!current() || replaced === scope) throw new Error()
  if (!native && previous && previous !== scope && held(previous)) await remove(previous).catch(() => {})
  const status = replaced ? await trustStatus(replaced) : null
  const biometric = !!status && (!status.saved || status.biometric)
  // Only publish the marker after the key write completes. Interrupted first
  // writes may be retried because no registration request has been sent yet.
  const pending = replaced ?? saving + scope
  if (!replaced) localStorage.setItem(marker(site), pending)
  try {
    if (native) {
      await (await photosShell()).plugin.saveVaultKey({ scope, key: base64(key), biometric })
    } else {
      const wrap = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt'])
      const iv = crypto.getRandomValues(new Uint8Array(12))
      const body = await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: utf8.encode(scope) }, wrap, key)
      await set(scope, { wrap, iv, body }, store)
    }
    if (!current() || localStorage.getItem(marker(site)) !== pending) throw new Error()
    localStorage.setItem(marker(site), scope)
  } catch (error) {
    if (!replaced && localStorage.getItem(marker(site)) === pending) localStorage.removeItem(marker(site))
    await remove(scope).catch(() => {})
    throw error
  }
  if (replaced) await remove(replaced).catch(() => {})
}

export async function restore(site: string, scope: string) {
  if (localStorage.getItem(marker(site)) !== scope) throw new Error()
  let key: VaultKey
  if (native) {
    const result = await (await photosShell()).plugin.unlockVaultKey({ scope, title: __('Unlock Photos') })
    key = decode(result.key, 32)
  } else {
    const { wrap, iv, body } = await get(scope, store)
    key = new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv, additionalData: utf8.encode(scope) }, wrap, body))
  }
  if (key.length !== 32 || !key.some(Boolean) || localStorage.getItem(marker(site)) !== scope) {
    key.fill(0)
    throw new Error()
  }
  return key
}

export async function changeBiometrics(scope: string, key: VaultKey, biometric: boolean) {
  const site = siteOrigin()
  const { plugin } = await photosShell()
  if (!native || localStorage.getItem(marker(site)) !== scope) throw new Error()
  if (!biometric) {
    const verified = await restore(site, scope)
    try {
      if (!verified.every((byte, i) => key[i] === byte)) throw new Error()
    } finally {
      verified.fill(0)
    }
  }
  if (site !== siteOrigin() || !key.some(Boolean) || localStorage.getItem(marker(site)) !== scope)
    throw new Error()
  await plugin.saveVaultKey({ scope, key: base64(key), biometric })
}
