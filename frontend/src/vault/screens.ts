import { base64, decode, type FileWrap, needsDecoding, open, seal, sodium } from './crypto'
import { currentKey } from './session'
import { privateCall } from './transport'

const EDGE = 2048
export const LARGE = 1024 * 1024
const LIMIT = 2 * 1024 * 1024 - 64
type Key = ReturnType<typeof currentKey>

const viewable = (mime: string) => /^image\/jpe?g$/.test(mime)
export const wantsScreen = (mime: string, size: number) => (viewable(mime) ? size > LARGE : needsDecoding(mime))

async function shrink(image: Blob) {
  const bitmap = await createImageBitmap(image).catch(async () => {
    const { decodeHeic } = await import('./heic')
    return createImageBitmap((await decodeHeic(image)).blob)
  })
  try {
    const scale = Math.min(1, EDGE / Math.max(bitmap.width, bitmap.height))
    const canvas = document.createElement('canvas')
    canvas.width = Math.max(1, Math.round(bitmap.width * scale))
    canvas.height = Math.max(1, Math.round(bitmap.height * scale))
    const context = canvas.getContext('2d')!
    context.imageSmoothingQuality = 'high'
    context.drawImage(bitmap, 0, 0, canvas.width, canvas.height)
    return await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/jpeg', 0.85))
  } finally {
    bitmap.close()
  }
}

const moves = async (file: Blob) =>
  /MotionPhoto|MicroVideo/.test(new TextDecoder('latin1').decode(await file.arrayBuffer()))

async function secret(key: Key, wrap: FileWrap) {
  return open(await sodium(), key, decode(wrap.packet, 72), wrap.context)
}

export async function openScreen(key: Key, id: string, wrap: FileWrap, packet: ArrayBuffer) {
  const fileKey = await secret(key, wrap)
  try {
    const plain = open(await sodium(), fileKey, new Uint8Array(packet), 'screen:' + id)
    return { moving: plain[0] === 1, image: new Blob([plain.slice(1)], { type: 'image/jpeg' }) }
  } finally {
    fileKey.fill(0)
  }
}

let queue: Promise<unknown> = Promise.resolve()

export function saveScreen(key: Key, node: string, id: string, wrap: FileWrap, original: Blob, image = original) {
  const job = queue.then(async () => {
    if (!wantsScreen(original.type, original.size) || currentKey() !== key) return false
    const small = await shrink(image).catch(() => null)
    if (!small || small.size > LIMIT || (viewable(original.type) && small.size >= original.size)) return false
    const plain = new Uint8Array(small.size + 1)
    plain[0] = Number(await moves(original))
    plain.set(new Uint8Array(await small.arrayBuffer()), 1)
    const fileKey = await secret(key, wrap)
    let packet: Uint8Array
    try {
      packet = seal(await sodium(), fileKey, plain, 'screen:' + id)
    } finally {
      fileKey.fill(0)
    }
    if (currentKey() !== key) return false
    await privateCall('photos.api.vault.set_screen', { node, packet: base64(packet) })
    return true
  })
  queue = job.catch(() => {})
  return job
}

export async function screenUpload(key: Key, node: string, file: File, encrypted: File) {
  if (!wantsScreen(file.type, file.size)) return
  const head = new Uint8Array(await encrypted.slice(8, 144).arrayBuffer())
  const id = new TextDecoder().decode(head.subarray(0, 64))
  await saveScreen(key, node, id, { packet: base64(head.slice(64)), context: 'key:' + id }, file)
}
