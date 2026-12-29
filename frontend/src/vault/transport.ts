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

export const privateOptions = { redirect: 'error', cache: 'no-store', referrerPolicy: 'no-referrer' } as const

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
  return fetch(path, { ...init, ...privateOptions })
}

export async function privateCall<T>(method: string, data: object = {}): Promise<T> {
  const response = await privateFetch('/api/method/' + method, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Frappe-CSRF-Token': window.csrf_token ?? '' },
    body: JSON.stringify(data),
  })
  if (!response.ok) throw Object.assign(new Error(__('Could not reach Photos. Try again.')), { status: response.status })
  const { message } = await response.json()
  if (message === undefined) throw new Error(__('Unexpected response from Photos'))
  return message
}

export function sendSigned(url: string, body: FormData, signal?: AbortSignal) {
  const target = new URL(url)
  if (target.protocol !== 'https:' || target.username || target.password)
    throw new Error(__('Invalid storage destination'))
  return fetch(target, { ...privateOptions, method: 'POST', body, signal, credentials: 'omit' })
}
