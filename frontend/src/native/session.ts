import { isRejectedExchange, refreshTokens, tokenStore, type StoredTokens } from './auth'
import { setMediaSession } from './media'
import { stopSocket } from './socket'
import { setOfflineUser } from './offline'
import type { Site } from './sites'

const EXPIRY_MARGIN_MS = 5 * 60_000
const RETRY_MS = 30_000

type Access = Pick<StoredTokens, 'accessToken' | 'expiresAt'>
type Refresh = 'ok' | 'rejected' | 'unreachable'

let current: { site: Site; tokens: Access } | null = null
let timer: ReturnType<typeof setTimeout> | undefined
let refreshing: Promise<Refresh> | null = null
let sessionLost: () => void = () => {}
let tokenRefreshed: (token: string) => void = () => {}

export const setSessionLostHandler = (fn: () => void) => (sessionLost = fn)
export const setTokenRefreshedHandler = (fn: (token: string) => void) => (tokenRefreshed = fn)

export const accessToken = () => current?.tokens.accessToken ?? ''

const schedule = () => {
  clearTimeout(timer)
  if (!current) return
  const lifetime = current.tokens.expiresAt - Date.now()
  timer = setTimeout(refreshNow, lifetime > 0 ? lifetime * 0.8 : RETRY_MS)
}

export const stopSession = async () => {
  current = null
  clearTimeout(timer)
  setOfflineUser('')
  const { lock, closeVault } = await import('../vault/session')
  closeVault()
  lock()
  await Promise.all([refreshing, setMediaSession(''), stopSocket()])
}

export const refreshNow = (): Promise<Refresh> => {
  if (refreshing) return refreshing
  if (!current) return Promise.resolve('rejected')
  const { site } = current
  refreshing = refreshTokens(site.url, site.clientId)
    .then((tokens): Refresh => {
      if (current?.site !== site) return 'rejected'
      current.tokens = { accessToken: tokens.accessToken, expiresAt: tokens.expiresAt }
      schedule()
      tokenRefreshed(tokens.accessToken)
      return 'ok'
    })
    .catch((error): Refresh => {
      if (isRejectedExchange(error)) return 'rejected'
      if (current?.site.url === site.url) schedule()
      return 'unreachable'
    })
    .finally(() => (refreshing = null))
  return refreshing
}

export const startSession = async (site: Site, background = false): Promise<'ok' | 'rejected' | null> => {
  const tokens = await tokenStore.get(site.url)
  if (!tokens) return null
  current = { site, tokens: { accessToken: tokens.accessToken, expiresAt: tokens.expiresAt } }
  if (tokens.expiresAt - Date.now() < EXPIRY_MARGIN_MS) {
    const refresh = refreshNow()
    if (background) void refresh.then((result) => result === 'rejected' && loseSession(site))
    else if ((await refresh) === 'rejected') {
      current = null
      return 'rejected'
    }
  }
  schedule()
  return 'ok'
}

const loseSession = (site: Site) => {
  if (current?.site !== site) return
  clearTimeout(timer)
  current = null
  sessionLost()
}

export const freshToken = async () => {
  if (current && refreshing && current.tokens.expiresAt <= Date.now()) await refreshing
  return accessToken()
}

export const onUnauthorized = async (used: string) => {
  if (!current) return false
  if (current.tokens.accessToken !== used) return true
  const session = current
  const result = await refreshNow()
  if (session !== current) return false
  if (result === 'rejected') {
    clearTimeout(timer)
    current = null
    sessionLost()
  }
  return result === 'ok'
}
