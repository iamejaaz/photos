import { readThrough } from './offline'
import { accessToken, onUnauthorized } from './session'
import { APP_HEADERS, bearer, secureSite, siteOrigin, siteUrl } from './site'

const SITE_PATHS = /^\/(api|files|private|assets)\//

export const installFetch = () => {
  const original = window.fetch.bind(window)
  window.fetch = async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const request = input instanceof Request ? input : null
    const raw = request ? request.url : String(input)
    const origin = siteOrigin()
    const target = SITE_PATHS.test(raw) ? siteUrl(raw) : raw
    const url = new URL(target, window.location.href)
    const omit = (init.credentials ?? request?.credentials) === 'omit'
    if (url.protocol === 'http:' || url.username || url.password) throw new Error('Insecure request')
    if (url.origin !== origin || !secureSite(origin) || omit) {
      if (!omit && !/^https?:$/.test(url.protocol)) return original(input, init)
      const headers = new Headers(init.headers ?? request?.headers)
      headers.delete('Authorization')
      headers.delete('X-Frappe-CSRF-Token')
      return original(request ?? target, { ...init, headers, credentials: 'omit', redirect: 'error' })
    }
    const send = () => {
      const headers = new Headers(init.headers ?? request?.headers)
      headers.delete('X-Frappe-CSRF-Token')
      headers.set('Authorization', bearer(accessToken()))
      for (const [key, value] of Object.entries(APP_HEADERS)) headers.set(key, value)
      return original(request?.clone() ?? target, {
        ...init,
        headers,
        credentials: 'omit',
        redirect: 'error',
        cache: 'no-store',
        referrerPolicy: 'no-referrer',
      })
    }
    const body = typeof init.body === 'string' ? init.body : ''
    return readThrough(url.href, body, async () => {
      const response = await send()
      if (response.status === 401 && (await onUnauthorized())) return send()
      return response
    })
  }
}
