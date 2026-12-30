import { reactive, watch } from 'vue'
import { call } from 'frappe-ui'
import type { Photo } from '../resources/photos'
import { open, requireKey, seal, sodium } from './crypto'
import { hydrate, localSource } from './media'
import { savedValue, saveValue } from './packets'
import type { Face } from './people'
import { currentKey, unlocked } from './session'
import { privateCall } from './transport'

const API = 'photos.api.people_albums.'
const SAME = 0.45
const SAME_UNCLEAR = 0.55
const SAME_PEOPLE = 0.75
const CHUNK = 24

export type Box = [string, number, number, number, number]
export type Known = {
  id: string; name: string | null; hidden: number; cover?: string
  center: string; count: number; faces: Box[]; also: string[]; not: string[]
}
export type People = { seen: string[]; people: Known[]; apart: string[] }
export type Hint = { p: string; n?: string | null; h?: number; b: number[] }

export const faceScan = reactive({ running: false, done: 0, total: 0 })

let current: { master: Uint8Array; digest: string; data?: People } | undefined

watch(unlocked, () => (current = undefined), { flush: 'sync' })

const pair = (a: string, b: string) => [a, b].sort().join('|')
const has = (person: Known, id: string) => person.id === id || person.also.includes(id)
export const findPerson = (data: People, id: string) => data.people.find((person) => has(person, id))

function pack(vector: ArrayLike<number>) {
  let top = 0
  for (let i = 0; i < vector.length; i++) top = Math.max(top, Math.abs(vector[i]))
  let text = ''
  for (let i = 0; i < vector.length; i++) text += String.fromCharCode(Math.round((vector[i] / (top || 1)) * 127) & 255)
  return btoa(text)
}

function unpack(text: string) {
  const vector = Float32Array.from(atob(text), (c) => (c.charCodeAt(0) << 24) >> 24)
  const norm = Math.hypot(...vector) || 1
  return vector.map((value) => value / norm)
}

const dot = (a: Float32Array, b: Float32Array) => a.reduce((sum, value, i) => sum + value * b[i], 0)

async function read(master: Uint8Array, packet: string) {
  const s = await sodium()
  const raw = open(s, master, s.from_base64(packet, s.base64_variants.ORIGINAL), 'people')
  return JSON.parse(new TextDecoder().decode(raw)) as People
}

async function fetchPeople(master: Uint8Array) {
  const known = current?.master === master ? current : undefined
  const answer = await privateCall<{ digest: string; packet: string | null }>(API + 'saved_people', { known: known?.digest ?? '' })
  if (currentKey() !== master) throw new Error('Photos locked')
  if (known && answer.digest === known.digest) return known
  const data = answer.packet ? await read(master, answer.packet) : undefined
  current = { master, digest: answer.digest, data }
  if (answer.packet) keep(master, answer.packet)
  return current
}

const keep = (master: Uint8Array, packet: string) =>
  void sodium().then((s) => currentKey() === master && saveValue('people', s.from_base64(packet, s.base64_variants.ORIGINAL))).catch(() => {})

export async function openPeople(fresh = false) {
  const master = requireKey(currentKey())
  if (current?.master === master && !fresh) return current.data
  if (!fresh) {
    const packet = await savedValue('people')
    if (packet)
      try {
        return JSON.parse(new TextDecoder().decode(open(await sodium(), master, packet, 'people'))) as People
      } catch {}
  }
  return (await fetchPeople(master)).data
}

export async function changePeople(change: (data: People) => void) {
  const master = requireKey(currentKey())
  for (let turn = 0; turn < 5; turn++) {
    const { digest, data } = await fetchPeople(master)
    const next: People = data ? structuredClone(data) : { seen: [], people: [], apart: [] }
    change(next)
    const s = await sodium()
    const packet = s.to_base64(seal(s, master, new TextEncoder().encode(JSON.stringify(next)), 'people'), s.base64_variants.ORIGINAL)
    if (currentKey() !== master) throw new Error('Photos locked')
    const saved = await privateCall<{ digest: string | null }>(API + 'save_people', { packet, before: digest })
    if (!saved.digest) continue
    current = { master, digest: saved.digest, data: next }
    keep(master, packet)
    return next
  }
  throw new Error(__('Could not save. Try again.'))
}

export function personIn(data: People, id: string, name: string | null = null, hidden = 0) {
  let person = findPerson(data, id)
  if (!person) data.people.push((person = { id, name, hidden, center: '', count: 0, faces: [], also: [], not: [] }))
  return person
}

export function join(data: People, target: Known, source: Known) {
  if (target === source) return
  if (source.center) {
    if (target.center) {
      const a = unpack(target.center), b = unpack(source.center)
      target.center = pack(a.map((value, i) => value * target.count + b[i] * source.count))
    } else target.center = source.center
  }
  target.count += source.count
  target.faces.push(...source.faces)
  target.also.push(source.id, ...source.also)
  target.not = target.not.filter((file) => source.not.includes(file))
  target.name ||= source.name
  data.people = data.people.filter((person) => person !== source)
}

const canJoin = (data: People, a: Known, b: Known) => {
  if (a.name && b.name && a.name !== b.name) return false
  const ids = (person: Known) => [person.id, ...person.also]
  if (ids(a).some((x) => ids(b).some((y) => data.apart.includes(pair(x, y))))) return false
  const files = new Set([...a.faces.map(([file]) => file), ...a.not])
  return !b.faces.some(([file]) => files.has(file)) && !a.faces.some(([file]) => b.not.includes(file))
}

const overlap = (a: number[], b: number[]) => {
  const x = Math.min(a[0] + a[2], b[0] + b[2]) - Math.max(a[0], b[0])
  const y = Math.min(a[1] + a[3], b[1] + b[3]) - Math.max(a[1], b[1])
  const both = x > 0 && y > 0 ? x * y : 0
  return both / (a[2] * a[3] + b[2] * b[3] - both)
}

function place(data: People, centers: Map<Known, Float32Array>, file: string, faces: Face[], hints: Hint[]) {
  const used = new Set<Known>()
  const left = [...hints]
  const add = (person: Known, box: number[], vector?: Float32Array) => {
    used.add(person)
    const [x, y, w, h] = box.map((value) => Number(value.toFixed(4)))
    person.faces.push([file, x, y, w, h])
    if (!vector) return
    const before = centers.get(person)
    const sum = before ? before.map((value, i) => value * person.count + vector[i]) : vector
    const norm = Math.hypot(...sum) || 1
    centers.set(person, sum.map((value) => value / norm))
    person.center = pack(sum)
    person.count++
    for (const other of data.people) {
      const center = other !== person && centers.get(other)
      if (!center || dot(center, centers.get(person)!) < SAME_PEOPLE || !canJoin(data, person, other)) continue
      const [target, source] = (other.name && !person.name) || (!person.name && other.count > person.count) ? [other, person] : [person, other]
      join(data, target, source)
      centers.delete(source)
      centers.set(target, unpack(target.center))
      if (used.delete(source)) used.add(target)
      return
    }
  }
  for (const face of faces) {
    const at = left.findIndex((hint) => overlap(hint.b, face.box) > 0.3)
    const [hint] = at >= 0 ? left.splice(at, 1) : []
    const hinted = hint && personIn(data, hint.p, hint.n, hint.h)
    if (hinted && !hinted.not.includes(file)) {
      add(hinted, face.box, face.vector)
      continue
    }
    let best: Known | undefined, score = face.clear ? SAME : SAME_UNCLEAR
    for (const [person, center] of centers) {
      const likeness = used.has(person) || person.not.includes(file) ? 0 : dot(center, face.vector)
      if (likeness > score) [best, score] = [person, likeness]
    }
    if (best) add(best, face.box, face.vector)
    else if (face.clear) add(personIn(data, crypto.randomUUID().slice(0, 13)), face.box, face.vector)
  }
  for (const hint of left) {
    const person = personIn(data, hint.p, hint.n, hint.h)
    if (!used.has(person) && !person.not.includes(file)) add(person, hint.b)
  }
}

const tries = new Map<string, number>()

async function library(seen: Set<string>, whole: boolean) {
  const rows: Photo[] = [], names = new Set<string>()
  for (let start = 0, more = true; more; ) {
    const page = (await call('photos.api.photos.timeline', { start, limit: 1000, encrypted: 1 })) as {
      rows: Photo[]; has_next: boolean; next_start: number
    }
    const own = page.rows.filter((row) => row.encrypted && row.own)
    own.forEach((row) => names.add(row.name))
    const fresh = own.filter((row) => !seen.has(row.name))
    rows.push(...fresh)
    more = page.has_next && (whole || fresh.length > 0)
    start = page.next_start
  }
  return { rows, names }
}

async function scan(whole: boolean, signal: AbortSignal, changed: () => void, hints: () => Promise<Map<string, Hint[]>>) {
  const master = requireKey(currentKey())
  const data = await openPeople(true)
  if (!data) return
  const seen = new Set(data.seen)
  const { rows: fresh, names } = await library(seen, whole)
  const rows = fresh.filter((row) => (tries.get(row.name) ?? 0) < 3)
  if (whole && data.seen.some((name) => !names.has(name)))
    await changePeople((next) => {
      next.seen = next.seen.filter((name) => names.has(name))
      for (const person of next.people) person.faces = person.faces.filter(([file]) => names.has(file))
      next.people = next.people.filter((person) => person.name || person.faces.length)
    })
  if (!rows.length) return
  Object.assign(faceScan, { running: true, done: names.size - fresh.length, total: names.size })
  let worker: Worker | undefined, failures = 0
  try {
    const { faceWorker, run } = await import('./people')
    const known = await hints()
    worker = await faceWorker(signal)
    for (let at = 0; at < rows.length; at += CHUNK) {
      if (signal.aborted || currentKey() !== master) return
      const chunk = rows.slice(at, at + CHUNK)
      const scope = new AbortController()
      const found: [string, Face[]][] = []
      try {
        await hydrate(chunk, scope.signal, () => true)
        for (const row of chunk) {
          const thumb = localSource(row.name, true)
          const image = row.metadata === 'encrypted' && thumb ? await fetch(thumb).then((response) => response.blob()) : undefined
          const faces = image && (await run(worker, image, signal).catch(() => undefined))
          signal.throwIfAborted()
          faceScan.done++
          if (faces) {
            found.push([row.name, faces])
            failures = 0
            continue
          }
          tries.set(row.name, (tries.get(row.name) ?? 0) + 1)
          if (!image) continue
          worker.terminate()
          if (++failures > 2) throw new Error('Face finder stopped')
          worker = await faceWorker(signal)
        }
      } finally {
        scope.abort()
      }
      if (!found.length) continue
      await changePeople((next) => {
        const done = new Set(next.seen)
        const centers = new Map(next.people.filter((person) => person.center).map((person) => [person, unpack(person.center)]))
        for (const [file, faces] of found) {
          if (done.has(file)) continue
          place(next, centers, file, faces, known.get(file) ?? [])
          next.seen.push(file)
        }
      })
      changed()
    }
  } finally {
    worker?.terminate()
    faceScan.running = false
  }
}

const cheap = () => {
  const link = (navigator as { connection?: { saveData?: boolean; type?: string } }).connection
  return !link?.saveData && link?.type !== 'cellular'
}

let pass: ((whole: boolean) => Promise<void>) | undefined
export function scheduleFaces(signal: AbortSignal, changed: () => void, hints: () => Promise<Map<string, Hint[]>>) {
  let busy = false
  pass = async (whole) => {
    if (busy || signal.aborted || !cheap()) return
    busy = true
    try {
      await navigator.locks.request('photos-faces', { ifAvailable: true }, async (lock) => lock && scan(whole, signal, changed, hints))
    } catch (error) {
      if (!signal.aborted) console.warn('Photos will look for people again later')
    } finally {
      busy = false
    }
  }
  const timer = setInterval(() => !document.hidden && void pass?.(false), 300000)
  signal.addEventListener('abort', () => (clearInterval(timer), (pass = undefined)), { once: true })
  void pass(true)
}

export async function startFaces() {
  await changePeople(() => {})
  void pass?.(true)
}

export function closePairs(data: People) {
  const people = data.people.filter((person) => person.center && !person.hidden && (person.name || person.faces.length >= 3))
  const centers = people.map((person) => unpack(person.center))
  const found: { first: Known; second: Known; score: number }[] = []
  for (let a = 0; a < people.length; a++)
    for (let b = a + 1; b < people.length; b++) {
      const score = dot(centers[a], centers[b])
      if (score >= SAME_UNCLEAR && canJoin(data, people[a], people[b])) found.push({ first: people[a], second: people[b], score })
    }
  return found.sort((x, y) => y.score - x.score).slice(0, 10)
}

export const keepApart = (first: string, second: string) =>
  changePeople((data) => void data.apart.push(pair(first, second)))
