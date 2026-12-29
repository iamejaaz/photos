import { clear, createStore, delMany, get, getMany, keys, promisifyRequest, set, update } from 'idb-keyval'
import { getSessionUser } from '@/boot/session'
import { siteOrigin } from '../native/site'
import type { FileWrap } from './crypto'
import { ownsDeviceKey } from './trust'

export type Saved = { stamp: string; packet: ArrayBuffer; keys: string | null; wrap?: FileWrap; owner?: Uint8Array }

let store: ReturnType<typeof createStore> | undefined
const open = () => (store ??= createStore('photos-previews', 'packets'))
let files: ReturnType<typeof createStore> | undefined
const originals = () => (files ??= createStore('photos-originals', 'files'))
const id = (name: string, album?: string) => [siteOrigin(), getSessionUser(), album ?? '', name].join('|')

export async function savedPacket(name: string, stamp: string, album?: string) {
  try {
    const saved = await get<Saved>(id(name, album), open())
    return saved?.stamp === stamp ? saved : undefined
  } catch {
    return undefined
  }
}

export async function savedPackets(rows: { name: string; stamp: string }[], album?: string) {
  const saved = await getMany<Saved>(rows.map((row) => id(row.name, album)), open()).catch(() => [])
  return new Map(rows.map(({ name, stamp }, at) => [name, saved[at]?.stamp === stamp ? saved[at] : undefined]))
}

export function savePacket(name: string, saved: Saved, album?: string) {
  try {
    set(id(name, album), saved, open()).catch((error) => {
      if (error?.name === 'QuotaExceededError') void makeRoom()
    })
  } catch {
    return
  }
}

let making: Promise<void> | undefined
const makeRoom = () =>
  (making ??= (async () => {
    await clear(originals())
    const previews = (await keys<string>(open())).filter((key) => !key.split('|').pop()?.startsWith('~'))
    await delMany(previews.filter((_, at) => at % 2), open())
  })()
    .catch(() => {})
    .finally(() => (making = undefined)))

export async function forgetPackets() {
  await Promise.allSettled([open, originals].map(async (saved) => clear(saved())))
}

const SIZES = '~sizes'
const KEEP_BYTES = 200 * 1024 * 1024
const FILE_BYTES = 20 * 1024 * 1024
type Sizes = Map<string, number>

export async function keptOriginal(name: string, stamp: string) {
  try {
    const key = id(name)
    const kept = await get<{ stamp: string; file: ArrayBuffer }>(key, originals())
    if (kept?.stamp !== stamp) return
    void update<Sizes>(SIZES, (sizes = new Map()) => {
      if (sizes.delete(key)) sizes.set(key, kept.file.byteLength)
      return sizes
    }, originals()).catch(() => {})
    return new Blob([kept.file])
  } catch {
    return undefined
  }
}

export async function keepOriginal(name: string, stamp: string, file: Blob) {
  if (file.size > FILE_BYTES) return
  try {
    const key = id(name)
    const data = await file.arrayBuffer()
    if (!ownsDeviceKey(siteOrigin())) return
    await originals()('readwrite', (saved) => {
      const request: IDBRequest<Sizes | undefined> = saved.get(SIZES)
      request.onsuccess = () => {
        const sizes = request.result ?? new Map()
        sizes.delete(key)
        sizes.set(key, file.size)
        let total = [...sizes.values()].reduce((sum, size) => sum + size, 0)
        for (const [oldest, size] of sizes) {
          if (total <= KEEP_BYTES) break
          saved.delete(oldest)
          sizes.delete(oldest)
          total -= size
        }
        saved.put({ stamp, file: data }, key)
        saved.put(sizes, SIZES)
      }
      return promisifyRequest(saved.transaction)
    })
  } catch (error) {
    if ((error as Error)?.name === 'QuotaExceededError') await clear(originals()).catch(() => {})
  }
}

export async function savedValue(key: string) {
  try {
    return await get<Uint8Array>(id('~' + key), open())
  } catch {
    return undefined
  }
}

export function saveValue(key: string, value: Uint8Array) {
  try {
    set(id('~' + key), value, open()).catch(() => {})
  } catch {
    return
  }
}
