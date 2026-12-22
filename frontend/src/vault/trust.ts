import { createStore, del, get, set } from 'idb-keyval'
import { photosShell } from '../native/shell'
import { siteOrigin } from '../native/site'
import { base64, decode, type VaultKey } from './crypto'

const native = Boolean(import.meta.env.VITE_NATIVE)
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
    if (!native) return { available: !!window.indexedDB, saved }
    const status = await (await photosShell()).plugin.vaultTrustStatus({ scope })
    return { available: status.available, saved: saved && status.saved && status.available }
  } catch {
    return { available: false, saved: false }
  }
}

async function remove(scope: string) {
  if (native) await (await photosShell()).plugin.forgetVaultKey({ scope })
  else await del(scope, store)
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
  await forgetDevice(site)
  if (!current()) throw new Error()
  localStorage.setItem(marker(site), scope)
  try {
    if (native) {
      await (await photosShell()).plugin.saveVaultKey({ scope, key: base64(key) })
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
