import { clear, createStore, get, set } from 'idb-keyval'
import { getSessionUser } from '@/boot/session'
import { siteOrigin } from '../native/site'

type Saved = { stamp: string; packet: ArrayBuffer; keys: string | null }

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

export function savePacket(name: string, stamp: string, packet: ArrayBuffer, keys: string | null, album?: string) {
  try {
    set(id(name, album), { stamp, packet, keys }, open()).catch(forgetPackets)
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
