import { createStore, del, get, set } from 'idb-keyval'
import { nativePlatform } from '../native/platform'
import { photosShell } from '../native/shell'
import { siteOrigin } from '../native/site'
import { base64, decode, type VaultKey } from './crypto'

const native = Boolean(import.meta.env.VITE_NATIVE)
export const android = native && nativePlatform() === 'android'
const marker = (site: string) => 'photos.trust:' + site
const store = createStore('photos-trust', 'keys')
const utf8 = new TextEncoder()

export async function trustScope(site: string, user: string, envelope: string) {
  const data = utf8.encode(JSON.stringify([site, user, envelope]))
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', data))
  return Array.from(digest, (x) => x.toString(16).padStart(2, '0')).join('')
}

export async function trustStatus(scope: string) {
  try {
    const saved = localStorage.getItem(marker(siteOrigin())) === scope
    if (!native) return { available: !!window.indexedDB, saved, biometric: false }
    const status = await (await photosShell()).plugin.vaultTrustStatus({ scope })
    return {
      available: status.available,
      saved: saved && status.saved && (android || status.available),
      biometric: status.biometric ?? true,
    }
  } catch {
    return { available: false, saved: false, biometric: false }
  }
}

async function remove(scope: string) {
  if (native) await (await photosShell()).plugin.forgetVaultKey({ scope })
  else await del(scope, store)
}

// Manual lock keeps an existing biometric gate. Logout always forgets the key.
export async function lockDevice() {
  try {
    const scope = android && localStorage.getItem(marker(siteOrigin()))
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
    if (scope) await remove(scope)
  } catch {
    // Storage failures must not prevent logout.
  }
}

export async function remember(site: string, scope: string, key: VaultKey, current: () => boolean) {
  // A missing or invalidated Keystore key must not silently drop a biometric requirement.
  if (android && localStorage.getItem(marker(site)) === scope) throw new Error()
  await forgetDevice(site)
  if (!current()) throw new Error()
  localStorage.setItem(marker(site), scope)
  try {
    if (native) {
      await (await photosShell()).plugin.saveVaultKey({ scope, key: base64(key), biometric: !android })
    } else {
      const wrap = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt'])
      const iv = crypto.getRandomValues(new Uint8Array(12))
      const body = await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: utf8.encode(scope) }, wrap, key)
      await set(scope, { wrap, iv, body }, store)
    }
    if (!current() || localStorage.getItem(marker(site)) !== scope) throw new Error()
  } catch (error) {
    if (localStorage.getItem(marker(site)) === scope) localStorage.removeItem(marker(site))
    await remove(scope).catch(() => {})
    throw error
  }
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
  if (!android || localStorage.getItem(marker(site)) !== scope) throw new Error()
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
