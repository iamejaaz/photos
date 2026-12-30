import { toast } from 'frappe-ui'
import { getSessionUser } from '@/boot/session'
import { useSession } from '@/platform/session'

declare global {
  interface Window {
    keptPage?: boolean
  }
}

const KEPT = 'photos-page'
const HEADERS = ['content-type', 'x-frame-options', 'x-content-type-options']
const ASSETS = /\/assets\/photos\/frontend\/assets\/[\w.-]+\.(?:js|css)/g

const drop = () => caches.delete(KEPT)

async function reopen() {
  await drop()
  window.location.reload()
}

async function refresh() {
  const user = getSessionUser()
  const response = await fetch('/photos', { cache: 'no-store' })
  if (!response.ok || response.redirected || user !== getSessionUser()) return
  if (response.headers.has('X-Suite-Guest')) return window.keptPage ? reopen() : drop()
  const html = await response.text()
  const token = html.match(/window\.csrf_token = '([^']+)'/)?.[1]
  const files = [...new Set(html.match(ASSETS))]
  if (!token || !files.length) return
  if (window.keptPage && token !== window.csrf_token) return reopen()

  const cache = await caches.open(KEPT)
  const saved = (await cache.keys()).map((request) => new URL(request.url).pathname)
  await cache.addAll(files.filter((file) => !saved.includes(file)))
  const headers = HEADERS.flatMap((name) => (response.headers.has(name) ? [[name, response.headers.get(name)!]] : []))
  await cache.put('/photos', new Response(html.replace('window.csrf_token =', 'window.keptPage = true\n      window.csrf_token ='), { headers }))
  await Promise.all(saved.filter((path) => path !== '/photos' && !files.includes(path)).map((path) => cache.delete(path)))

  if (files.some((file) => document.querySelector(`script[src="${file}"]`))) return
  toast.info(__('A newer version is available'), {
    id: 'photos-newer-version',
    duration: Infinity,
    action: { label: __('Reload'), onClick: () => window.location.reload() },
  })
}

export function keepPage() {
  if (!window.isSecureContext || !('serviceWorker' in navigator)) return
  useSession().onLogout(async () => void (await drop()))
  if (window.keptPage) {
    window.addEventListener('vite:preloadError', () => void reopen())
    if (!getSessionUser()) return void reopen()
  } else if (!getSessionUser()) return void drop()
  setTimeout(() => void refresh().catch(() => {}), window.keptPage ? 0 : 5000)
}
