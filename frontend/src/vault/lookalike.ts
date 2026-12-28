import { call } from 'frappe-ui'
import type { Photo } from '../resources/photos'
import { open, requireKey, seal, sodium } from './crypto'
import { hydrate, previewOf } from './media'
import { savedValue, saveValue } from './packets'
import { currentKey } from './session'

const SIZE = 16
const THRESHOLD = 8
const CHUNK = 60
type Row = Photo & { modified?: string; creation?: string }
type Known = Record<string, [string, number, number]>

async function hashOf(thumb: string) {
  const image = new Image()
  image.src = 'data:image/jpeg;base64,' + thumb
  await image.decode()
  const canvas = document.createElement('canvas')
  canvas.width = SIZE + 1
  canvas.height = SIZE
  const context = canvas.getContext('2d', { willReadFrequently: true })
  if (!context) return ''
  context.drawImage(image, 0, 0, SIZE + 1, SIZE)
  const { data } = context.getImageData(0, 0, SIZE + 1, SIZE)
  const gray = (at: number) => data[at * 4] * 299 + data[at * 4 + 1] * 587 + data[at * 4 + 2] * 114
  let hex = ''
  for (let row = 0; row < SIZE; row++)
    for (let col = 0; col < SIZE; col += 4) {
      let nibble = 0
      for (let bit = 0; bit < 4; bit++) {
        const at = row * (SIZE + 1) + col + bit
        nibble = (nibble << 1) | Number(gray(at) > gray(at + 1))
      }
      hex += nibble.toString(16)
    }
  return hex
}

const words = (hex: string) => Uint32Array.from(hex.match(/.{8}/g) ?? [], (part) => parseInt(part, 16))

function apart(a: Uint32Array, b: Uint32Array) {
  let total = 0
  for (let at = 0; at < a.length && total <= THRESHOLD; at++) {
    let x = a[at] ^ b[at]
    x -= (x >>> 1) & 0x55555555
    x = (x & 0x33333333) + ((x >>> 2) & 0x33333333)
    total += (((x + (x >>> 4)) & 0x0f0f0f0f) * 0x01010101) >>> 24
  }
  return total
}

async function known(master: Uint8Array): Promise<Known> {
  const packet = await savedValue('lookalike')
  if (!packet) return {}
  try {
    return JSON.parse(new TextDecoder().decode(open(await sodium(), master, packet, 'lookalike')))
  } catch {
    return {}
  }
}

export async function lookalikes(progress: (done: number, total: number) => void, signal: AbortSignal) {
  const master = requireKey(currentKey())
  const rows: Row[] = []
  for (let start = 0, more = true; more; ) {
    const page = (await call('photos.api.photos.timeline', { start, limit: 2000, encrypted: 1 })) as {
      rows: Row[]; has_next: boolean; next_start: number
    }
    rows.push(...page.rows.filter((row) => row.encrypted && row.own))
    more = page.has_next
    start = page.next_start
  }
  const saved = await known(master)
  const stamp = (row: Row) => row.name + '|' + (row.modified ?? '')
  const fresh: Known = {}
  const todo = rows.filter((row) => !(saved[stamp(row)]?.length === 3 && (fresh[stamp(row)] = saved[stamp(row)])))
  progress(rows.length - todo.length, rows.length)
  for (let at = 0; at < todo.length; at += CHUNK) {
    if (signal.aborted || currentKey() !== master) throw new DOMException('Cancelled', 'AbortError')
    const chunk = todo.slice(at, at + CHUNK)
    const scope = new AbortController()
    try {
      await hydrate(chunk, scope.signal, () => true)
      for (const row of chunk) {
        const thumb = row.metadata === 'encrypted' ? previewOf(row.name)?.thumb : ''
        const video = row.mime_type.startsWith('video/')
        fresh[stamp(row)] = [
          thumb ? await hashOf(thumb).catch(() => '') : '',
          video ? Math.round(row.duration ?? 0) : -1,
          row.width && row.height ? Number((row.width / row.height).toFixed(3)) : 0,
        ]
      }
    } finally {
      scope.abort()
    }
    progress(rows.length - todo.length + Math.min(at + CHUNK, todo.length), rows.length)
    if (currentKey() !== master) throw new DOMException('Cancelled', 'AbortError')
    await saveValue('lookalike', seal(await sodium(), master, new TextEncoder().encode(JSON.stringify(fresh)), 'lookalike'))
  }

  const list = rows.filter((row) => fresh[stamp(row)]?.[0].length === (SIZE * SIZE) / 4)
  const bits = list.map((row) => words(fresh[stamp(row)][0]))
  const kind = list.map((row) => fresh[stamp(row)][1])
  const shape = list.map((row) => fresh[stamp(row)][2])
  const parent = list.map((_, at) => at)
  const find = (at: number) => {
    while (parent[at] !== at) at = parent[at] = parent[parent[at]]
    return at
  }
  for (let a = 0; a < list.length; a++)
    for (let b = a + 1; b < list.length; b++) {
      const same = kind[a] < 0 ? kind[b] < 0 : kind[b] >= 0 && Math.abs(kind[a] - kind[b]) <= 1
      if (Math.abs(shape[a] - shape[b]) > 0.03 * Math.max(shape[a], shape[b])) continue
      if (same && apart(bits[a], bits[b]) <= THRESHOLD) parent[find(a)] = find(b)
    }
  const groups = new Map<number, Row[]>()
  list.forEach((row, at) => groups.set(find(at), [...(groups.get(find(at)) ?? []), row]))
  const found = [...groups.values()].filter((group) => group.length > 1)
  await hydrate(found.flat(), signal)
  for (const group of found)
    group.sort(
      (a, b) =>
        (b.width ?? 0) * (b.height ?? 0) - (a.width ?? 0) * (a.height ?? 0) ||
        b.file_size - a.file_size ||
        String(a.creation).localeCompare(String(b.creation)),
    )
  return found
}
