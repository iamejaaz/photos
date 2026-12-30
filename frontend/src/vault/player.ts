import { base64 } from './crypto'
import type { Source } from './reader'

const PATH = '/photos/~video/'
type Video = { size: number; mime: string; chunk: number; awake: Promise<void>; wake: () => void }
type Call = { resolve: (buffer: ArrayBuffer) => void; reject: (error: Error) => void }

const videos = new Map<string, Video>()
const calls = new Map<number, Call>()
let count = 0
let worker: Worker | undefined
let probe: Promise<boolean> | undefined

const oldFirefox = Number(/Firefox\/(\d+)/.exec(navigator.userAgent)?.[1] ?? 153) < 153
const native = Boolean(import.meta.env.VITE_NATIVE)
export const streamable = () => native || (!oldFirefox && Boolean(navigator.serviceWorker?.controller))
export const isStream = (url: string) =>
  native ? /\/_photos_media_\/~video\/|^photos-media:\/\/video\//.test(url) : url.startsWith(window.location.origin + PATH)

export async function canStream() {
  if (native) return true
  if (!streamable()) return false
  probe ??= fetch(PATH + 'ready').then(({ status }) => status === 204, () => false)
  const ready = await probe
  if (!ready) probe = undefined
  return ready
}

const device = async () => (await import('../native/media')).media()

async function openOnDevice(path: string, mime: string, { key, header, macs, start, size, chunk, kept }: Source) {
  const { plugin } = await device()
  const opening = plugin.openVideo({ path, mime, key: base64(key), header: base64(header), macs: base64(macs), start, size, chunk, kept })
  key.fill(0)
  const { id, url } = await opening
  return {
    id,
    url,
    size,
    wake: () => void plugin.wakeVideo({ id }).catch(() => {}),
    slice: (from: number, to: number) => ({
      arrayBuffer: async () => {
        const { data } = await plugin.readVideo({ id, from, to: Math.min(to, size) })
        return Uint8Array.from(atob(data), (c) => c.charCodeAt(0)).buffer
      },
    }),
    close: () => void plugin.closeVideo({ id }).catch(() => {}),
  }
}

export function closeStreams() {
  if (native) return void device().then(({ plugin }) => plugin.closeVideos()).catch(() => {})
  worker?.terminate()
  worker = undefined
  videos.forEach(({ wake }) => wake())
  videos.clear()
  calls.forEach(({ reject }) => reject(new Error('Closed')))
  calls.clear()
}

function start() {
  const next = new Worker(new URL('./reader.worker.ts', import.meta.url), { type: 'module' })
  next.onerror = closeStreams
  next.onmessage = ({ data }) => {
    const call = calls.get(data.call)
    calls.delete(data.call)
    if (data.failed) call?.reject(new Error('Unreadable video'))
    else call?.resolve(data.buffer)
  }
  return next
}

function ask(message: object, signal?: AbortSignal) {
  const call = ++count
  const target = (worker ??= start())
  signal?.addEventListener('abort', () => target.postMessage({ kind: 'stop', call }), { once: true })
  return new Promise<ArrayBuffer>((resolve, reject) => {
    calls.set(call, { resolve, reject })
    target.postMessage({ ...message, call })
  })
}

async function read(id: string, from: number, to: number, ahead = false, signal?: AbortSignal) {
  if (!videos.has(id)) throw new Error('Closed')
  return ask({ kind: 'read', id, from, to, ahead }, signal)
}

function close(id: string) {
  videos.get(id)?.wake()
  if (!videos.delete(id)) return
  worker?.postMessage({ kind: 'close', id })
  if (!videos.size) closeStreams()
}

export async function openStream(path: string, mime: string, source: Source) {
  if (native) return openOnDevice(path, mime, source)
  const id = crypto.randomUUID()
  const { size, chunk } = source
  let wake = () => {}
  const awake = new Promise<void>((resolve) => (wake = resolve))
  videos.set(id, { size, mime, chunk, awake, wake })
  try {
    const opened = ask({ kind: 'open', id, path, source })
    source.key.fill(0)
    await opened
  } catch (error) {
    close(id)
    throw error
  }
  return {
    id,
    url: window.location.origin + PATH + id,
    size,
    wake,
    slice: (from: number, to: number) => ({ arrayBuffer: () => read(id, from, Math.min(to, size)) }),
    close: () => close(id),
  }
}

async function answer(id: string, range: string | null, signal: AbortSignal) {
  const video = videos.get(id)
  const asked = /^bytes=(\d+)-(\d*)$/.exec(range ?? '')
  if (!video || !asked) return null
  const { size, mime, chunk } = video
  const from = Number(asked[1])
  if (from >= size) return { status: 416, headers: { 'Content-Range': `bytes */${size}` } }
  const at = Math.min(size, (Math.floor(from / chunk) + 1) * chunk)
  const to = asked[2] ? Math.min(size, Number(asked[2]) + 1) : at
  if (to <= from) return null
  const next = Math.min(at, to)
  if (from >= chunk && at < size) await video.awake
  return {
    status: 206,
    headers: {
      'Accept-Ranges': 'bytes',
      'Cache-Control': 'no-store',
      'Content-Length': String(to - from),
      'Content-Range': `bytes ${from}-${to - 1}/${size}`,
      'Content-Type': mime,
    },
    body: await read(id, from, next, true, signal),
    next,
    to,
  }
}

if (!native)
  navigator.serviceWorker?.addEventListener('message', async ({ data, ports: [port] }) => {
    if (!data?.video || !port) return
    const control = new AbortController()
    port.onmessage = () => control.abort()
    const reply = await answer(data.video, data.range, control.signal).catch(() => null)
    port.postMessage(reply, reply?.body ? [reply.body] : [])
    port.close()
  })
