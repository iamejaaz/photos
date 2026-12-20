import { sha256 } from '@noble/hashes/sha2.js'

export type VaultKey = CryptoKey
export type Preview = {
  name: string
  mime: string
  date: number
  thumb: string
  size: number
  width: number
  height: number
  duration: number
}

const utf8 = new TextEncoder()
const random = (size: number) => crypto.getRandomValues(new Uint8Array(size))
export const chunkBytes = 4194304
const maxPreview = 524288
const hex = (data: ArrayBuffer) =>
  Array.from(new Uint8Array(data), (b) => b.toString(16).padStart(2, '0')).join('')

export function base64(data: ArrayBuffer) {
  const bytes = new Uint8Array(data)
  if ('toBase64' in bytes && typeof bytes.toBase64 === 'function') return bytes.toBase64()
  let result = ''
  for (let i = 0; i < bytes.length; i += 24576)
    result += btoa(String.fromCharCode(...bytes.subarray(i, i + 24576)))
  return result
}

function decode(value: string, length: number) {
  const bytes = Uint8Array.from(atob(value), (c) => c.charCodeAt(0))
  if (bytes.length !== length || base64(bytes.buffer) !== value) throw new Error('Invalid vault data')
  return bytes
}

const aes = (raw: BufferSource, extractable = false) =>
  crypto.subtle.importKey('raw', raw, 'AES-GCM', extractable, ['encrypt', 'decrypt'])

async function passwordKey(passphrase: string, salt: Uint8Array<ArrayBuffer>) {
  const raw = await crypto.subtle.importKey(
    'raw',
    utf8.encode(passphrase.normalize('NFC')),
    'PBKDF2',
    false,
    ['deriveKey']
  )
  return crypto.subtle.deriveKey(
    { name: 'PBKDF2', salt, iterations: 600000, hash: 'SHA-256' },
    raw,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt']
  )
}

async function seal(key: CryptoKey, data: BufferSource, context: string) {
  const iv = random(12)
  const body = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv, additionalData: utf8.encode(context) },
    key,
    data
  )
  return { iv, body }
}

function open(key: CryptoKey, packet: Uint8Array<ArrayBuffer>, context: string) {
  return crypto.subtle.decrypt(
    { name: 'AES-GCM', iv: packet.subarray(0, 12), additionalData: utf8.encode(context) },
    key,
    packet.subarray(12)
  )
}

async function wrap(key: CryptoKey, master: Uint8Array<ArrayBuffer>, context: string) {
  const { iv, body } = await seal(key, master, context)
  const packet = new Uint8Array(60)
  packet.set(iv)
  packet.set(new Uint8Array(body), 12)
  return base64(packet.buffer)
}

export async function createVault(passphrase: string) {
  if (passphrase.trim().length < 12) throw new Error('Use at least 12 characters')
  const master = random(32)
  const salt = random(16)
  const code = random(32)
  const envelope = JSON.stringify({
    v: 1,
    salt: base64(salt.buffer),
    pass: await wrap(await passwordKey(passphrase, salt), master, 'PHE1:pass'),
    recovery: await wrap(await aes(code), master, 'PHE1:recovery'),
  })
  const recovery = base64(code.buffer).replaceAll('+', '-').replaceAll('/', '_').slice(0, -1)
  return { key: await aes(master, true), envelope, recovery }
}

export async function unlockVault(envelope: string, secret: string, recovery = false) {
  const data = JSON.parse(envelope)
  if (data.v !== 1) throw new Error('Unsupported vault version')
  const key = recovery
    ? await aes(decode(secret.trim().replaceAll('-', '+').replaceAll('_', '/') + '=', 32))
    : await passwordKey(secret, decode(data.salt, 16))
  const kind = recovery ? 'recovery' : 'pass'
  return aes(await open(key, decode(data[kind], 60), 'PHE1:' + kind), true)
}

export const exportMaster = async (key: VaultKey) => base64(await crypto.subtle.exportKey('raw', key))

const names = new WeakMap<File, { key: VaultKey; name: string }>()

async function digest(file: Blob) {
  if (file.size <= 4 * chunkBytes) return crypto.subtle.digest('SHA-256', await file.arrayBuffer())
  const hash = sha256.create()
  try {
    for (let offset = 0; offset < file.size; offset += chunkBytes) {
      hash.update(new Uint8Array(await file.slice(offset, offset + chunkBytes).arrayBuffer()))
    }
    return new Uint8Array(hash.digest()).buffer
  } finally {
    hash.destroy()
  }
}

export async function encryptedName(key: VaultKey, file: File) {
  const cached = names.get(file)
  if (cached?.key === key) return cached.name
  const checksum = await digest(file)
  const mac = await crypto.subtle.importKey(
    'raw',
    await crypto.subtle.exportKey('raw', key),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  )
  const name =
    hex(await crypto.subtle.sign('HMAC', mac, utf8.encode('PHE2:dedup:' + hex(checksum)))) + '.penc'
  names.set(file, { key, name })
  return name
}

export function supportedMime(mime: string) {
  return /^(image\/(jpeg|jpg|png|gif|bmp|webp|avif|heic|heif|heic-sequence|heif-sequence|tiff|x-adobe-dng|dng)|video\/(mp4|quicktime|webm|x-matroska|x-m4v|mpeg|3gpp|3gpp2|x-msvideo|mp2t))$/.test(
    mime
  )
}

type Visual = Pick<Preview, 'thumb' | 'width' | 'height' | 'duration'>

async function frame(
  source: CanvasImageSource,
  width: number,
  height: number,
  duration = 0
): Promise<Visual> {
  const canvas = document.createElement('canvas')
  const scale = Math.min(1, 480 / Math.max(width, height))
  canvas.width = Math.max(1, Math.round(width * scale))
  canvas.height = Math.max(1, Math.round(height * scale))
  const ctx = canvas.getContext('2d')
  if (!ctx) throw new Error('Cannot create thumbnail')
  ctx.drawImage(source, 0, 0, canvas.width, canvas.height)
  const jpeg = await new Promise<Blob>((resolve, reject) =>
    canvas.toBlob(
      (blob) => (blob ? resolve(blob) : reject(new Error('Cannot encode thumbnail'))),
      'image/jpeg',
      0.8
    )
  )
  return { thumb: base64(await jpeg.arrayBuffer()), width, height, duration }
}

async function thumbnail(file: File): Promise<Visual> {
  if (file.type.startsWith('image/')) {
    const image = await createImageBitmap(file)
    try {
      return await frame(image, image.width, image.height)
    } finally {
      image.close()
    }
  }
  const video = document.createElement('video')
  const url = URL.createObjectURL(file)
  video.muted = true
  video.playsInline = true
  video.preload = 'auto'
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    await new Promise<void>((resolve, reject) => {
      const failed = () => reject(new Error('Cannot decode this video'))
      timer = setTimeout(failed, 30000)
      video.onerror = failed
      video.onloadeddata = () => {
        if (!Number.isFinite(video.duration) || video.duration <= 0) return failed()
        video.onseeked = () => resolve()
        video.currentTime = Math.min(0.05, video.duration / 2)
      }
      video.src = url
      video.load()
    })
    return await frame(video, video.videoWidth, video.videoHeight, video.duration)
  } finally {
    clearTimeout(timer)
    video.onerror = video.onloadeddata = video.onseeked = null
    video.removeAttribute('src')
    video.load()
    URL.revokeObjectURL(url)
  }
}

function validate(data: Preview, legacy = false): Preview {
  const positive = (n: number) => Number.isSafeInteger(n) && n > 0
  if (
    !data ||
    typeof data.name !== 'string' ||
    !data.name ||
    /[\x00/\\]/.test(data.name) ||
    typeof data.thumb !== 'string' ||
    data.thumb.length > maxPreview ||
    !data.thumb.startsWith('/9j/') ||
    typeof data.mime !== 'string' ||
    !supportedMime(data.mime) ||
    !Number.isSafeInteger(data.date) ||
    !positive(data.size)
  )
    throw new Error('Invalid media metadata')
  const jpeg = atob(data.thumb)
  if (!jpeg.endsWith('\xff\xd9') || btoa(jpeg) !== data.thumb) throw new Error('Invalid thumbnail')
  if (legacy && data.mime.startsWith('image/')) return { ...data, width: 0, height: 0, duration: 0 }
  if (
    !positive(data.width) ||
    !positive(data.height) ||
    !Number.isFinite(data.duration) ||
    (data.mime.startsWith('video/') ? data.duration <= 0 : data.duration !== 0)
  )
    throw new Error('Invalid media dimensions')
  return data
}

const chunkAAD = (id: string, index: number, size: number) => 'PHE2:chunk:' + id + ':' + index + ':' + size

export async function encryptMedia(
  key: VaultKey,
  file: File,
  visual: (file: File) => Promise<Visual> = thumbnail
) {
  if (!supportedMime(file.type) || !file.size) throw new Error('Unsupported media')
  const [name, { thumb, width, height, duration }] = await Promise.all([
    encryptedName(key, file),
    visual(file),
  ])
  const id = name.slice(0, -5)
  const metadata = validate({
    name: file.name,
    mime: file.type,
    date: file.lastModified,
    size: file.size,
    thumb,
    width,
    height,
    duration,
  })
  const raw = random(32)
  const fileKey = await aes(raw)
  const wrapped = await seal(key, raw, 'PHE2:key:' + id)
  const preview = await seal(fileKey, utf8.encode(JSON.stringify(metadata)), 'PHE2:preview:' + id)
  const length = 124 + 12 + preview.body.byteLength
  if (length > maxPreview) throw new Error('Thumbnail too large')
  const header = new Uint8Array(8)
  header.set(utf8.encode('PHE2'))
  new DataView(header.buffer).setUint32(4, length)
  const parts: BlobPart[] = [header, utf8.encode(id), wrapped.iv, wrapped.body, preview.iv, preview.body]
  for (let offset = 0; offset < file.size; offset += chunkBytes) {
    const plain = await file.slice(offset, offset + chunkBytes).arrayBuffer()
    const chunk = await seal(fileKey, plain, chunkAAD(id, offset / chunkBytes, file.size))
    parts.push(new Blob([chunk.iv, chunk.body]))
  }
  return new File(parts, name, { type: 'application/octet-stream' })
}

export const encryptPhoto = encryptMedia

async function unpack(key: VaultKey, filename: string, packet: ArrayBuffer) {
  if (packet.byteLength < 28 || packet.byteLength > maxPreview) throw new Error('Invalid preview')
  const bytes = new Uint8Array(packet)
  const id = new TextDecoder().decode(bytes.subarray(0, 64))
  const v2 = /^[a-f0-9]{64}$/.test(id)
  if (v2 && /^[a-f0-9]{64}\.penc$/.test(filename) && id + '.penc' !== filename)
    throw new Error('Unexpected media identity')
  if (v2 && bytes.length < 152) throw new Error('Invalid key packet')
  const fileKey = v2 ? await aes(await open(key, bytes.subarray(64, 124), 'PHE2:key:' + id)) : key
  const raw = v2
    ? await open(fileKey, bytes.subarray(124), 'PHE2:preview:' + id)
    : await open(key, bytes, 'PHE1:preview:' + filename)
  const metadata = validate(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(raw)), !v2)
  return { metadata, fileKey, id: v2 ? id : null }
}

export async function decryptPreview(key: VaultKey, filename: string, packet: ArrayBuffer): Promise<Preview> {
  return (await unpack(key, filename, packet)).metadata
}

export async function decryptBlob(key: VaultKey, filename: string, wholeFile: Blob): Promise<Blob> {
  const header = new DataView(await wholeFile.slice(0, 8).arrayBuffer())
  const length = header.getUint32(4)
  if (length < 28 || length > maxPreview) throw new Error('Invalid preview length')
  const start = 8 + length
  const { metadata, fileKey, id } = await unpack(key, filename, await wholeFile.slice(8, start).arrayBuffer())
  const chunks = id ? Math.ceil(metadata.size / chunkBytes) : 1
  if (
    header.getUint32(0) !== (id ? 0x50484532 : 0x50484531) ||
    wholeFile.size !== start + metadata.size + 28 * chunks
  )
    throw new Error('Invalid media length or version')
  const parts: Blob[] = []
  for (let index = 0; index < chunks; index++) {
    const offset = start + index * (chunkBytes + 28)
    const packet = await wholeFile.slice(offset, id ? offset + chunkBytes + 28 : undefined).arrayBuffer()
    const aad = id ? chunkAAD(id, index, metadata.size) : 'PHE1:original:' + filename
    parts.push(new Blob([await open(fileKey, new Uint8Array(packet), aad)]))
  }
  return new Blob(parts, { type: metadata.mime })
}

export async function decryptOriginal(key: VaultKey, filename: string, wholeFile: ArrayBuffer) {
  return (await decryptBlob(key, filename, new Blob([wholeFile]))).arrayBuffer()
}
