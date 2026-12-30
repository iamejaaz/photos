import { media } from '../native/media'
import { nativePlatform } from '../native/platform'
import { base64, isHeic, isRaw } from './crypto'

const LIMIT = 16 * 1024 * 1024
type Decoded = { width: number; height: number; blob: Blob }
const decoded = new WeakMap<Blob, Promise<Decoded>>()

async function onPhone(file: Blob) {
  const { plugin } = await media()
  const { data, width, height } = await plugin.decodePhoto({ data: base64(await file.arrayBuffer()) })
  return { width, height, blob: new Blob([Uint8Array.from(atob(data), (c) => c.charCodeAt(0))], { type: 'image/jpeg' }) }
}

async function inWorker(file: Blob) {
  const data = await file.arrayBuffer()
  const worker = new Worker(new URL('./heic.worker.ts', import.meta.url), { type: 'module' })
  try {
    return await new Promise<Decoded>((resolve, reject) => {
      worker.onerror = () => reject(new Error('Unsupported media'))
      worker.onmessage = ({ data: answer }) => (answer.error ? reject(new Error('Unsupported media')) : resolve(answer))
      worker.postMessage(data, [data])
    })
  } finally {
    worker.terminate()
  }
}

async function decode(file: Blob): Promise<Decoded> {
  if (isRaw(file.type)) return (await import('./raw')).rawPhoto(file)
  if (!isHeic(file.type)) throw new Error('Unsupported media')
  if (nativePlatform() === 'android' && file.size <= LIMIT) return onPhone(file).catch(() => inWorker(file))
  return inWorker(file)
}

export function decodeHeic(file: Blob) {
  let job = decoded.get(file)
  if (!job) {
    decoded.set(file, (job = decode(file)))
    job.catch(() => decoded.delete(file))
  }
  return job
}
