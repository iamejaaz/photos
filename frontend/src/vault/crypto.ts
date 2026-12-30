export type VaultKey = Uint8Array
export type Preview = {
  name: string
  description?: string
  ownerInfo?: string
  versionKey?: string
  live?: string
  motionOffset?: number
  mime: string
  date: number
  thumb: string
  size: number
  width: number
  height: number
  duration: number
}

const utf8 = new TextEncoder()
const strictText = new TextDecoder('utf-8', { fatal: true })
const packetOverhead = 24 + 16 // XChaCha20-Poly1305 nonce and authentication tag
const keyEnd = 64 + 32 + packetOverhead // identifier and wrapped file key
const random = (size: number) => crypto.getRandomValues(new Uint8Array(size))
export const chunkBytes = 4194304
const maxPreview = 524288

export function base64(data: ArrayBuffer | Uint8Array) {
  const bytes = data instanceof Uint8Array ? data : new Uint8Array(data)
  if ('toBase64' in bytes && typeof bytes.toBase64 === 'function') return bytes.toBase64()
  let result = ''
  for (let i = 0; i < bytes.length; i += 24576)
    result += btoa(String.fromCharCode(...bytes.subarray(i, i + 24576)))
  return result
}

export function decode(value: string, length: number) {
  const bytes = Uint8Array.from(atob(value), (c) => c.charCodeAt(0))
  if (bytes.length !== length || base64(bytes.buffer) !== value) throw new Error('Invalid vault data')
  return bytes
}

type Sodium = typeof import('libsodium-wrappers-sumo').default
export async function sodium() {
  const { default: s } = await import('libsodium-wrappers-sumo')
  await s.ready
  return s
}

// Argon2's 64 MiB allocation is released when the worker exits.
async function passwordKey(password: string, salt: Uint8Array): Promise<VaultKey> {
  if (typeof Worker === 'undefined') return (await import('./argon.worker.ts')).derive(password, salt)
  const worker = new Worker(new URL('./argon.worker.ts', import.meta.url), { type: 'module' })
  try {
    return await new Promise<VaultKey>((resolve, reject) => {
      worker.onerror = reject
      worker.onmessage = ({ data }) => data ? resolve(data) : reject(new Error('Key derivation failed'))
      worker.postMessage({ password, salt })
    })
  } finally {
    worker.terminate()
  }
}

export function seal(s: Sodium, key: VaultKey, data: Uint8Array, context: string) {
  const nonce = random(24)
  const body = s.crypto_aead_xchacha20poly1305_ietf_encrypt(data, 'PHS1:' + context, null, nonce, key)
  const packet = new Uint8Array(nonce.length + body.length)
  packet.set(nonce)
  packet.set(body, nonce.length)
  return packet
}

export function open(s: Sodium, key: VaultKey, packet: Uint8Array, context: string) {
  return s.crypto_aead_xchacha20poly1305_ietf_decrypt(
    null, packet.subarray(24), 'PHS1:' + context, packet.subarray(0, 24), key
  )
}

function recoveryBytes(s: Sodium, key: VaultKey) {
  return s.crypto_auth_hmacsha256('PHS1:offline-recovery', requireKey(key))
}

// Earlier accounts used independent random codes. Never show a guessed replacement.
export async function recoveryCode(key: VaultKey, envelope: string) {
  const s = await sodium()
  const code = recoveryBytes(s, key)
  let check: VaultKey | undefined
  try {
    check = open(s, code, decode(JSON.parse(envelope).recovery, 72), 'recovery')
    if (!s.memcmp(check, requireKey(key))) throw new Error()
    return s.to_base64(code, s.base64_variants.URLSAFE_NO_PADDING)
  } finally {
    code.fill(0)
    check?.fill(0)
  }
}

export async function opensAccount(key: VaultKey, envelope: string, sharing?: { public_key: string; private_key: string } | null) {
  try {
    await recoveryCode(key, envelope)
    return true
  } catch {
    if (!sharing) return false
  }
  try {
    open(await sodium(), key, decode(sharing.private_key, 72), 'identity:' + sharing.public_key).fill(0)
    return true
  } catch {
    return false
  }
}

// Only a lookup digest and an authenticated ciphertext ever reach the relay.
// Bind both to the site, owner and exact envelope through the trust scope.
async function linkSecret(scope: string, token?: string) {
  const s = await sodium()
  const secret = token === undefined ? random(16) : decode(token.replaceAll('-', '+').replaceAll('_', '/') + '==', 16)
  const code = s.to_base64(secret, s.base64_variants.URLSAFE_NO_PADDING)
  const key = s.crypto_generichash(32, 'PHS1:link:' + scope, secret)
  secret.fill(0)
  return { s, code, key, id: s.crypto_generichash(32, 'PHS1:lookup', key, 'hex') }
}

export async function createLink(master: VaultKey, scope: string) {
  const { s, key, id, code } = await linkSecret(scope)
  try {
    return { id, code, packet: base64(seal(s, key, requireKey(master), 'device:' + scope)) }
  } finally {
    key.fill(0)
  }
}

export async function openLink(scope: string, code: string, claim: (id: string) => Promise<string>) {
  const { s, key, id } = await linkSecret(scope, code)
  try {
    return open(s, key, decode(await claim(id), 72), 'device:' + scope)
  } finally {
    key.fill(0)
  }
}

export async function createVault(passphrase?: string) {
  if (passphrase !== undefined && passphrase.trim().length < 12) throw new Error('Use at least 12 characters')
  const salt = random(16)
  const s = await sodium()
  const key = random(32)
  // Domain-separated so an unlocked device can reproduce its optional offline code.
  const code = recoveryBytes(s, key)
  const recovery = s.to_base64(code, s.base64_variants.URLSAFE_NO_PADDING)
  // Keep both v3 unlock paths usable in older clients without a second password.
  let pass: VaultKey | undefined
  try {
    pass = await passwordKey(passphrase ?? recovery, salt)
    const envelope = JSON.stringify({
      v: 3,
      salt: base64(salt.buffer),
      pass: base64(seal(s, pass, key, 'pass').buffer),
      recovery: base64(seal(s, code, key, 'recovery').buffer),
    })
    return { key, envelope, recovery }
  } catch (error) {
    key.fill(0)
    throw error
  } finally {
    pass?.fill(0)
    code.fill(0)
  }
}

export async function changePassword(master: VaultKey, previous: string, password: string) {
  if (password.trim().length < 12) throw new Error('Use at least 12 characters')
  const salt = random(16)
  const s = await sodium()
  const key = await passwordKey(password, salt)
  try {
    return JSON.stringify({ ...JSON.parse(previous), salt: base64(salt), pass: base64(seal(s, key, requireKey(master), 'pass')) })
  } finally {
    key.fill(0)
  }
}

export async function unlockVault(envelope: string, secret: string, recovery = false) {
  const data = JSON.parse(envelope)
  if (data.v !== 3) throw new Error('Unsupported vault version')
  const s = await sodium()
  const kind = recovery ? 'recovery' : 'pass'
  const packet = decode(data[kind], 72)
  const key = recovery
    ? decode(secret.trim().replaceAll('-', '+').replaceAll('_', '/') + '=', 32)
    : await passwordKey(secret, decode(data.salt, 16))
  try {
    return open(s, key, packet, kind)
  } finally {
    key.fill(0)
  }
}

// A lock can wipe the master while a file read or thumbnail is in flight.
export function requireKey(key: VaultKey) {
  if (!key.some(Boolean)) throw new Error('Photos locked')
  return key
}

const names = new WeakMap<VaultKey, WeakMap<File, string>>()

async function digest(s: Sodium, file: Blob) {
  if (file.size <= 4 * chunkBytes)
    return s.to_hex(new Uint8Array(await crypto.subtle.digest('SHA-256', await file.arrayBuffer())))
  const hash = s.crypto_hash_sha256_init()
  let checksum: string
  try {
    for (let offset = 0; offset < file.size; offset += chunkBytes)
      s.crypto_hash_sha256_update(hash, await read(file, offset, chunkBytes))
  } finally {
    // The wrapper frees hash state on finalization, including after a failed read.
    checksum = s.crypto_hash_sha256_final(hash, 'hex')
  }
  return checksum
}

export async function copyName(key: VaultKey, checksum: string) {
  return (await sodium()).crypto_auth_hmacsha256('PHS1:dedup:' + checksum, requireKey(key), 'hex') + '.penc'
}

export async function encryptedName(key: VaultKey, file: File) {
  const cache = names.get(key) ?? new WeakMap<File, string>()
  names.set(key, cache)
  const cached = cache.get(file)
  if (cached) return cached
  const s = await sodium()
  const checksum = await digest(s, file)
  const name = await copyName(key, checksum)
  cache.set(file, name)
  return name
}

export function supportedMime(mime: string) {
  return /^(image\/(jpeg|jpg|png|gif|bmp|webp|avif|heic|heif|heic-sequence|heif-sequence|tiff|x-adobe-dng|dng)|video\/(mp4|quicktime|webm|x-matroska|x-m4v|mpeg|3gpp|3gpp2|x-msvideo|mp2t))$/.test(
    mime
  )
}

export const isHeic = (type: string) => /^(image\/|.*\.)hei[cf]/i.test(type)
export const isRaw = (type: string) => /^(image\/(x-adobe-)?dng|.*\.(cr2|cr3|nef|arw|dng|raf|orf|rw2|pef|srw))$/i.test(type)
export const needsDecoding = (type: string) => isHeic(type) || isRaw(type)

export function labelled(file: File) {
  const type = isRaw(file.name) ? 'image/x-adobe-dng' : isHeic(file.name) ? 'image/heic' : ''
  if (!type || supportedMime(file.type)) return file
  return new File([file], file.name, { type, lastModified: file.lastModified })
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

export async function keyNumber(publicKey: string) {
  const data = new Uint8Array([...new TextEncoder().encode('photos-key:'), ...decode(publicKey, 32)])
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', data))
  return Array.from({ length: 6 }, (_, index) =>
    String(digest.subarray(index * 5, index * 5 + 5).reduce((sum, byte) => sum * 256 + byte, 0) % 100000).padStart(5, '0')).join(' ')
}

async function thumbnail(file: File): Promise<Visual> {
  if (file.type.startsWith('image/')) {
    let size: { width: number; height: number } | undefined
    const image = await createImageBitmap(file)
      .catch(async () => {
        const { decodeHeic } = await import('./heic.ts')
        const decoded = await decodeHeic(file)
        size = decoded
        return createImageBitmap(decoded.blob)
      })
      .catch(() => {
        throw new Error('Invalid media')
      })
    const { width, height } = size ?? image
    try {
      return await frame(image, width, height)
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
      timer = setTimeout(() => reject(new Error()), 30000)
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

function validate(data: Preview): Preview {
  const positive = (n: number) => Number.isSafeInteger(n) && n > 0
  if (
    !data ||
    typeof data.name !== 'string' ||
    !data.name ||
    (data.ownerInfo !== undefined && typeof data.ownerInfo !== 'string') ||
    (data.versionKey !== undefined && typeof data.versionKey !== 'string') ||
    (data.description !== undefined && typeof data.description !== 'string') ||
    /[\x00/\\]/.test(data.name) ||
    typeof data.thumb !== 'string' ||
    data.thumb.length > maxPreview ||
    !data.thumb.startsWith('/9j/') ||
    typeof data.mime !== 'string' ||
    !supportedMime(data.mime) ||
    !Number.isSafeInteger(data.date) ||
    (data.motionOffset !== undefined && (!positive(data.motionOffset) || data.motionOffset >= data.size)) ||
    (data.live !== undefined && (typeof data.live !== 'string' || data.live.length !== 96)) ||
    !positive(data.size)
  )
    throw new Error('Invalid media metadata')
  const jpeg = atob(data.thumb)
  if (!jpeg.endsWith('\xff\xd9') || btoa(jpeg) !== data.thumb) throw new Error('Invalid thumbnail')
  if (
    !positive(data.width) ||
    !positive(data.height) ||
    !Number.isFinite(data.duration) ||
    (data.mime.startsWith('video/') ? data.duration <= 0 : data.duration !== 0)
  )
    throw new Error('Invalid media dimensions')
  return data
}

async function takenOn(file: File) {
  if (!file.type.startsWith('image/')) return file.lastModified
  try {
    const { default: exifr } = await import('exifr/dist/lite.esm.mjs')
    const taken = (await exifr.parse(file, { exif: { pick: ['DateTimeOriginal'] } }))?.DateTimeOriginal
    return taken instanceof Date && taken.getTime() > 0 ? taken.getTime() : file.lastModified
  } catch {
    return file.lastModified
  }
}

export async function encryptMedia(
  key: VaultKey,
  file: File,
  visual: (file: File) => Promise<Visual> = thumbnail
) {
  if (!supportedMime(file.type) || !file.size) throw new Error('Unsupported media')
  const [name, { thumb, width, height, duration }, date] = await Promise.all([
    encryptedName(key, file),
    visual(file),
    takenOn(file),
  ])
  const id = name.slice(0, -5)
  const metadata = validate({
    name: file.name,
    mime: file.type,
    date,
    size: file.size,
    thumb,
    width,
    height,
    duration,
  })
  const s = await sodium()
  const fileKey = random(32)
  try {
    const wrapped = seal(s, requireKey(key), fileKey, 'key:' + id)
    const preview = seal(s, fileKey, utf8.encode(JSON.stringify(metadata)), 'preview:' + id)
    const length = keyEnd + preview.length
    if (length > maxPreview) throw new Error('Thumbnail too large')
    const header = new Uint8Array(8)
    header.set(utf8.encode('PHS1'))
    new DataView(header.buffer).setUint32(4, length)
    const { state, header: stream } = s.crypto_secretstream_xchacha20poly1305_init_push(fileKey)
    const parts = await processStream(s, state, file)
    return new File([header, id, wrapped, preview, stream as BlobPart, ...parts], name, {
      type: 'application/octet-stream',
      lastModified: date,
    })
  } finally {
    fileKey.fill(0)
  }
}

async function read(blob: Blob, offset: number, size: number) {
  return new Uint8Array(await blob.slice(offset, offset + size).arrayBuffer())
}

type State = import('libsodium-wrappers-sumo').StateAddress

async function processStream(s: Sodium, state: State, blob: Blob, decryptFrom?: number) {
  const decrypt = decryptFrom !== undefined
  const stride = chunkBytes + (decrypt ? s.crypto_secretstream_xchacha20poly1305_ABYTES : 0)
  const parts: Blob[] = []
  try {
    for (let offset = decryptFrom ?? 0; offset < blob.size; offset += stride) {
      const bytes = await read(blob, offset, stride)
      const tag = offset + stride >= blob.size
        ? s.crypto_secretstream_xchacha20poly1305_TAG_FINAL
        : s.crypto_secretstream_xchacha20poly1305_TAG_MESSAGE
      if (!decrypt) {
        const packet = s.crypto_secretstream_xchacha20poly1305_push(state, bytes, null, tag)
        parts.push(new Blob([packet as BlobPart]))
        bytes.fill(0)
      } else {
        const result = s.crypto_secretstream_xchacha20poly1305_pull(state, bytes, null)
        if (!result || result.tag !== tag) throw new Error('Invalid media stream')
        parts.push(new Blob([result.message as BlobPart]))
        result.message.fill(0)
      }
    }
    return parts
  } finally {
    // libsodium.js 0.8.4 leaves the stream state allocated even after TAG_FINAL.
    const { libsodium } = s as Sodium & {
      libsodium: {
        HEAPU8: Uint8Array
        _crypto_secretstream_xchacha20poly1305_statebytes(): number
        _free(address: State): void
      }
    }
    const address = Number(state)
    libsodium.HEAPU8.fill(0, address, address + libsodium._crypto_secretstream_xchacha20poly1305_statebytes())
    libsodium._free(state)
  }
}

export type FileWrap = { packet: string; context: string }

async function unpack(key: VaultKey, filename: string, packet: ArrayBuffer, original?: Blob, wrap?: FileWrap) {
  if (packet.byteLength < keyEnd + packetOverhead || packet.byteLength > maxPreview)
    throw new Error('Invalid preview')
  const bytes = new Uint8Array(packet)
  const id = strictText.decode(bytes.subarray(0, 64))
  if (!/^[a-f0-9]{64}$/.test(id) || (!wrap && /^[a-f0-9]{64}\.penc$/.test(filename) && id + '.penc' !== filename))
    throw new Error('Unexpected media identity')
  const s = await sodium()
  const fileKey = wrap
    ? open(s, requireKey(key), decode(wrap.packet, 72), wrap.context)
    : open(s, requireKey(key), bytes.subarray(64, keyEnd), 'key:' + id)
  try {
    const raw = open(s, fileKey, bytes.subarray(keyEnd), 'preview:' + id)
    const metadata = validate(JSON.parse(strictText.decode(raw)))
    if (!original) return { metadata }
    const header = 8 + packet.byteLength
    const start = header + s.crypto_secretstream_xchacha20poly1305_HEADERBYTES
    const overhead = s.crypto_secretstream_xchacha20poly1305_ABYTES
    if (original.size !== start + metadata.size + overhead * Math.ceil(metadata.size / chunkBytes))
      throw new Error('Invalid media length')
    const streamKey = metadata.versionKey
      ? open(s, fileKey, decode(metadata.versionKey, 72), 'version:' + id)
      : fileKey
    try {
      const state = s.crypto_secretstream_xchacha20poly1305_init_pull(
        await read(original, header, start - header), streamKey
      )
      const parts = await processStream(s, state, original, start)
      return { metadata, blob: new Blob(parts, { type: metadata.mime }) }
    } finally {
      streamKey.fill(0)
    }
  } finally {
    fileKey.fill(0)
  }
}

export async function streamKey(key: VaultKey, id: string, wrap: FileWrap, versionKey?: string) {
  const s = await sodium()
  const fileKey = open(s, requireKey(key), decode(wrap.packet, 72), wrap.context)
  if (!versionKey) return fileKey
  try {
    return open(s, fileKey, decode(versionKey, 72), 'version:' + id)
  } finally {
    fileKey.fill(0)
  }
}

export async function decryptPreview(key: VaultKey, filename: string, packet: ArrayBuffer, wrap?: FileWrap): Promise<Preview> {
  return (await unpack(key, filename, packet, undefined, wrap)).metadata
}

export async function decryptBlob(key: VaultKey, filename: string, wholeFile: Blob, wrap?: FileWrap): Promise<Blob> {
  const header = new DataView(await wholeFile.slice(0, 8).arrayBuffer())
  const length = header.getUint32(4)
  if ((header.getUint32(0) !== 0x50485331 && !(wrap && header.getUint32(0) === 0x50485332)) || length > maxPreview) throw new Error('Invalid media header')
  const packet = await wholeFile.slice(8, 8 + length).arrayBuffer()
  return (await unpack(key, filename, packet, wholeFile, wrap)).blob!
}


export async function decryptLive(key: VaultKey, node: string, clip: Blob, packet: string, wrap: FileWrap) {
  const parent = open(await sodium(), requireKey(key), decode(wrap.packet, 72), wrap.context)
  try {
    return await decryptBlob(parent, '', clip, { packet, context: 'live:' + node })
  } finally {
    parent.fill(0)
  }
}
