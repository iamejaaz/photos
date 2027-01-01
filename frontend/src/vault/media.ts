import { watch } from 'vue'
import type { Photo } from '../resources/photos'
import { currentKey, unlocked } from './session'
import { base64, chunkBytes, decode, decryptBlob, decryptLive, decryptPreview, isHeic, needsDecoding, open, seal, sodium, streamKey, type Preview } from './crypto'
import { type OpenAlbum, albumContext, libraryWrap, ownerDetails } from './albums'
import type { FileWrap } from './crypto'
import { privateCall, privateFetch } from './transport'
import { fileKey, keepOriginal, keptOriginal, savePacket, savedPacket, savedPackets } from './packets'
import { type Edits, forgetEdits, readEdits, saveEdits, shown } from './edits'
import { openScreen, saveScreen, wantsScreen } from './screens'
import { turnImage, videoTurn } from './turn'
import { canStream, closeStreams, isStream, openStream } from './player'

let confirmed = false

type Entry = {
  wrap?: FileWrap
  still?: FileWrap
  owners?: Set<AbortSignal>
  own?: boolean
  title: string
  revision?: string
  meta?: Omit<Preview, 'thumb'>
  thumb?: string
  turning?: Promise<void>
  details?: Awaited<ReturnType<typeof ownerDetails>>
  digest?: string
  packetSize?: number
  id?: string
  stream?: Awaited<ReturnType<typeof openStream>>
  opening?: Promise<string>
  whole?: boolean
  reopened?: boolean
  url?: string
  small?: boolean
  screen?: string
  screening?: Promise<string>
  moving?: boolean
  view?: string
  viewing?: Promise<string>
  motion?: string
  embedded?: Blob
}
const personal = new Map<string, Entry>()
const shared = new Map<string, Entry>()
let activeAlbum: OpenAlbum | undefined

export function useAlbumKey(next?: OpenAlbum) {
  if (next && activeAlbum?.album === next.album && activeAlbum.epoch === next.epoch) {
    next.key.fill(0)
    return false
  }
  activeAlbum?.key.fill(0)
  shared.forEach(dispose)
  shared.clear()
  activeAlbum = next
  return true
}

function mediaKey(album?: string) {
  if (!album) return currentKey()
  if (activeAlbum?.album !== album) throw new Error(__('Album closed'))
  return activeAlbum.key
}
const originals = new Set<Entry>()
const pending = new Map<Entry, Promise<string>>()
let controller = new AbortController()

function release(entry: Entry) {
  if (entry.url) URL.revokeObjectURL(entry.url)
  if (entry.view) URL.revokeObjectURL(entry.view)
  if (entry.screen) URL.revokeObjectURL(entry.screen)
  entry.screen = undefined
  if (entry.motion) URL.revokeObjectURL(entry.motion)
  entry.stream?.close()
  entry.stream = undefined
  entry.motion = undefined
  entry.embedded = undefined
  entry.url = undefined
  entry.view = undefined
  originals.delete(entry)
}

const KEEP_BYTES = 64 * 1024 * 1024
const weight = (entry: Entry) => (entry.stream ? KEEP_BYTES / 2 : entry.url ? (entry.meta?.size ?? 0) : 0)

function keep(entry: Entry) {
  originals.delete(entry)
  originals.add(entry)
  const full = () => [...originals].reduce((sum, item) => sum + weight(item), 0) > KEEP_BYTES
  while (originals.size > 5 || (originals.size > 3 && full())) release(originals.values().next().value!)
}

function dispose(entry: Entry) {
  release(entry)
  if (entry.thumb) URL.revokeObjectURL(entry.thumb)
}

watch(
  unlocked,
  () => {
    controller.abort()
    controller = new AbortController()
    personal.forEach(dispose)
    closeStreams()
    personal.clear()
    useAlbumKey()
    pending.clear()
    forgetEdits()
  },
  { flush: 'sync' }
)

export function localSource(name: string, thumb = false, album?: string, whole = false) {
  if (album && activeAlbum?.album !== album) return undefined
  const entry = (album ? shared : personal).get(name)
  if (!entry) return undefined
  if (thumb && entry.thumb) return entry.thumb
  return entry.stream?.url || (!whole && entry.screen) || entry.view || entry.url || entry.screen || 'data:,'
}

export const isEncrypted = (name: string) => personal.has(name) || shared.has(name)
export const previewOf = (name: string) => (personal.get(name) ?? shared.get(name))?.meta

type Kind = 'preview' | 'original' | 'live' | 'screen'
const mediaPath = (kind: Kind, name: string, album?: string) =>
  (album
    ? '/api/method/photos.api.album_keys.content?kind=' + kind + '&album=' + encodeURIComponent(album) + '&node='
    : '/api/method/photos.api.vault.' + kind + '?node=') + encodeURIComponent(name)

export async function readEncrypted(kind: Kind, name: string, signal?: AbortSignal, album?: string, priority?: RequestPriority) {
  const response = await privateFetch(mediaPath(kind, name, album), { signal, priority })
  if (!response.ok || response.headers.get('content-type')?.split(';')[0] !== 'application/octet-stream')
    throw Object.assign(new Error(__('Could not load encrypted media.')), { status: response.status })
  return response
}

type Sealed = { packet: ArrayBuffer; header: string | null }
const BATCH = 24
const PREVIEW_LIMIT_MS = 30_000
const BATCH_LIMIT_MS = 60_000
const limited = (signal: AbortSignal, ms: number) =>
  AbortSignal.any && AbortSignal.timeout ? AbortSignal.any([signal, AbortSignal.timeout(ms)]) : signal

async function readPreview(name: string, signal: AbortSignal, album?: string): Promise<Sealed> {
  for (const wait of [1000, 3000, 0]) {
    try {
      const response = await readEncrypted('preview', name, limited(signal, PREVIEW_LIMIT_MS), album)
      return { packet: await response.arrayBuffer(), header: response.headers.get('X-Photos-Keys') }
    } catch (error) {
      const { status, name: kind } = error as { status?: number; name?: string }
      if (!wait || signal.aborted || kind === 'TimeoutError' || (status && status < 500 && status !== 429)) throw error
      await new Promise((resolve) => setTimeout(resolve, wait))
    }
  }
  throw new Error()
}

export async function readPreviews(names: string[], signal: AbortSignal, album?: string) {
  const found = new Map<string, Sealed>()
  if (names.length < 2) return found
  try {
    const response = await privateFetch('/api/method/photos.api.' + (album ? 'album_keys' : 'vault') + '.previews', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Frappe-CSRF-Token': window.csrf_token ?? '' },
      body: JSON.stringify({ nodes: names, album }),
      signal: limited(signal, BATCH_LIMIT_MS),
    })
    if (!response.ok || response.headers.get('content-type')?.split(';')[0] !== 'application/octet-stream') return found
    const data = await response.arrayBuffer()
    const view = new DataView(data)
    for (let at = 0; at < data.byteLength; ) {
      const start = at + 4 + view.getUint32(at)
      const head = JSON.parse(new TextDecoder().decode(new Uint8Array(data, at + 4, start - at - 4)))
      at = start + head.size
      found.set(head.name, { packet: data.slice(start, at), header: head.keys })
    }
  } catch {
    return found
  }
  return found
}

const fingerprint = async (packet: ArrayBuffer) => base64(await crypto.subtle.digest('SHA-256', packet))

export async function hydrate<T extends Pick<Photo, 'name' | 'file_name' | 'encrypted' | 'album_key'> & Partial<Pick<Photo, 'metadata'>> & { modified?: string; own?: number }>(
  rows: T[],
  request?: AbortSignal,
  keep?: (row: T) => boolean,
  album?: string,
  savedOnly = false
) {
  const files = rows.filter((row) => row.encrypted)
  if (!files.length) return rows
  const key = mediaKey(album)
  const entries = album ? shared : personal
  const session = controller.signal
  const pending = new AbortController()
  const abort = () => pending.abort()
  const signal = pending.signal
  if (request?.aborted) throw new DOMException('Cancelled', 'AbortError')
  request?.addEventListener('abort', abort)
  session.addEventListener('abort', abort)
  const retained = new Map<string, Entry>()
  const made = new Map<string, Entry>()
  const drop = () => made.forEach((entry, name) => entries.get(name) !== entry && dispose(entry))
  const stampOf = (row: T) => [row.file_name, row.modified ?? '', album ? row.album_key : ''].join('|')
  const batches = new Map<string, Promise<Map<string, Sealed>>>()
  const needed = files.filter((row) => {
    const entry = entries.get(row.name)
    return !entry?.meta || entry.title !== row.file_name || entry.revision !== row.modified
  })
  const stored = await savedPackets(needed.map((row) => ({ name: row.name, stamp: stampOf(row) })), album)
  const missing = savedOnly ? [] : needed.filter((row) => !stored.get(row.name)).map((row) => row.name)
  for (let at = 0; at < missing.length; at += BATCH) {
    const names = missing.slice(at, at + BATCH)
    const batch = readPreviews(names, signal, album)
    for (const name of names) batches.set(name, batch)
  }
  const worker = async () => {
    while (files.length) {
      if (signal.aborted) throw new DOMException('Cancelled', 'AbortError')
      const row = files.shift()!
      let entry = entries.get(row.name)
      if (entry?.title !== row.file_name || entry?.revision !== row.modified) {
        entry = { title: row.file_name, revision: row.modified }
        made.set(row.name, entry)
        if (album) entry.wrap = {
          packet: row.album_key || '',
          context: albumContext(activeAlbum!.epoch, row.name),
        }
      }
      if (!album && row.own) entry.own = true
      if ((row as { screen?: number }).screen) entry.small = true
      try {
        if (!entry.meta || (!album && row.own && !entry.details && entry.meta.ownerInfo)) {
          const target = entry
          const read = async (packet: ArrayBuffer, header: string | null, kept?: { wrap?: FileWrap; owner?: Uint8Array }) => {
            if (savedOnly && header && !kept?.wrap) throw new Error()
            if (!album && header) target.wrap = kept?.wrap ?? (await libraryWrap(key, row.name, header))
            const meta = await decryptPreview(key, target.title, packet, target.wrap)
            if (savedOnly && row.own && header && meta.ownerInfo && !kept?.owner) throw new Error()
            if (!album && row.own && header && meta.ownerInfo)
              target.details = kept?.owner
                ? JSON.parse(new TextDecoder().decode(open(await sodium(), key, kept.owner, 'owner:' + row.name)))
                : await ownerDetails(key, row.name, header, meta.ownerInfo)
            if (key !== mediaKey(album)) throw new Error()
            if (!album && header && row.own && !confirmed) {
              confirmed = true
              privateCall('photos.api.vault.opened', { node: row.name }).catch(() => (confirmed = false))
            }
            target.still = target.wrap ?? {
              packet: base64(new Uint8Array(packet.slice(64, 136))),
              context: 'key:' + target.title.slice(0, 64),
            }
            target.id = new TextDecoder().decode(packet.slice(0, 64))
            target.digest = await fingerprint(packet)
            target.packetSize = packet.byteLength
            const { thumb, ...rest } = meta
            target.meta = rest
            target.thumb = URL.createObjectURL(new Blob([Uint8Array.from(atob(thumb), (c) => c.charCodeAt(0))], { type: 'image/jpeg' }))
          }
          const stamp = stampOf(row)
          const saved = stored.has(row.name) ? stored.get(row.name) : await savedPacket(row.name, stamp, album)
          if (!saved || !(await read(saved.packet, saved.keys, saved).then(() => true, () => false))) {
            if (signal.aborted) throw new DOMException('Cancelled', 'AbortError')
            if (!savedOnly) {
              const { packet, header } =
                (await batches.get(row.name))?.get(row.name) ?? (await readPreview(row.name, signal, album))
              await read(packet, header)
              const { wrap, details } = target
              const owner = details && seal(await sodium(), key, new TextEncoder().encode(JSON.stringify(details)), 'owner:' + row.name)
              savePacket(row.name, { stamp, packet, keys: header, ...(!album && header ? { wrap, owner } : {}) }, album)
            }
          }
        }
        if (!entry.meta) {
          row.metadata = 'waiting'
          late.add(row.name)
          continue
        }
        const m = entry.meta
        Object.assign(row, {
          ...entry.details,
          file_name: m.name,
          description: m.description,
          mime_type: m.mime,
          file_size: m.size,
          width: m.width,
          height: m.height,
          duration: m.duration,
          taken: new Date(m.date).toISOString(),
          metadata: 'encrypted',
        })
        const sealed = (row as { edits?: string }).edits
        if (sealed) {
          const edits = await readEdits(row.name, sealed).catch(() => ({}) as Edits)
          Object.assign(row, shown(edits))
          if (edits.still?.title === entry.title) await turnStill(row as unknown as Photo, entry, edits.still.turn)
        }
        else if (sealed === null) forgetEdits(row.name)
      } catch (error) {
        if (signal.aborted) throw new DOMException('Cancelled', 'AbortError')
        const { status = 0 } = error as { status?: number }
        if (!album && late.has(row.name) && (error instanceof TypeError || (error as Error).name === 'TimeoutError' || status === 429 || status >= 500)) row.metadata = 'retry'
        else Object.assign(row, {
          file_name: __('Cannot verify photo. Refresh to retry.'),
          metadata: 'unavailable',
        })
      }
      if (!keep || keep(row)) retained.set(row.name, entry)
    }
  }
  try {
    await Promise.all(Array.from({ length: Math.min(6, files.length) }, worker))
    if (signal.aborted || mediaKey(album) !== key) throw new DOMException('Cancelled', 'AbortError')
  } catch (error) {
    drop()
    throw error
  } finally {
    request?.removeEventListener('abort', abort)
    session.removeEventListener('abort', abort)
  }
  const scoped: string[] = []
  for (const [name, entry] of retained) {
    const existing = entries.get(name)
    const owned = keep && request && (!existing || existing.owners)
    const owners = owned ? new Set(existing?.owners).add(request) : undefined
    if (owned) scoped.push(name)
    if (keep && existing?.title === entry.title && existing.revision === entry.revision && existing.meta) {
      existing.owners = owners
      existing.small ||= entry.small
      continue
    }
    if (existing && existing !== entry) dispose(existing)
    entry.owners = owners
    entries.set(name, entry)
  }
  drop()
  if (scoped.length)
    request?.addEventListener(
      'abort',
      () => {
        for (const name of scoped) {
          const entry = entries.get(name)
          if (entry?.owners?.delete(request) && !entry.owners.size) {
            dispose(entry)
            entries.delete(name)
          }
        }
      },
      { once: true }
    )
  return rows
}

export async function hydrateSaved(rows: Photo[], signal?: AbortSignal) {
  await hydrate(rows, signal, undefined, undefined, true)
}

export const late = new Set<string>()
export const isWaiting = (row?: Pick<Photo, 'metadata'>) => row?.metadata === 'waiting'
export function hold(rows: Photo[]) {
  for (const row of rows) {
    if (!row.encrypted) continue
    row.metadata = 'waiting'
    late.add(row.name)
  }
}

export function isOpened(row: Pick<Photo, 'name' | 'file_name'> & { modified?: string }) {
  const entry = personal.get(row.name)
  return Boolean(entry?.meta && entry.title === row.file_name && entry.revision === row.modified)
}

const opening = new Map<string, Promise<unknown>>()
export const isOpening = (name: string) => opening.has(name)
export async function openRows(rows: Photo[]): Promise<void> {
  const jobs = new Set<Promise<unknown>>()
  const fresh: Photo[] = []
  for (const row of rows.filter(isWaiting)) {
    const job = opening.get(row.name)
    if (job) jobs.add(job)
    else fresh.push(row)
  }
  for (let at = 0; at < fresh.length; at += BATCH) {
    const part = fresh.slice(at, at + BATCH)
    const fill = async (some: Photo[], read: (rows: Photo[]) => Promise<unknown>) => {
      const opened = some.map((row) => ({ ...row }))
      await read(opened)
      some.forEach((row, index) => Object.assign(row, opened[index]))
    }
    const job = fill(part, hydrateSaved)
      .then(() => fill(part.filter(isWaiting), hydrate))
      .finally(() => part.forEach((row) => opening.delete(row.name)))
    part.forEach((row) => opening.set(row.name, job))
    jobs.add(job)
  }
  if (!jobs.size) return
  await Promise.all(jobs)
  return openRows(rows)
}

async function turnStill(row: Photo, entry: Entry, turn: number) {
  if (turn % 2) {
    const still = entry.thumb!
    await (entry.turning ??= turnImage(still, turn).then((url) => {
      entry.thumb = url
      URL.revokeObjectURL(still)
    }))
    Object.assign(row, { width: entry.meta!.height, height: entry.meta!.width })
  }
  row.turn = turn
}

const wide = (width?: number | null, height?: number | null) => (width ?? 0) > (height ?? 0)

export const unsureStill = (photo: Photo) =>
  Boolean(photo.encrypted && photo.mime_type?.startsWith('video/') && photo.turn === undefined && wide(photo.width, photo.height))

export const posterUrl = (photo: Photo) =>
  unsureStill(photo) ? undefined : localSource(photo.name, true, photo.album)

export async function checkVideo(photo: Photo, { videoWidth, videoHeight }: HTMLVideoElement) {
  if (!videoWidth || photo.turn !== undefined || !wide(photo.width, photo.height)) return
  const turned = !wide(videoWidth, videoHeight)
  if (!photo.encrypted) return void (turned && Object.assign(photo, { width: videoWidth, height: videoHeight }))
  const entry = (photo.album ? shared : personal).get(photo.name)
  if (!entry?.stream && !entry?.url) return
  const turn = turned ? await videoTurn(entry.stream ?? (await (await fetch(entry.url!)).blob())) : 0
  if (turn === undefined) return
  await turnStill(photo, entry, turn)
  if (photo.own !== 0 && 'edits' in photo) await saveEdits(photo.name, { still: { title: entry.title, turn } })
}

export async function prepareOriginal(name: string, album?: string, keeping = true): Promise<string> {
  const key = mediaKey(album)
  const entries = album ? shared : personal
  const entry = entries.get(name)
  if (!entry?.meta || !entry.packetSize) throw new Error(__('Preview unavailable'))
  if (entry.url) {
    originals.delete(entry)
    originals.add(entry)
    return entry.url
  }
  const existing = pending.get(entry)
  if (existing) return existing
  const { digest, packetSize: size, own } = entry
  const { signal } = controller
  const unpack = async (file: Blob) => {
    const header = await file.slice(8, 8 + size).arrayBuffer()
    if ((await fingerprint(header)) !== digest) throw new Error(__('Preview changed'))
    return decryptBlob(key, entry.title, file, entry.wrap)
  }
  const job = (async () => {
    const kept = own && (await keptOriginal(name, digest!))
    let plain = kept && (await unpack(kept).catch(() => undefined))
    if (!plain) {
      const file = await (await readEncrypted('original', name, signal, album)).blob()
      plain = await unpack(file)
      if (own && keeping && !signal.aborted) void keepOriginal(name, digest!, file)
    }
    if (mediaKey(album) !== key || entries.get(name) !== entry) throw new Error(__('Photos locked'))
    keep(entry)
    if (entry.meta?.motionOffset) entry.embedded = plain.slice(entry.meta.motionOffset, undefined, 'video/mp4')
    return (entry.url = URL.createObjectURL(plain))
  })().finally(() => pending.delete(entry))
  pending.set(entry, job)
  return job
}

export async function prepareView(name: string, album?: string) {
  const url = await prepareOriginal(name, album)
  const entry = (album ? shared : personal).get(name)
  if (!entry || !needsDecoding(entry.meta?.mime ?? '')) return url
  return entry.view ?? (entry.viewing ??= showHeic(entry, url).finally(() => (entry.viewing = undefined)))
}

async function showHeic(entry: Entry, url: string) {
  try {
    const file = await (await fetch(url)).blob()
    const shown = isHeic(file.type) && (await createImageBitmap(file).then((image) => (image.close(), true), () => false))
    if (shown) return url
    const { decodeHeic } = await import('./heic')
    const { blob } = await decodeHeic(file)
    if (entry.url === url) entry.view = URL.createObjectURL(blob)
  } catch {
    return url
  }
  return entry.view ?? url
}

async function readScreen(name: string, entry: Entry, album?: string) {
  const key = mediaKey(album)
  const digest = entry.digest!
  const own = entry.own && !album
  const kept = own && (await keptOriginal(name + '~screen', digest))
  const packet = kept || (await (await readEncrypted('screen', name, controller.signal, album)).blob())
  const { image, moving } = await openScreen(key, entry.id!, entry.still!, await packet.arrayBuffer())
  if (own && !kept) void keepOriginal(name + '~screen', digest, packet)
  if (mediaKey(album) !== key || (album ? shared : personal).get(name) !== entry) throw new Error(__('Photos locked'))
  entry.moving = moving
  return (entry.screen ??= URL.createObjectURL(image))
}

export async function prepareScreen(name: string, album?: string) {
  const entry = (album ? shared : personal).get(name)
  if (entry?.small && entry.meta && entry.still && !entry.url) {
    const url = await (entry.screening ??= readScreen(name, entry, album).finally(() => (entry.screening = undefined))).catch(() => undefined)
    if (url) {
      keep(entry)
      return url
    }
  }
  const url = await prepareView(name, album)
  if (entry && !album) void addScreen(name, entry, url).catch(() => {})
  return url
}

async function addScreen(name: string, entry: Entry, view: string) {
  if (!entry.own || entry.small || !entry.url || !wantsScreen(entry.meta!.mime, entry.meta!.size)) return
  const key = currentKey()
  const read = async (url: string) => (await fetch(url)).blob()
  const original = await read(entry.url)
  entry.small = await saveScreen(key, name, entry.id!, entry.still!, original, view === entry.url ? original : await read(view))
}

export async function fillScreen(name: string, signal: AbortSignal) {
  const key = currentKey()
  const entry = personal.get(name)
  if (!entry?.own || !entry.still || entry.small) return true
  const file = await (await readEncrypted('original', name, signal, undefined, 'low')).blob()
  return (entry.small = await saveScreen(key, name, entry.id!, entry.still, await decryptBlob(key, entry.title, file, entry.wrap)))
}

async function openVideo(name: string, entry: Entry, album?: string) {
  const key = mediaKey(album)
  const { size, mime, versionKey } = entry.meta!
  const { header, macs } = await privateCall<{ header: string; macs: string }>(
    album ? 'photos.api.album_keys.chunks' : 'photos.api.vault.chunks',
    { node: name, album }
  )
  const file = entry.own ? fileKey(name) : undefined
  const source = {
    header: decode(header, 24),
    macs: decode(macs, 8 * Math.ceil(size / chunkBytes)),
    start: 8 + entry.packetSize! + 24,
    size,
    chunk: chunkBytes,
    kept: file ? { key: file, stamp: entry.digest!, fresh: !!entry.reopened } : undefined,
  }
  const secret = await streamKey(key, entry.id!, entry.still!, versionKey)
  const stream = await openStream(mediaPath('original', name, album), mime, { ...source, key: secret })
  try {
    if (mediaKey(album) !== key || (album ? shared : personal).get(name) !== entry) throw new Error(__('Photos locked'))
  } catch (error) {
    stream.close()
    throw error
  }
  return stream
}

async function startStream(name: string, entry: Entry, album?: string) {
  const stream = await openVideo(name, entry, album)
  keep(entry)
  entry.stream = stream
  return stream.url
}

const checked = new Set<string>()

export async function straightenVideos(photos: Photo[], signal: AbortSignal) {
  let found = false
  if (!(await canStream())) return found
  for (const photo of photos) {
    const entry = personal.get(photo.name)
    if (signal.aborted) return found
    if (!unsureStill(photo) || photo.album || photo.own === 0 || !('edits' in photo) || checked.has(photo.name)) continue
    if (!entry?.meta || !entry.packetSize) continue
    checked.add(photo.name)
    try {
      const stream = await openVideo(photo.name, entry)
      const turn = await videoTurn(stream).finally(() => stream.close())
      if (signal.aborted) return found
      if (turn === undefined || photo.turn !== undefined) continue
      await turnStill(photo, entry, turn)
      await saveEdits(photo.name, { still: { title: entry.title, turn } })
      found = true
    } catch {
      if (signal.aborted) return found
    }
  }
  return found
}

export async function prepareVideo(name: string, album?: string, preload = 0): Promise<string> {
  const entry = (album ? shared : personal).get(name)
  if (entry?.stream) {
    if (!preload) entry.stream.wake()
    keep(entry)
    return entry.stream.url
  }
  if (!entry?.meta || !entry.packetSize || entry.url || entry.whole || !(await canStream())) return prepareOriginal(name, album)
  entry.opening ??= startStream(name, entry, album).finally(() => (entry.opening = undefined))
  try {
    const url = await entry.opening
    if (!preload) entry.stream?.wake()
    return url
  } catch (error) {
    if (preload && entry.meta.size > preload) throw error
    return prepareOriginal(name, album)
  }
}

export function streamFailed(name: string, src: string, album?: string) {
  const entry = (album ? shared : personal).get(name)
  if (entry?.stream?.url === src) {
    if (entry.reopened) entry.whole = true
    entry.reopened = true
    entry.stream.close()
    entry.stream = undefined
  }
  return isStream(src)
}

async function findMotion(url: string) {
  const file = await (await fetch(url)).blob()
  if (!/^image\/(jpe?g|hei[cf])$/.test(file.type)) return
  const text = new TextDecoder('latin1').decode(await file.arrayBuffer())
  if (!/MotionPhoto|MicroVideo/.test(text)) return
  const at = Math.max(...['ftypmp4', 'ftypisom'].map((mark) => text.lastIndexOf(mark)))
  if (at > 4) return file.slice(at - 4, undefined, 'video/mp4')
}

export async function prepareLive({ name, album, live_video }: Pick<Photo, 'name' | 'album' | 'live_video'>) {
  const entries = album ? shared : personal
  const entry = entries.get(name)
  if (!entry?.url && !entry?.screen) return
  if (entry.motion) return entry.motion
  let clip = entry.embedded
  if ((entry.meta?.live || live_video) && entry.still) {
    const key = mediaKey(album)
    const response = await readEncrypted('live', name, controller.signal, album)
    const packet = response.headers.get('X-Photos-Live') ?? entry.meta?.live
    if (packet) clip = await decryptLive(key, name, await response.blob(), packet, entry.still)
    if (mediaKey(album) !== key || entries.get(name) !== entry || !(entry.url || entry.screen)) return
  }
  if (!clip && !entry.url && (entry.moving || entry.meta?.motionOffset)) {
    await prepareOriginal(name, album)
    clip = entry.embedded
  }
  if (!clip && entry.url) clip = await findMotion(entry.url).catch(() => undefined)
  if (clip && entries.get(name) === entry && (entry.url || entry.screen)) return entry.motion ??= URL.createObjectURL(clip)
}

export async function originalFile(photo: Photo) {
  const entries = photo.album ? shared : personal
  const url = await prepareOriginal(photo.name, photo.album, false)
  const { name, date, ...meta } = entries.get(photo.name)!.meta!
  const live = meta.live || photo.live_video
  const blob = await (await fetch(url)).blob()
  const motion = live && (await prepareLive(photo).catch(() => undefined))
  return {
    name,
    blob,
    date: new Date(photo.taken || date),
    clip: motion ? await (await fetch(motion)).blob() : undefined,
    clipMissed: Boolean(live && !motion),
  }
}

export async function stageOriginal(photo: Photo, slot: number) {
  const entry = (photo.album ? shared : personal).get(photo.name)
  const { photosBackup } = await import('../native/backup')
  const { plugin } = await photosBackup()
  let staged = false
  if (entry?.meta?.mime.startsWith('video/')) {
    await prepareVideo(photo.name, photo.album)
    const video = entry.stream?.id
    if (video)
      staged = await plugin.stageFile({ slot, name: entry.meta.name, video }).then(
        () => true,
        () => false,
      )
  }
  if (!staged) {
    const { name, blob } = await originalFile(photo)
    const { stage } = await import('../native/save')
    await stage(slot, name, blob)
  }
  mediaKey(photo.album)
  const { name, mime } = (photo.album ? shared : personal).get(photo.name)!.meta!
  return { name, mime }
}

export async function saveOriginal(photo: Photo) {
  if (import.meta.env.VITE_NATIVE) {
    const { photosBackup } = await import('../native/backup')
    const { plugin } = await photosBackup()
    await plugin.saveVaultPhoto({ slot: 0, ...(await stageOriginal(photo, 0)) })
  } else {
    const url = await prepareOriginal(photo.name, photo.album)
    const { name } = (photo.album ? shared : personal).get(photo.name)!.meta!
    const link = document.createElement('a')
    link.href = url
    link.download = name
    link.click()
  }
}
