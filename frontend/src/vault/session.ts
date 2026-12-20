import { privateFetch } from './transport'
import { computed, ref } from 'vue'
import { getSessionUser } from '@/boot/session'
import { siteOrigin } from '../native/site'
import { photosBackup } from '../native/backup'
import { exportMaster, type VaultKey } from './crypto'

// Locked accounts still require encrypted uploads. Unknown status must fail closed.
const enrollment = ref<{ site: string; user: string; enabled: boolean } | null>(null)
export const enrolled = computed(() => {
  const state = enrollment.value
  return state && state.site === siteOrigin() && state.user === getSessionUser() ? state.enabled : null
})

export async function checkEnrollment() {
  try {
    await vaultCall('status')
    return enrolled.value
  } catch {
    enrollment.value = null
    return null
  }
}

export const visible = ref(false)
export const unlocked = ref(false)
export const backupFailed = ref(false)
let active: { user: string; site: string; key: VaultKey } | null = null
let waiting: ((ok: boolean) => void)[] = []

export async function vaultCall<T>(method: string, data: object = {}): Promise<T> {
  const site = siteOrigin()
  const response = await privateFetch('/api/method/photos.api.vault.' + method, {
    method: 'POST',
    cache: 'no-store',
    headers: { 'Content-Type': 'application/json', 'X-Frappe-CSRF-Token': window.csrf_token ?? '' },
    body: JSON.stringify(data),
  })
  if (!response.ok) throw new Error(__('Could not reach Photos. Try again.'))
  const { message } = await response.json()
  if (message === undefined) throw new Error(__('Unexpected response from Photos'))
  if (method === 'status') {
    if (!message?.user || message.user !== getSessionUser() || site !== siteOrigin() ||
        (message.envelope !== null && !message.envelope)) throw new Error(__('Invalid encryption status'))
    if (message.envelope || !enrolled.value)
      enrollment.value = { site, user: message.user, enabled: !!message.envelope }
  }
  return message
}

export function lock() {
  active = null
  unlocked.value = false
  backupFailed.value = false
}

export function currentKey() {
  if (active && (active.user !== getSessionUser() || active.site !== siteOrigin())) lock()
  if (!active) throw new Error(__('Unlock Photos first'))
  return active.key
}

export async function provisionBackup() {
  const key = currentKey()
  const { plugin } = await photosBackup()
  const encoded = await exportMaster(key)
  if (!active || currentKey() !== key) throw new Error(__('Account changed'))
  await plugin.setVaultKey({ key: encoded, user: active.user, site: active.site })
}

export async function unlockBackup() {
  if (!(await requestUnlock())) return false
  if (backupFailed.value) {
    try {
      await provisionBackup()
      backupFailed.value = false
    } catch {
      return false
    }
  }
  return true
}

export function activate(key: VaultKey, user: string) {
  if (user !== getSessionUser()) throw new Error(__('Account changed. Reload Photos.'))
  enrollment.value = { site: siteOrigin(), user, enabled: true }
  active = { user, site: siteOrigin(), key }
  unlocked.value = true
}

export function finishUnlock() {
  waiting.splice(0).forEach((resolve) => resolve(true))
  closeVault()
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
window.addEventListener('pageshow', (event) => {
  if (event.persisted) window.location.reload()
})
window.addEventListener('focus', () => {
  if (active && active.user !== getSessionUser()) {
    closeVault()
    lock()
    window.location.reload()
  }
})
