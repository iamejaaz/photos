import { stopSession } from './session'
import { requireSite, secureSite } from './site'
import { withPrefs } from './platform'

export type Site = { url: string; name: string; sitename: string; clientId: string }

const SITE_KEY = 'site'
const LAST_ADDRESS_KEY = 'last-site-address'
const SIGNED_OUT_KEY = 'signed-out-site'

export const normalizeSiteUrl = (input: string): string | null => {
  const trimmed = input.trim()
  if (!trimmed || /[\\\s]/.test(trimmed)) return null
  try {
    const url = new URL(trimmed.includes('://') ? trimmed : `https://${trimmed}`)
    if (url.username || url.password || !secureSite(url.origin) || url.protocol !== 'https:') return null
    return url.origin
  } catch {
    return null
  }
}

type ClientInfo = {
  client_id?: string | null
  sitename?: string
  app_name?: string
  photos_version?: string
  choose_account?: number
}
export type ProbeResult =
  | { site: Site; chooseAccount: boolean }
  | { error: 'unreachable' | 'not-photos' | 'no-client' } | { error: 'down'; status: number }

export const siteProblem = (url: string, status: number | null) => {
  const host = new URL(url).host
  if (!status) return __('Could not reach {0}. Check your internet connection.', [host])
  if (status === 503) return __('{0} is being updated. Try again in a few minutes.', [host])
  if (status === 502 || status === 504)
    return __('{0} is not responding right now. Try again in a few minutes.', [host])
  if (status >= 500) return __('{0} ran into an error ({1}). Try again in a few minutes.', [host, status])
  return __('{0} answered with an error ({1}).', [host, status])
}

export const siteStatus = async (url: string): Promise<number | null> => {
  const { CapacitorHttp } = await import('@capacitor/core')
  try {
    const res = await CapacitorHttp.get({
      disableRedirects: true,
      url: `${requireSite(url)}/api/method/ping`,
      connectTimeout: 8000,
      readTimeout: 8000,
    })
    return res.status >= 400 ? res.status : null
  } catch {
    return null
  }
}

export const probeSite = async (url: string): Promise<ProbeResult> => {
  const { CapacitorHttp } = await import('@capacitor/core')
  let res
  try {
    res = await CapacitorHttp.get({
      disableRedirects: true,
      url: `${requireSite(url)}/api/method/photos.api.native.get_client_id`,
      connectTimeout: 8000,
      readTimeout: 8000,
    })
  } catch {
    return { error: 'unreachable' }
  }
  if (res.status >= 500) return { error: 'down', status: res.status }
  const message = (res.data as { message?: ClientInfo } | null)?.message
  if (res.status !== 200 || !message?.sitename || !message.photos_version) return { error: 'not-photos' }
  if (!message.client_id) return { error: 'no-client' }
  if (res.url && new URL(res.url).origin !== url) return { error: 'unreachable' }
  return {
    site: {
      url,
      name: message.app_name || 'Photos',
      sitename: message.sitename,
      clientId: message.client_id,
    },
    chooseAccount: Boolean(message.choose_account),
  }
}

export const savedSite = (): Promise<Site | null> =>
  withPrefs(async (p) => {
    const { value } = await p.get({ key: SITE_KEY })
    try {
      const site = value ? (JSON.parse(value) as Site) : null
      return site && secureSite(site.url) ? site : null
    } catch {
      return null
    }
  })

export const rememberSiteAddress = (url: string) =>
  withPrefs((p) => p.set({ key: LAST_ADDRESS_KEY, value: url.replace(/^https:\/\//, '') }))

export const saveSite = async (site: Site | null) => {
  if (site) await rememberSiteAddress(requireSite(site.url))
  return withPrefs((p) =>
    site ? p.set({ key: SITE_KEY, value: JSON.stringify(site) }) : p.remove({ key: SITE_KEY }),
  )
}

export const markSignedOut = (url: string | null) =>
  withPrefs((p) => (url ? p.set({ key: SIGNED_OUT_KEY, value: url }) : p.remove({ key: SIGNED_OUT_KEY })))

export const signedOutOf = (): Promise<string> =>
  withPrefs(async (p) => (await p.get({ key: SIGNED_OUT_KEY })).value ?? '')

export const lastSiteAddress = (): Promise<string> =>
  withPrefs(async (p) => (await p.get({ key: LAST_ADDRESS_KEY })).value ?? '')

export type Account = Site & { user: string; fullName: string; image: string | null }

const ACCOUNTS_KEY = 'accounts'
const ADDING_KEY = 'photos-adding-site'

export const savedAccounts = (): Promise<Account[]> =>
  withPrefs(async (p) => {
    const { value } = await p.get({ key: ACCOUNTS_KEY })
    try {
      return value ? (JSON.parse(value) as Account[]) : []
    } catch {
      return []
    }
  })

const writeAccounts = (accounts: Account[]) =>
  withPrefs((p) => p.set({ key: ACCOUNTS_KEY, value: JSON.stringify(accounts) }))

export const rememberAccount = async (account: Account) => {
  const accounts = (await savedAccounts()).filter((item) => item.url !== account.url)
  await writeAccounts([account, ...accounts])
}

export const forgetAccount = async (url: string) =>
  writeAccounts((await savedAccounts()).filter((item) => item.url !== url))

export const reloadApp = () => {
  window.stop()
  window.location.replace('/')
}

export const switchAccount = async (account: Site) => {
  requireSite(account.url)
  await stopSession()
  await saveSite(account)
  reloadApp()
}

export const isAddingSite = () => sessionStorage.getItem(ADDING_KEY) === '1'

export const startAddingSite = async () => {
  await stopSession()
  sessionStorage.setItem(ADDING_KEY, '1')
  reloadApp()
}

export const stopAddingSite = () => sessionStorage.removeItem(ADDING_KEY)
