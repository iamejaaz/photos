export const secureSite = (origin: string) => {
  try {
    const url = new URL(origin)
    return url.protocol === 'https:' && url.origin === origin
  } catch {
    return false
  }
}

export const requireSite = (origin: string) => {
  if (!secureSite(origin)) throw new Error('Photos requires an HTTPS site')
  return origin
}

export const bearer = (token: string) => {
  if (typeof token !== 'string' || !/^[A-Za-z0-9._~+\/-]+=*$/.test(token)) throw new Error('Invalid access token')
  return `Bearer ${token}`
}

export const downloadUrl = (path: string) => {
  const url = new URL(siteUrl(path))
  if (url.origin !== requireSite(siteOrigin()) || url.username || url.password) throw new Error('Invalid download address')
  return url.href
}

let active: { origin: string; getToken: () => string } | null = null

export const setActiveSite = (origin: string, getToken: () => string) => {
  active = { origin: requireSite(origin), getToken }
}

export const siteOrigin = (): string => active?.origin ?? window.location.origin

export const siteToken = (): string | undefined => active?.getToken()

const isAbsolute = (path: string) => /^(https?:|blob:|data:)/i.test(path)

export const siteUrl = (path: string): string =>
  active && !isAbsolute(path) ? `${active.origin}${path}` : path

export const APP_HEADERS = { 'X-Photos-App': '1' } as const
