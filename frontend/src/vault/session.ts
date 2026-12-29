import { privateCall } from './transport'
import { computed, ref, watch } from 'vue'
import { getSessionUser } from '@/boot/session'
import { offline } from '../native/offline'
import { siteOrigin } from '../native/site'
import { photosBackup } from '../native/backup'
import { base64, type VaultKey } from './crypto'

// Locked accounts still require encrypted uploads. Unknown status must fail closed.
const enrollment = ref<{ site: string; user: string; enabled: boolean } | null>(null)
export const enrolled = computed(() => {
  const state = enrollment.value
  return state && state.site === siteOrigin() && state.user === getSessionUser() ? state.enabled : null
})

export const mayBeLocked = computed(() => enrolled.value ?? Boolean(offline.value))

export async function checkEnrollment() {
  try {
    await vaultStatus()
    return enrolled.value
  } catch {
    enrollment.value = null
    return null
  }
}

export const visible = ref(false)
export const unlocked = ref(false)
export const settling = ref(false)
export const settled = () =>
  new Promise<void>((resolve) => {
    if (!settling.value) return resolve()
    const done = () => {
      clearTimeout(timer)
      stop()
      resolve()
    }
    const timer = setTimeout(done, 5000)
    const stop = watch(settling, (value) => value || done())
  })
export const backupFailed = ref(false)
let active: { user: string; site: string; key: VaultKey; envelope: string } | null = null
let waiting: ((ok: boolean) => void)[] = []

export const vaultCall = <T>(method: string, data?: object) =>
  privateCall<T>('photos.api.vault.' + method, data)

type Status = { user: string; envelope: string | null; passkeys?: string[]; password?: boolean; recovery_saved?: boolean; second_way?: boolean; sharing?: { public_key: string; private_key: string } | null }
let early: Promise<Status | null> | null = null

export function prepareStatus() {
  const request = vaultCall<Status>('status').catch(() => null)
  early = request
  setTimeout(() => early === request && (early = null), 10000)
}

export async function vaultStatus() {
  const site = siteOrigin()
  const prepared = early
  early = null
  const account = ((await prepared) ?? (await vaultCall<Status>('status')))
  if (!account?.user || account.user !== getSessionUser() || site !== siteOrigin() ||
      (account.envelope !== null && !account.envelope)) throw new Error(__('Invalid encryption status'))
  // Never downgrade an enrolled session based on a stale response.
  if (account.envelope || !enrolled.value)
    enrollment.value = { site, user: account.user, enabled: !!account.envelope }
  return account
}

export function lock() {
  active?.key.fill(0)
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
  const key = active?.key
  if (!key) return false
  try {
    const { plugin } = await photosBackup()
    if (!active || currentKey() !== key) return false
    await plugin.setVaultKey({ key: base64(key), user: active.user, site: active.site })
    if (active?.key !== key) return false
    backupFailed.value = false
    return true
  } catch {
    if (active?.key === key) backupFailed.value = true
    return false
  }
}

export async function unlockBackup() {
  return (await requestUnlock()) && (!backupFailed.value || provisionBackup())
}

export function activeEnvelope() {
  currentKey()
  if (!active!.envelope) throw new Error(__('Connect to the internet and try again.'))
  return active!.envelope
}

export const unreachable = (error: unknown) => {
  const { status } = error as { status?: number }
  return !status || status >= 500
}

export function confirmLater(scope: string) {
  const key = currentKey()
  let checking = false
  const check = async () => {
    if (active?.key !== key || active.envelope) return stop()
    if (checking) return
    checking = true
    try {
      const { trustScope } = await import('./trust')
      const account = await vaultStatus()
      const same = account.envelope && scope === (await trustScope(siteOrigin(), account.user, account.envelope))
      if (active?.key !== key) return stop()
      if (!same) return refuse()
      const { registerSharing, useSharing } = await import('./albums')
      await useSharing(key, account.sharing).catch(() => {})
      if (active?.key !== key) return stop()
      active.envelope = account.envelope!
      stop()
      if (import.meta.env.VITE_NATIVE) void provisionBackup()
      void registerSharing(key).catch(() => {})
      void import('./copies').then(({ retireCopies }) => retireCopies(key)).catch(() => {})
    } catch (error) {
      if (active?.key === key && !unreachable(error)) refuse()
    } finally {
      checking = false
    }
  }
  const refuse = () => {
    stop()
    lock()
    window.location.reload()
  }
  const timer = setInterval(check, 15000)
  const unwatch = watch(offline, (now) => now || check())
  window.addEventListener('online', check)
  const stop = () => {
    clearInterval(timer)
    unwatch()
    window.removeEventListener('online', check)
  }
}

export function activate(key: VaultKey, user: string, envelope: string) {
  if (user !== getSessionUser()) throw new Error(__('Account changed. Reload Photos.'))
  enrollment.value = { site: siteOrigin(), user, enabled: true }
  active = { user, site: siteOrigin(), key, envelope }
  unlocked.value = true
}

function settleUnlock(ok: boolean) {
  visible.value = false
  waiting.splice(0).forEach((resolve) => resolve(ok))
}

export const closeVault = () => settleUnlock(false)
export const finishUnlock = () => settleUnlock(true)

export const asked = () => waiting.length > 0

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
