import { clear, createStore, delMany, get, getMany, keys, set } from 'idb-keyval'
import { getSessionUser } from '@/boot/session'
import { siteOrigin } from '../native/site'
import type { FileWrap } from './crypto'
import { clearFiles, keepFile, keptFile } from './originals'
import { ownsDeviceKey } from './trust'

export type Saved = { stamp: string; packet: ArrayBuffer; keys: string | null; wrap?: FileWrap; owner?: Uint8Array }

let store: ReturnType<typeof createStore> | undefined
const open = () => (store ??= createStore('photos-previews', 'packets'))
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
  const names = rows.map((row) => id(row.name, album))
  const saved = await getMany<Saved | undefined>(names, open()).catch(() =>
    Promise.all(names.map((name) => get<Saved>(name, open()).catch(() => undefined))),
  )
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
    await clearFiles()
    const previews = (await keys<string>(open())).filter((key) => !key.split('|').pop()?.startsWith('~'))
    await delMany(previews.filter((_, at) => at % 2), open())
  })()
    .catch(() => {})
    .finally(() => (making = undefined)))

export async function forgetPackets() {
  await Promise.allSettled([clear(open()), clearFiles()])
}

const FILE_BYTES = 20 * 1024 * 1024

export const fileKey = (name: string) => (ownsDeviceKey(siteOrigin()) ? id(name) : undefined)

export async function keptOriginal(name: string, stamp: string) {
  const file = await keptFile(id(name), stamp)
  return file && new Blob([file])
}

export async function keepOriginal(name: string, stamp: string, file: Blob) {
  if (file.size > FILE_BYTES) return
  const key = id(name)
  const data = await file.arrayBuffer()
  if (ownsDeviceKey(siteOrigin())) await keepFile(key, stamp, data)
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
