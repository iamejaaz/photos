import { ref } from 'vue'
import { getSessionUser } from '@/boot/session'
import { siteOrigin } from '../native/site'
import { photosBackup } from '../native/backup'
import { exportMaster, type VaultKey } from './crypto'

export const visible = ref(false)
export const unlocked = ref(false)
export const backupFailed = ref(false)
let active: { user: string; site: string; key: VaultKey } | null = null
let waiting: ((ok: boolean) => void)[] = []

export async function vaultCall<T>(method: string, data: object = {}): Promise<T> {
  const response = await fetch('/api/method/photos.api.vault.' + method, {
    method: 'POST',
    cache: 'no-store',
    headers: { 'Content-Type': 'application/json', 'X-Frappe-CSRF-Token': window.csrf_token ?? '' },
    body: JSON.stringify(data),
  })
  if (!response.ok) throw new Error(__('Could not reach encrypted photos. Try again.'))
  const { message } = await response.json()
  if (message === undefined) throw new Error(__('Unexpected response from Photos'))
  return message
}

export function lock() {
  active = null
  unlocked.value = false
  backupFailed.value = false
}

export function currentKey() {
  if (active && (active.user !== getSessionUser() || active.site !== siteOrigin())) lock()
  if (!active) throw new Error(__('Unlock encrypted photos first'))
  return active.key
}

export async function provisionBackup() {
  const key = currentKey()
  const { plugin } = await photosBackup()
  const encoded = await exportMaster(key)
  if (!active || currentKey() !== key) throw new Error(__('Account changed'))
  await plugin.setVaultKey({ key: encoded, user: active.user, site: active.site })
}

export function activate(key: VaultKey, user: string) {
  if (user !== getSessionUser()) throw new Error(__('Account changed. Reload Photos.'))
  active = { user, site: siteOrigin(), key }
  unlocked.value = true
  waiting.splice(0).forEach((resolve) => resolve(true))
}

export function closeVault() {
  visible.value = false
  waiting.splice(0).forEach((resolve) => resolve(false))
}

export async function requestUnlock() {
  if (unlocked.value) {
    currentKey()
    return true
  }
  visible.value = true
  return new Promise<boolean>((resolve) => waiting.push(resolve))
}

window.addEventListener('pagehide', () => {
  closeVault()
  lock()
})
window.addEventListener('focus', () => {
  if (active && active.user !== getSessionUser()) {
    closeVault()
    lock()
  }
})
