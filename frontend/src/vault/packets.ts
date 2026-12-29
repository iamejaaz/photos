import { clear, createStore, get, getMany, set } from 'idb-keyval'
import { getSessionUser } from '@/boot/session'
import { siteOrigin } from '../native/site'
import type { FileWrap } from './crypto'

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
  const saved = await getMany<Saved>(rows.map((row) => id(row.name, album)), open()).catch(() => [])
  return new Map(rows.map(({ name, stamp }, at) => [name, saved[at]?.stamp === stamp ? saved[at] : undefined]))
}

export function savePacket(name: string, saved: Saved, album?: string) {
  try {
    set(id(name, album), saved, open()).catch((error) => {
      if (error?.name === 'QuotaExceededError') void forgetPackets()
    })
  } catch {
    return
  }
}

export async function forgetPackets() {
  try {
    await clear(open())
  } catch {
    return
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
