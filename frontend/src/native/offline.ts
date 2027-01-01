import { ref, shallowRef } from 'vue'

import { withPrefs } from './platform'

export const offline = ref<false | 'network' | 'site'>(false)
export const slowSite = ref(false)
export const lateRead = shallowRef<{ method: string }>()

export const offlineUser = () => scope
let scope = ''
export const setOfflineUser = (user: string) => {
  scope = user
}

const CACHE = 'photos-reads-v1'
const BOOT_KEY = 'offline-boot'
const UNAVAILABLE = new Set([502, 503, 504])

const READ_LIMIT_MS = 60_000
const SLOW_SITE_MS = 8000
const LATE_GAP_MS = 60_000
let stalled = false
const patience = () => (stalled || offline.value ? 800 : 3000)

export async function within<T>(answer: Promise<T>, ms = patience()): Promise<T | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const late = new Promise<undefined>((resolve) => {
    timer = setTimeout(() => {
      stalled = true
      resolve(undefined)
    }, ms)
  })
  void answer.then(() => (stalled = false), () => {})
  return Promise.race([answer, late]).finally(() => clearTimeout(timer))
}

const READS = new Set([
  'photos.api.photos.timeline',
  'photos.api.photos.recently_added',
  'photos.api.photos.folders',
  'photos.api.photos.folder_photos',
  'photos.api.photos.favourites',
  'photos.api.photos.archived',
  'photos.api.photos.trash',
  'photos.api.photos.months',
  'photos.api.photos.memories',
  'photos.api.photos.places',
  'photos.api.photos.explore',
  'photos.api.photos.get_details',
  'photos.api.photos.photo_row',
  'photos.api.photos.duplicates',
  'photos.api.people.people',
  'photos.api.people.person',
  'photos.api.people.person_photos',
  'photos.api.people.photo_people',
  'photos.api.people.merge_suggestions',
  'photos.api.albums.albums',
  'photos.api.albums.shared_albums',
  'photos.api.photos.shared_libraries',
  'photos.api.albums.get_album',
  'photos.api.albums.album_photos',
  'photos.api.albums.activity',
  'photos.api.preferences.get_preferences',
  'photos.api.settings.get_settings',
  'suite.api.account.get_logged_in_user',
])

const EARLY = new Set(
  [...READS].filter((method) => !/\.(months|folders|get_details|photo_row|duplicates|get_album|activity|get_preferences|get_settings|get_logged_in_user)$/.test(method)),
)
const methodOf = (url: string) => new URL(url).pathname.replace('/api/method/', '')

function cacheable(url: string, body: string) {
  const { pathname, searchParams } = new URL(url)
  const method = pathname.match(/^\/api\/method\/(.+)$/)?.[1] ?? ''
  if (!READS.has(method)) return false
  // A link may have expired or been revoked since the last online read.
  if (method === 'photos.api.photos.get_details' && (searchParams.has('album') || body.includes('"album"'))) return false
  if (method !== 'photos.api.photos.timeline') return true
  // Search pages may include OCR and person labels for local filtering.
  if (searchParams.has('search') || searchParams.has('local_search')) return false
  try {
    const params = body ? JSON.parse(body) : {}
    return !params.search && !params.local_search
  } catch {
    return false
  }
}

const keyFor = async (url: string, body: string, user: string) => {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify([user, body])))
  const hash = Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('')
  return `https://offline.photos/${encodeURIComponent(url)}/${hash}`
}

const store = () => (typeof caches === 'undefined' ? Promise.reject() : caches.open(CACHE))

type Send = (limit?: AbortSignal) => Promise<Response>

export async function readThrough(url: string, body: string, send: Send) {
  const user = scope
  if (!user) return send()
  const read = cacheable(url, body)
  const saved = async () =>
    read ? (await store()).match(await keyFor(url, body, user)).catch(() => undefined) : undefined
  const answer = receive(url, body, user, read, saved, send)
  if (!read) return answer
  const method = methodOf(url)
  const notice = setTimeout(() => (slowSite.value = true), SLOW_SITE_MS)
  void answer.catch(() => {}).finally(() => clearTimeout(notice))
  const first = await within(answer, EARLY.has(method) ? patience() : slowSite.value ? 800 : SLOW_SITE_MS)
  if (first) return first
  const cached = await saved().catch(() => undefined)
  if (!cached) return answer
  void announce(method, await keyFor(url, body, user), cached.clone(), answer).catch(() => {})
  return cached
}

const announced = new Map<string, number>()
async function announce(method: string, key: string, shown: Response, answer: Promise<Response>) {
  const response = await answer
  if (!response.ok || Date.now() - (announced.get(key) ?? 0) < LATE_GAP_MS) return
  const [before, after] = await Promise.all([shown.text(), response.text()])
  if (before === after) return
  announced.set(key, Date.now())
  await (await store()).put(key, new Response(after, { headers: response.headers }))
  lateRead.value = { method }
}

async function receive(
  url: string,
  body: string,
  user: string,
  read: boolean,
  saved: () => Promise<Response | undefined>,
  send: Send,
) {
  let response: Response
  try {
    response = await send(read ? AbortSignal.timeout?.(READ_LIMIT_MS) : undefined)
  } catch (error) {
    if (error instanceof DOMException && error.name === 'AbortError') throw error
    offline.value = navigator.onLine ? 'site' : 'network'
    slowSite.value = false
    const cached = await saved().catch(() => undefined)
    if (cached) return cached
    throw error
  }
  if (response.status < 500) offline.value = slowSite.value = false
  if (read && response.ok) {
    const copy = response.clone()
    Promise.all([store(), keyFor(url, body, user)])
      .then(([cache, key]) => cache.put(key, copy))
      .catch(() => {})
  } else if (read && UNAVAILABLE.has(response.status)) {
    const cached = await saved().catch(() => undefined)
    if (cached) {
      offline.value = 'site'
      return cached
    }
  }
  return response
}

export const clearOfflineData = () =>
  Promise.all([
    typeof caches === 'undefined' ? null : caches.delete(CACHE).catch(() => false),
    withPrefs((p) => p.remove({ key: BOOT_KEY })),
  ])

export const saveBoot = (site: string, boot: unknown) =>
  withPrefs((p) => p.set({ key: BOOT_KEY, value: JSON.stringify({ site, boot }) })).catch(() => {})

export const savedBoot = async <T>(site: string): Promise<T | null> => {
  try {
    const { value } = await withPrefs((p) => p.get({ key: BOOT_KEY }))
    const parsed = value ? JSON.parse(value) : null
    return parsed?.site === site ? (parsed.boot as T) : null
  } catch {
    return null
  }
}
