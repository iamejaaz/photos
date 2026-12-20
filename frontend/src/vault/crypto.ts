export type VaultKey = CryptoKey
export type Preview = { name: string; mime: string; date: number; thumb: string; size: number }

const utf8 = new TextEncoder()
const random = (size: number) => crypto.getRandomValues(new Uint8Array(size))
const maxPreview = 524288
const hex = (data: ArrayBuffer) => Array.from(new Uint8Array(data), (b) => b.toString(16).padStart(2, '0')).join('')

export function base64(data: ArrayBuffer) {
  const bytes = new Uint8Array(data)
  if ('toBase64' in bytes && typeof bytes.toBase64 === 'function') return bytes.toBase64()
  let result = ''
  for (let i = 0; i < bytes.length; i += 24576) result += btoa(String.fromCharCode(...bytes.subarray(i, i + 24576)))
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
  const raw = await crypto.subtle.importKey('raw', utf8.encode(passphrase.normalize('NFC')), 'PBKDF2', false, [
    'deriveKey',
  ])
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
  const body = await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: utf8.encode(context) }, key, data)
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

async function identify(key: VaultKey, file: File, bytes?: ArrayBuffer) {
  const cached = names.get(file)
  if (cached?.key === key) return cached.name
  const digest = await crypto.subtle.digest('SHA-1', bytes ?? (await file.arrayBuffer()))
  const mac = await crypto.subtle.importKey(
    'raw',
    await crypto.subtle.exportKey('raw', key),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  )
  const name = hex(await crypto.subtle.sign('HMAC', mac, utf8.encode('PHE1:dedup:' + hex(digest)))) + '.penc'
  names.set(file, { key, name })
  return name
}

export const encryptedName = (key: VaultKey, file: File) => identify(key, file)

async function thumbnail(file: File) {
  const image = await createImageBitmap(file)
  const canvas = document.createElement('canvas')
  try {
    const scale = Math.min(1, 480 / Math.max(image.width, image.height))
    canvas.width = Math.max(1, Math.round(image.width * scale))
    canvas.height = Math.max(1, Math.round(image.height * scale))
    const ctx = canvas.getContext('2d')
    if (!ctx) throw new Error('Cannot create thumbnail')
    ctx.drawImage(image, 0, 0, canvas.width, canvas.height)
  } finally {
    image.close()
  }
  const jpeg = await new Promise<Blob>((resolve, reject) =>
    canvas.toBlob((blob) => (blob ? resolve(blob) : reject(new Error('Cannot encode thumbnail'))), 'image/jpeg', 0.8)
  )
  return base64(await jpeg.arrayBuffer())
}

export async function encryptPhoto(key: VaultKey, file: File) {
  if (!file.type.startsWith('image/') || file.type === 'image/svg+xml') throw new Error('Unsupported photo format')
  const original = file.arrayBuffer().then(async (bytes) => {
    const name = await identify(key, file, bytes)
    return { name, packet: await seal(key, bytes, 'PHE1:original:' + name) }
  })
  const [{ name, packet }, thumb] = await Promise.all([original, thumbnail(file)])
  const metadata: Preview = { name: file.name, mime: file.type, date: file.lastModified, thumb, size: file.size }
  const preview = await seal(key, utf8.encode(JSON.stringify(metadata)), 'PHE1:preview:' + name)
  const length = 12 + preview.body.byteLength
  if (length > maxPreview) throw new Error('Thumbnail too large')
  const header = new Uint8Array(8)
  header.set(utf8.encode('PHE1'))
  new DataView(header.buffer).setUint32(4, length)
  return new File([header, preview.iv, preview.body, packet.iv, packet.body], name, {
    type: 'application/octet-stream',
  })
}

export async function decryptPreview(key: VaultKey, filename: string, packet: ArrayBuffer): Promise<Preview> {
  if (packet.byteLength > maxPreview) throw new Error('Invalid preview')
  const raw = await open(key, new Uint8Array(packet), 'PHE1:preview:' + filename)
  const data = JSON.parse(new TextDecoder().decode(raw))
  if (
    typeof data.name !== 'string' ||
    typeof data.thumb !== 'string' ||
    typeof data.mime !== 'string' ||
    !data.mime.startsWith('image/') ||
    data.mime === 'image/svg+xml' ||
    !Number.isFinite(data.date) ||
    !Number.isSafeInteger(data.size)
  )
    throw new Error('Invalid photo metadata')
  return data
}

export async function decryptOriginal(key: VaultKey, filename: string, wholeFile: ArrayBuffer) {
  const header = new DataView(wholeFile)
  const length = header.getUint32(4)
  if (header.getUint32(0) !== 0x50484531 || length < 28 || length > maxPreview) throw new Error('Invalid photo')
  return open(key, new Uint8Array(wholeFile, 8 + length), 'PHE1:original:' + filename)
}
