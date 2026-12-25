import dayjs from 'dayjs'
import relativeTime from 'dayjs/plugin/relativeTime'
import { base64, decode, requireKey, sodium, type VaultKey } from './crypto'
import { privateCall } from './transport'
import { siteOrigin } from '../native/site'
import { nativePlatform } from '../native/platform'

export type Device = { device: string; name: string; ago: number; first?: string | null; linked?: boolean; app?: boolean; backup_unlinked?: boolean }
export type Compared = { name: string; number: number; old: boolean }
export type Request = Compared & { answer(allow: boolean): Promise<void> }
type Sodium = Awaited<ReturnType<typeof sodium>>
type Record = { id: string; name: string; version?: number; commit: string; key: string | null; opening: string | null; answer: string | null }

dayjs.extend(relativeTime)

const call = <T>(method: string, data: object) => privateCall<T>('photos.api.device_approval.' + method, data)
const random = (size: number) => crypto.getRandomValues(new Uint8Array(size))
const hex = (bytes: Uint8Array) => Array.from(bytes, (x) => x.toString(16).padStart(2, '0')).join('')
const GATHER = 5000
const NUMBER_VERSION = 1
const ROUNDS = 5
const RENEW_EVERY = 300000
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

function join(...parts: Uint8Array[]) {
  const data = new Uint8Array(parts.reduce((size, part) => size + part.length, 0))
  let at = 0
  for (const part of parts) {
    data.set(part, at)
    at += part.length
  }
  return data
}

const hash = (s: Sodium, label: string, scope: string, ...parts: Uint8Array[]) =>
  s.crypto_generichash(32, join(new TextEncoder().encode(`PHS1:approve:${label}:${scope}:`), ...parts))

function number(s: Sodium, scope: string, opening: Uint8Array, peer: Uint8Array) {
  const digest = hash(s, 'number', scope, opening, peer)
  return 100000 + (new DataView(digest.buffer, digest.byteOffset).getUint32(0) % 900000)
}

export function deviceId() {
  const slot = 'photos.device:' + siteOrigin()
  let id = localStorage.getItem(slot)
  if (!id) localStorage.setItem(slot, (id = hex(random(16))))
  return id
}

const nameSlot = () => 'photos.deviceName:' + siteOrigin()

export const registerDevice = (user: string) => call('pending', { user, device: deviceId(), name: deviceName() })

export const removeDevice = (user: string, device: string) => call('remove_device', { user, device })

export async function renameDevice(user: string, name: string) {
  if (name.trim()) localStorage.setItem(nameSlot(), name.trim().slice(0, 60))
  else localStorage.removeItem(nameSlot())
  await registerDevice(user)
}

export function deviceName() {
  const custom = localStorage.getItem(nameSlot())
  if (custom) return custom
  const agent = navigator.userAgent
  const platform = nativePlatform()
  if (platform !== 'web') return platform === 'android' ? 'Android phone' : /iPad/.test(agent) ? 'iPad' : 'iPhone'
  const browser =
    'brave' in navigator ? 'Brave'
    : /Edg\//.test(agent) ? 'Edge'
    : /Firefox\//.test(agent) ? 'Firefox'
    : /Chrome\//.test(agent) ? 'Chrome'
    : /Safari\//.test(agent) ? 'Safari'
    : 'Browser'
  const system =
    /Android/.test(agent) ? 'Android'
    : /iPhone|iPad/.test(agent) ? 'iPhone'
    : /Mac/.test(agent) ? 'Mac'
    : /Windows/.test(agent) ? 'Windows'
    : /Linux/.test(agent) ? 'Linux'
    : ''
  return system ? `${browser} on ${system}` : browser
}

export const lastActive = (seconds: number) =>
  seconds < 600 ? __('active now') : dayjs().subtract(seconds, 'second').fromNow()

export const listDevices = (user: string) => call<Device[]>('devices', { user })

type Update = (state: { devices?: Device[]; numbers?: Compared[] }) => void
type Approval = { key: VaultKey; from: Compared } | 'denied' | 'expired'

export async function requestApproval(user: string, scope: string, update: Update, alive: () => boolean): Promise<Approval> {
  for (let left = ROUNDS; ; left--) {
    const result = await askOnce(user, scope, update, alive, left > 1)
    if (result !== 'again') return result
  }
}

async function askOnce(user: string, scope: string, update: Update, alive: () => boolean, renewable: boolean): Promise<Approval | 'again'> {
  const s = await sodium()
  const pair = s.crypto_box_keypair()
  const opening = join(pair.publicKey, random(32))
  const request = hex(random(16))
  try {
    const devices = await call<Device[]>('ask', {
      user, request, commit: base64(hash(s, 'commit', scope, opening)), name: deviceName(), multi: 1, version: NUMBER_VERSION,
    })
    update({ devices: devices.filter((row) => row.device !== deviceId()).sort((a, b) => a.ago - b.ago) })
    let peers: { key: Uint8Array; shown: Compared }[] | undefined
    let first = 0
    const end = Date.now() + 280000
    while (alive() && Date.now() < end) {
      await sleep(peers ? 1500 : 2500)
      const state = await call<{ answer: string | null; again?: string | null; keys: { name: string; key: string; version?: number }[] }>('poll', { user, request }).catch(() => null)
      if (!state || !alive()) continue
      if (!peers && state.keys.length) {
        first ||= Date.now()
        if (Date.now() - first < GATHER) continue
        peers = state.keys.map((row) => {
          const key = decode(row.key, 32)
          return { key, shown: { name: row.name, number: number(s, scope, opening, key), old: row.version === 0 } }
        })
        await call('send', { user, request, part: 'opening', packet: base64(opening) })
        update({ numbers: peers.map((peer) => peer.shown) })
      }
      if (peers && state.answer) {
        if (state.answer === 'denied') return 'denied'
        const packet = decode(state.answer, 72)
        for (const peer of peers) {
          try {
            return { key: s.crypto_box_open_easy(packet.subarray(24), packet.subarray(0, 24), peer.key, pair.privateKey), from: peer.shown }
          } catch {
            continue
          }
        }
        return 'expired'
      }
      if (peers && state.again && renewable) return 'again'
    }
    return 'expired'
  } finally {
    pair.privateKey.fill(0)
    void call('send', { user, request, part: 'answer', packet: 'denied' }).catch(() => {})
  }
}

export function watchApprovals(
  user: string,
  scope: () => Promise<string>,
  key: () => VaultKey,
  show: (request: Request | null) => void,
) {
  let stopped = false
  let renewed = -RENEW_EVERY
  let wake = () => {}
  const resume = () => wake()
  let mine: { id: string; open: Uint8Array; secret: Uint8Array; shown: boolean } | undefined
  const drop = () => {
    mine?.secret.fill(0)
    mine = undefined
    show(null)
  }

  async function check() {
    const record = await call<Record | false>('pending', { user, device: deviceId(), name: deviceName() })
    if (stopped) return
    if (!record || record.answer) {
      if (mine) drop()
      return
    }
    const s = await sodium()
    if (record.id !== mine?.id) {
      if (mine) drop()
      if (record.opening && performance.now() - renewed >= RENEW_EVERY) {
        if (await call<boolean>('ask_again', { user, request: record.id })) renewed = performance.now()
        return
      }
      if (record.key || record.opening) return
      const pair = s.crypto_box_keypair()
      const won = await call<boolean>('send', {
        user, request: record.id, part: 'key', packet: base64(pair.publicKey), device: deviceId(), version: NUMBER_VERSION,
      })
      if (won && !stopped) mine = { id: record.id, open: pair.publicKey, secret: pair.privateKey, shown: false }
      else pair.privateKey.fill(0)
      return
    }
    if (mine.shown || !record.opening) return
    const current = mine
    const opening = decode(record.opening, 64)
    const bound = await scope()
    if (base64(hash(s, 'commit', bound, opening)) !== record.commit) return
    current.shown = true
    show({
      name: record.name,
      number: number(s, bound, opening, current.open),
      old: record.version === 0,
      async answer(allow) {
        let packet = 'denied'
        if (allow) {
          const nonce = random(24)
          packet = base64(join(nonce, s.crypto_box_easy(requireKey(key()), nonce, opening.subarray(0, 32), current.secret)))
        }
        const sent = await call<boolean>('send', { user, request: current.id, part: 'answer', packet })
        if (mine === current) drop()
        if (!sent && allow) throw new Error('over')
      },
    })
  }

  document.addEventListener('visibilitychange', resume)
  void (async () => {
    while (!stopped) {
      if (document.visibilityState === 'visible') await check().catch(() => {})
      const soon = mine || performance.now() - renewed < 15000
      await Promise.race([sleep(soon ? 1500 : 4000), new Promise<void>((resolve) => (wake = resolve))])
    }
    drop()
  })()
  return () => {
    stopped = true
    document.removeEventListener('visibilitychange', resume)
  }
}
