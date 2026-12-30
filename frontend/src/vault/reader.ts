import type sodium from 'libsodium-wrappers-sumo'

type Sodium = typeof sodium & {
  libsodium: { HEAPU8: Uint8Array; _crypto_secretstream_xchacha20poly1305_statebytes(): number; _free(address: number): void }
}
export type Source = { key: Uint8Array; header: Uint8Array; macs: Uint8Array; start: number; size: number; chunk: number; kept?: { key: string; stamp: string; fresh: boolean } }
export type Load = (from: number, to: number, total: number, signal: AbortSignal) => Promise<Uint8Array>
type Slot = { control: AbortController; waiting: number; bytes?: Uint8Array; job: Promise<Uint8Array> }

const KEEP = 8
const AHEAD = 2
const MAC = 16
const PREFIX = 8
const KEY = 32

const cancelled = (signal: AbortSignal) =>
  new Promise<never>((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }))

export function openReader(module: typeof sodium, { key, header, macs, start, size, chunk }: Source, load: Load) {
  const s = module as Sodium
  const stride = chunk + s.crypto_secretstream_xchacha20poly1305_ABYTES
  const last = Math.ceil(size / chunk) - 1
  const total = start + size + (last + 1) * (stride - chunk)
  if (!(size > 0) || header.length !== s.crypto_secretstream_xchacha20poly1305_HEADERBYTES || macs.length !== (last + 1) * PREFIX)
    throw new Error('Invalid media stream')
  const state = s.crypto_secretstream_xchacha20poly1305_init_pull(header, key)
  const address = Number(state)
  const initial = s.libsodium.HEAPU8.slice(address, address + s.libsodium._crypto_secretstream_xchacha20poly1305_statebytes())
  const chain = new Uint8Array(macs.length)
  chain.set(header.subarray(MAC))
  for (let at = PREFIX; at < chain.length; at++) chain[at] = chain[at - PREFIX] ^ macs[at - PREFIX]
  const slots = new Map<number, Slot>()
  let wanted = new Set([0, last])
  let closed = false

  function decrypt(index: number, bytes: Uint8Array) {
    if (closed) throw new Error('Closed')
    const mac = bytes.subarray(-MAC)
    if (macs.subarray(index * PREFIX, (index + 1) * PREFIX).some((byte, at) => byte !== mac[at]))
      throw new Error('Invalid media stream')
    const memory = s.libsodium.HEAPU8
    memory.set(initial, address)
    new DataView(memory.buffer).setUint32(address + KEY, index + 1, true)
    memory.set(chain.subarray(index * PREFIX, (index + 1) * PREFIX), address + KEY + 4)
    const result = s.crypto_secretstream_xchacha20poly1305_pull(state, bytes, null)
    const tag = index === last ? s.crypto_secretstream_xchacha20poly1305_TAG_FINAL : s.crypto_secretstream_xchacha20poly1305_TAG_MESSAGE
    if (!result || result.tag !== tag) throw new Error('Invalid media stream')
    return result.message
  }

  function slotFor(index: number) {
    const found = slots.get(index)
    if (found) {
      slots.delete(index)
      slots.set(index, found)
      return found
    }
    const from = start + index * stride
    const to = Math.min(from + stride, total)
    const control = new AbortController()
    const slot: Slot = {
      control,
      waiting: 0,
      job: load(from, to, total, control.signal).then((bytes) => {
        if (bytes.length !== to - from) throw new Error('Invalid media length')
        return (slot.bytes = decrypt(index, bytes))
      }),
    }
    slot.job.catch(() => slots.get(index) === slot && slots.delete(index))
    slots.set(index, slot)
    return slot
  }

  function drop(index: number, slot: Slot) {
    slots.delete(index)
    slot.control.abort()
    slot.bytes?.fill(0)
  }

  function prune() {
    for (const [index, slot] of slots)
      if (!slot.waiting && (slot.bytes ? slots.size > KEEP : !wanted.has(index))) drop(index, slot)
  }

  async function read(from: number, to: number, { signal, ahead = false }: { signal?: AbortSignal; ahead?: boolean } = {}) {
    if (closed || !(from >= 0 && from < to && to <= size)) throw new Error('Invalid range')
    const out = new Uint8Array(to - from)
    for (let at = from; at < to; ) {
      signal?.throwIfAborted()
      const index = Math.floor(at / chunk)
      const slot = slotFor(index)
      slot.waiting++
      if (ahead && index < last) {
        const next = index ? Array.from({ length: AHEAD }, (_, step) => index + 1 + step).filter((step) => step <= last) : []
        wanted = new Set([index, ...next, last])
        next.forEach(slotFor)
      }
      try {
        prune()
        const bytes = await (signal ? Promise.race([slot.job, cancelled(signal)]) : slot.job)
        const offset = index * chunk
        out.set(bytes.subarray(at - offset, to - offset), at - from)
        at = offset + bytes.length
      } finally {
        slot.waiting--
        prune()
      }
    }
    return out
  }

  return {
    read,
    warm() {
      wanted.forEach(slotFor)
    },
    close() {
      if (closed) return
      closed = true
      for (const [index, slot] of slots) drop(index, slot)
      initial.fill(0)
      s.libsodium.HEAPU8.fill(0, address, address + initial.length)
      s.libsodium._free(address)
    },
  }
}
