import { createApp } from 'vue'

import { translationPlugin } from '@/boot/translation'

import { tokenStore } from './auth'
import { photosBackup, stopSiteBackup } from './backup'
import { watchExternalLinks } from './links'
import { setMediaSession, trimMediaCache } from './media'
import { clearOfflineData, offline, savedBoot, saveBoot, setOfflineUser } from './offline'
import { accessToken, setSessionLostHandler, setTokenRefreshedHandler, startSession, stopSession } from './session'
import { setActiveSite } from './site'
import { getSocket, startSocket } from './socket'
import { applyRememberedTheme } from './theme'
import SitePicker from './SitePicker.vue'
import { prepareStatus } from '../vault/session'
import { type Site, isAddingSite, reloadApp, rememberAccount, savedSite, siteProblem, siteStatus } from './sites'

type Boot = {
  user: string
  full_name: string
  user_image: string | null
  roles: string[]
  sitename: string
  socketio_port: number
  csrf_token: string
  backup_linked?: boolean
}

const BOOT_URL = '/api/method/photos.api.native.boot'
const cookieJar = new Map<string, string>()
if (!/^https?:$/.test(location.protocol)) {
  Object.defineProperty(document, 'cookie', {
    configurable: true,
    get: () => [...cookieJar].map(([name, value]) => `${name}=${value}`).join('; '),
    set: (cookie: string) => {
      const [pair] = cookie.split(';')
      const at = pair.indexOf('=')
      cookieJar.set(pair.slice(0, at).trim(), pair.slice(at + 1).trim())
    },
  })
}

const setCookie = (name: string, value: string | null | undefined) => {
  document.cookie = `${name}=${encodeURIComponent(value ?? '')}; path=/; SameSite=Lax`
}

const showPicker = (site?: Site | null, notice?: string, cancellable = false) => {
  createApp(SitePicker, { site, notice, cancellable }).use(translationPlugin).mount('#app')
  import('./splash').then(({ hideSplash }) => hideSplash())
  return false
}

export async function startNative(): Promise<boolean> {
  document.documentElement.classList.add('native')
  applyRememberedTheme()
  const site = await savedSite()
  if (!site) return showPicker()
  if (isAddingSite()) return showPicker(null, undefined, true)
  const kept = await savedBoot<Boot>(site.url)
  setTokenRefreshedHandler((token) => {
    getSocket()?.setToken(token)
    setMediaSession(token)
  })
  setSessionLostHandler(async () => {
    await stopSession()
    await Promise.all([tokenStore.remove(site.url), stopSiteBackup(site.url)])
    await trimMediaCache(0)
    await clearOfflineData()
    reloadApp()
  })
  const state = await startSession(site, Boolean(kept))
  if (state !== 'ok') {
    if (state === 'rejected') await Promise.all([tokenStore.remove(site.url), stopSiteBackup(site.url)])
    return showPicker(site, state === 'rejected' ? __('Please sign in again.') : undefined)
  }
  setActiveSite(site.url, accessToken)
  await setMediaSession(accessToken())

  let boot = kept
  if (!boot) {
    let status: number | null = null
    try {
      const response = await fetch(BOOT_URL)
      status = response.status
      if (!response.ok) throw new Error(String(response.status))
      const fresh: Boot = (await response.json()).message
      boot = fresh
      saveBoot(site.url, fresh)
    } catch {
      return showPicker(site, siteProblem(site.url, status ?? (await siteStatus(site.url))))
    }
  }
  setOfflineUser(boot.user)
  setCookie('user_id', boot.user)
  setCookie('full_name', boot.full_name)
  setCookie('user_image', boot.user_image)
  setCookie('system_user', boot.roles.includes('System Manager') ? 'yes' : 'no')
  window.csrf_token = boot.csrf_token
  if (kept) prepareStatus()
  rememberAccount({
    ...site,
    user: boot.user,
    fullName: boot.full_name,
    image: boot.user_image ? new URL(boot.user_image, site.url).href : null,
  })
  startSocket(
    { url: site.url, namespace: boot.sitename, origin: site.url },
    accessToken,
  )
  watchExternalLinks()
  import('./back').then(({ watchBackButton }) => watchBackButton())
  import('./open').then(({ watchOpenLinks }) => watchOpenLinks())
  trimMediaCache()
  const latest = kept ? refreshBoot(site, kept) : boot
  void Promise.resolve(latest).then((current) => connectBackup(site, current)).catch(() => {})
  return true
}

async function refreshBoot(site: Site, kept: Boot) {
  const response = await fetch(BOOT_URL).catch(() => null)
  if (!response || response.status >= 500) {
    offline.value = response || navigator.onLine ? 'site' : 'network'
    return { ...kept, backup_linked: undefined }
  }
  if (!response.ok) {
    await clearOfflineData()
    reloadApp()
    return kept
  }
  const boot: Boot = (await response.json()).message
  await saveBoot(site.url, boot)
  if (boot.user !== kept.user) reloadApp()
  return boot
}

async function connectBackup(site: Site, { user, backup_linked }: Boot) {
  const { plugin } = await photosBackup()
  let running = false
  plugin.addListener('status', (status) => {
    if (running && !status.running) import('../data/uploads').then(({ notifyUploaded }) => notifyUploaded(status.done > 0))
    running = status.running
  })
  const status = await plugin.getStatus().catch(() => null)
  if (!status || status.storageUnavailable) return
  if (status.signedIn && status.site === site.url && status.user === user) {
    if (backup_linked === false) await configureBackup(site, user)
    return
  }
  await moveBackupHere(site, user)
}

export async function moveBackupHere(site: Site, user: string) {
  const { plugin } = await photosBackup()
  if (!accessToken()) return
  await plugin.signOut()
  await configureBackup(site, user)
}

async function configureBackup(site: Site, user: string) {
  const { plugin } = await photosBackup()
  const response = await fetch('/api/method/photos.api.backup.device_token', { method: 'POST' })
  if (!response.ok) return
  const token = (await response.json()).message
  if (!accessToken()) return
  await plugin.configure({
    site: site.url,
    user,
    clientId: token.client_id,
    accessToken: token.access_token,
    refreshToken: token.refresh_token,
    expiresIn: token.expires_in,
  })
}
