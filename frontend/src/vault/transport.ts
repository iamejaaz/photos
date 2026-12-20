import { siteOrigin, secureSite } from '../native/site'

export function secureOrigin(origin: string) {
  if (secureSite(origin)) return true
  const url = new URL(origin)
  return (
    !import.meta.env.VITE_NATIVE &&
    url.protocol === 'http:' &&
    ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
  )
}

export function privateFetch(path: string, init: RequestInit = {}) {
  const origin = siteOrigin()
  const url = new URL(path, origin)
  if (
    !secureOrigin(origin) ||
    url.origin !== origin ||
    !url.pathname.startsWith('/api/') ||
    !path.startsWith('/api/')
  )
    throw new Error(__('A secure Photos connection is required.'))
  return fetch(path, { ...init, redirect: 'error', cache: 'no-store', referrerPolicy: 'no-referrer' })
}

export function sendSigned(url: string, body: FormData, signal?: AbortSignal) {
  const target = new URL(url)
  if (target.protocol !== 'https:' || target.username || target.password)
    throw new Error(__('Invalid storage destination'))
  return fetch(target, {
    method: 'POST',
    body,
    signal,
    credentials: 'omit',
    redirect: 'error',
    cache: 'no-store',
    referrerPolicy: 'no-referrer',
  })
}
