import { watch } from 'vue'
import type { Photo } from '../resources/photos'
import { currentKey, unlocked } from './session'
import { base64, decryptBlob, decryptPreview, type Preview } from './crypto'
import { privateFetch } from './transport'

type Entry = { title: string; meta?: Preview; digest?: string; packetSize?: number; url?: string }
const entries = new Map<string, Entry>()
const originals = new Set<Entry>()
const pending = new Map<Entry, Promise<string>>()
let controller = new AbortController()

function release(entry: Entry) {
  if (entry.url) URL.revokeObjectURL(entry.url)
  entry.url = undefined
  originals.delete(entry)
}

watch(
  unlocked,
  () => {
    controller.abort()
    controller = new AbortController()
    originals.forEach(release)
    entries.clear()
    pending.clear()
  },
  { flush: 'sync' }
)

export function localSource(name: string, thumb = false) {
  const entry = entries.get(name)
  if (!entry) return undefined
  if (thumb && entry.meta) return 'data:image/jpeg;base64,' + entry.meta.thumb
  return entry.url || 'data:,'
}

async function read(kind: 'preview' | 'original', name: string, signal: AbortSignal) {
  const response = await privateFetch(
    '/api/method/photos.api.vault.' + kind + '?node=' + encodeURIComponent(name),
    { signal }
  )
  if (!response.ok || response.headers.get('content-type')?.split(';')[0] !== 'application/octet-stream')
    throw new Error(__('Could not load encrypted media.'))
  return response
}

const fingerprint = async (packet: ArrayBuffer) => base64(await crypto.subtle.digest('SHA-256', packet))

export async function hydrate(rows: Photo[]) {
  const files = rows.filter((row) => row.encrypted)
  if (!files.length) return rows
  const key = currentKey()
  const signal = controller.signal
  const worker = async () => {
    while (files.length) {
      const row = files.shift()!
      let entry = entries.get(row.name)
      if (entry?.title !== row.file_name) {
        if (entry) release(entry)
        entry = { title: row.file_name }
        entries.set(row.name, entry)
      }
      try {
        if (!entry.meta) {
          const packet = await (await read('preview', row.name, signal)).arrayBuffer()
          const meta = await decryptPreview(key, entry.title, packet)
          if (key !== currentKey()) throw new Error()
          entry.digest = await fingerprint(packet)
          entry.packetSize = packet.byteLength
          entry.meta = meta
        }
        const m = entry.meta
        Object.assign(row, {
          file_name: m.name,
          mime_type: m.mime,
          file_size: m.size,
          width: m.width,
          height: m.height,
          duration: m.duration,
          taken: new Date(m.date).toISOString(),
          metadata: 'encrypted',
        })
      } catch {
        if (signal.aborted) throw new Error(__('Photos locked'))
        Object.assign(row, {
          file_name: __('Cannot verify photo. Refresh to retry.'),
          metadata: 'unavailable',
        })
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(6, files.length) }, worker))
  if (signal.aborted || currentKey() !== key) throw new Error(__('Photos locked'))
  return rows
}

export async function prepareOriginal(name: string): Promise<string> {
  const key = currentKey()
  const entry = entries.get(name)
  if (!entry?.meta || !entry.packetSize) throw new Error(__('Preview unavailable'))
  if (entry.url) {
    originals.delete(entry)
    originals.add(entry)
    return entry.url
  }
  const existing = pending.get(entry)
  if (existing) return existing
  const size = entry.packetSize
  const job = (async () => {
    const file = await (await read('original', name, controller.signal)).blob()
    const header = await file.slice(8, 8 + size).arrayBuffer()
    if ((await fingerprint(header)) !== entry.digest) throw new Error(__('Preview changed'))
    const plain = await decryptBlob(key, entry.title, file)
    if (currentKey() !== key || entries.get(name) !== entry) throw new Error(__('Photos locked'))
    while (originals.size >= 3) release(originals.values().next().value!)
    originals.add(entry)
    return (entry.url = URL.createObjectURL(plain))
  })().finally(() => pending.delete(entry))
  pending.set(entry, job)
  return job
}

export async function saveOriginal(photo: Photo) {
  const url = await prepareOriginal(photo.name)
  const { name, mime } = entries.get(photo.name)!.meta!
  if (import.meta.env.VITE_NATIVE) {
    const { photosBackup } = await import('../native/backup')
    const { plugin } = await photosBackup()
    const data = base64(await (await fetch(url)).arrayBuffer())
    currentKey()
    await plugin.saveVaultPhoto({ name, mime, data })
  } else {
    const link = document.createElement('a')
    link.href = url
    link.download = name
    link.click()
  }
}
