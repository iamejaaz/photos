import sodium from 'libsodium-wrappers-sumo'
import { keepFile, keptFile } from './originals'
import { openReader, type Load, type Source } from './reader'
import { privateOptions } from './transport'

const RETRIES = 2
const readers = new Map<string, ReturnType<typeof openReader>>()
const reads = new Map<number, AbortController>()

const loader = (path: string, kept: Source['kept']): Load => {
  const download = downloader(path)
  if (!kept) return download
  return async (from, to, total, signal) => {
    const key = `${kept.key}~${from}`
    const saved = kept.fresh ? undefined : await keptFile(key, kept.stamp)
    if (saved?.byteLength === to - from) return new Uint8Array(saved)
    const bytes = await download(from, to, total, signal)
    void keepFile(key, kept.stamp, bytes.buffer as ArrayBuffer)
    return bytes
  }
}

const downloader = (path: string): Load => async (from, to, total, signal) => {
  for (let left = RETRIES; ; left--) {
    try {
      const response = await fetch(path, { ...privateOptions, headers: { Range: `bytes=${from}-${to - 1}` }, signal })
      if (response.status !== 206 || response.headers.get('Content-Range') !== `bytes ${from}-${to - 1}/${total}`) {
        void response.body?.cancel()
        throw new Error('Invalid media range')
      }
      return new Uint8Array(await response.arrayBuffer())
    } catch (error) {
      if (!left || signal.aborted || !(error instanceof TypeError)) throw error
      await new Promise((resolve) => setTimeout(resolve, 1000))
    }
  }
}

async function open(id: string, path: string, source: Source) {
  await sodium.ready
  let reader
  try {
    reader = openReader(sodium, source, loader(path, source.kept))
  } finally {
    source.key.fill(0)
  }
  readers.set(id, reader)
  reader.warm()
  await reader.read(0, 1)
}

async function read(call: number, id: string, from: number, to: number, ahead: boolean) {
  const control = new AbortController()
  reads.set(call, control)
  try {
    return await readers.get(id)!.read(from, to, { ahead, signal: control.signal })
  } finally {
    reads.delete(call)
  }
}

self.onmessage = async ({ data }) => {
  const { kind, call, id } = data
  if (kind === 'stop') return reads.get(call)?.abort()
  if (kind === 'close') {
    readers.get(id)?.close()
    return void readers.delete(id)
  }
  try {
    if (kind === 'open') {
      await open(id, data.path, data.source)
      self.postMessage({ call })
    } else {
      const { buffer } = await read(call, id, data.from, data.to, data.ahead)
      self.postMessage({ call, buffer }, { transfer: [buffer] })
    }
  } catch {
    self.postMessage({ call, failed: true })
  }
}
