import { libraryWrap } from '../vault/albums'
import { base64, chunkBytes, decryptPreview, streamKey, type VaultKey } from '../vault/crypto'
import { readPreviews } from '../vault/media'
import { currentKey } from '../vault/session'
import { privateCall } from '../vault/transport'
import { type PhoneCopy, photosBackup } from './backup'

type Stored = [name: string, title: string, size: number, taken: number]
type Opened = { name: string; size: number; key: () => Promise<Uint8Array> }

const BATCH = 24
const NEAR = 48 * 3600_000
const MAX_PREVIEW = 524288
const sealedSize = (size: number) => 8 + 24 + size + 17 * Math.ceil(size / chunkBytes)

async function openAll(master: VaultKey, rows: Stored[], signal: AbortSignal) {
  const opened: Opened[] = []
  for (let at = 0; at < rows.length; at += BATCH) {
    signal.throwIfAborted()
    const batch = rows.slice(at, at + BATCH)
    const sealed = await readPreviews(batch.map(([name]) => name), signal)
    for (const [name, title, stored] of batch) {
      const found = sealed.get(name)
      if (!found) continue
      try {
        const wrap = await libraryWrap(master, name, found.header)
        if (!wrap) continue
        const { size, versionKey } = await decryptPreview(master, title, found.packet, wrap)
        if (stored !== sealedSize(size) + found.packet.byteLength) continue
        const id = new TextDecoder().decode(new Uint8Array(found.packet, 0, 64))
        opened.push({ name, size, key: () => streamKey(master, id, wrap, versionKey) })
      } catch {
        signal.throwIfAborted()
      }
    }
  }
  return opened
}

export async function findFreeable(signal: AbortSignal, progress: (done: number, total: number) => void) {
  const { plugin } = await photosBackup()
  const listener = await plugin.addListener('freeProgress', ({ done, total }) => progress(done, total))
  let items: PhoneCopy[]
  try {
    items = (await plugin.findCopies()).items
  } finally {
    await listener.remove()
  }
  signal.throwIfAborted()
  const free = items.filter((item) => item.stored)
  const left = items.filter((item) => !item.stored)
  if (!left.length) return { free, kept: 0 }
  const master = currentKey()
  const rows = await privateCall<Stored[]>('photos.api.vault.converted')
  const near = (item: PhoneCopy, [, , size, taken]: Stored) => {
    const packet = size - sealedSize(item.size)
    return packet > 0 && packet <= MAX_PREVIEW && Math.abs(taken - item.taken) <= NEAR
  }
  const opened = await openAll(master, rows.filter((row) => left.some((item) => near(item, row))), signal)
  for (const [at, item] of left.entries()) {
    progress(at, left.length)
    for (const photo of opened.filter(({ size }) => size === item.size)) {
      signal.throwIfAborted()
      const secret = await photo.key()
      try {
        const { header, macs } = await privateCall<{ header: string; macs: string }>('photos.api.vault.chunks', { node: photo.name })
        if ((await plugin.matchCopy({ id: item.id, key: base64(secret), header, macs })).match) {
          free.push({ ...item, node: photo.name })
          break
        }
      } catch {
        signal.throwIfAborted()
      } finally {
        secret.fill(0)
      }
    }
  }
  return { free, kept: items.length - free.length }
}

const MOST = 1000

export async function removeCopies(items: PhoneCopy[], removed: (items: PhoneCopy[]) => void) {
  const { plugin } = await photosBackup()
  for (let at = 0; at < items.length; at += MOST) {
    let batch = items.slice(at, at + MOST)
    if (batch.some(({ node }) => node)) {
      const rows = await privateCall<Stored[]>('photos.api.vault.converted')
      const stored = new Set(rows.map(([name]) => name))
      batch = batch.filter(({ node }) => !node || stored.has(node))
      if (!batch.length) continue
    }
    if (!(await plugin.removeCopies({ ids: batch.map(({ id }) => id) })).removed) return false
    removed(batch)
  }
  return true
}
