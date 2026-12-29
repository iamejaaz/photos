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
export const streamable = () =>
  !import.meta.env.VITE_NATIVE && !oldFirefox && Boolean(navigator.serviceWorker?.controller)
export const isStream = (url: string) => url.startsWith(window.location.origin + PATH)

export async function canStream() {
  if (!streamable()) return false
  probe ??= fetch(PATH + 'ready').then(({ status }) => status === 204, () => false)
  const ready = await probe
  if (!ready) probe = undefined
  return ready
}

export function closeStreams() {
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

if (!import.meta.env.VITE_NATIVE)
  navigator.serviceWorker?.addEventListener('message', async ({ data, ports: [port] }) => {
    if (!data?.video || !port) return
    const control = new AbortController()
    port.onmessage = () => control.abort()
    const reply = await answer(data.video, data.range, control.signal).catch(() => null)
    port.postMessage(reply, reply?.body ? [reply.body] : [])
    port.close()
  })
