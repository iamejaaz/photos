import frappe
from werkzeug.wrappers import Response

SERVICE_WORKER = """
self.addEventListener('install', () => self.skipWaiting())
self.addEventListener('activate', (event) => event.waitUntil(self.clients.claim()))

const PATH = '/photos/~video/'
const KEPT = 'photos-page'
const ASSETS = '/assets/photos/frontend/assets/'

const kept = async (key, request) => (await caches.match(key, { cacheName: KEPT })) || fetch(request)
const fromPhotos = (referrer) => !referrer || /^\\/photos(\\/|$)/.test(new URL(referrer).pathname)

self.addEventListener('fetch', (event) => {
  const { request } = event
  const { origin, pathname } = new URL(request.url)
  if (origin !== self.location.origin || request.method !== 'GET') return
  if (pathname.startsWith(PATH)) event.respondWith(answer(event, pathname.slice(PATH.length)))
  else if (pathname.startsWith(ASSETS)) event.respondWith(kept(request, request))
  else if (request.mode === 'navigate' && request.isReloadNavigation === false && fromPhotos(request.referrer))
    event.respondWith(kept('/photos', request))
})

const ask = (client, video, range, signal) =>
  new Promise((resolve) => {
    const { port1, port2 } = new MessageChannel()
    port1.onmessage = ({ data }) => {
      port1.close()
      resolve(data)
    }
    signal.addEventListener('abort', () => port1.postMessage('stop'), { once: true })
    client.postMessage({ video, range }, [port2])
  })

async function answer(event, video) {
  if (video === 'ready') return new Response(null, { status: 204 })
  const client = event.clientId && (await self.clients.get(event.clientId))
  if (!client) return new Response(null, { status: 503 })
  const { signal, headers } = event.request
  const first = await ask(client, video, headers.get('Range'), signal)
  if (!first) return new Response(null, { status: 503 })
  const { status, headers: reply, body, to } = first
  let { next } = first
  if (!body || next === to) return new Response(body, { status, headers: reply })
  const control = new AbortController()
  signal.addEventListener('abort', () => control.abort(), { once: true })
  let finish
  event.waitUntil(new Promise((resolve) => (finish = resolve)))
  const rest = new ReadableStream({
    start: (stream) => stream.enqueue(new Uint8Array(body)),
    async pull(stream) {
      const part = await ask(client, video, `bytes=${next}-${to - 1}`, control.signal)
      if (!part) return finish(stream.error(new TypeError('Closed')))
      stream.enqueue(new Uint8Array(part.body))
      next = part.next
      if (next === to) finish(stream.close())
    },
    cancel: () => finish(control.abort()),
  })
  return new Response(rest, { status, headers: reply })
}
"""


@frappe.whitelist(allow_guest=True)
def service_worker():
    response = Response(SERVICE_WORKER, mimetype="application/javascript")
    response.headers.set("Service-Worker-Allowed", "/photos")
    response.headers.set("Cache-Control", "no-cache")
    return response
