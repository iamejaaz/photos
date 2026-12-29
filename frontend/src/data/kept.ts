import type { Photo } from '../resources/photos'
import { open, seal, sodium } from '../vault/crypto'
import { savedValue, saveValue } from '../vault/packets'
import { currentKey, unlocked } from '../vault/session'

const KEPT = 480
const HEAD = 36
type Part = 'timeline' | 'timeline-more'
let list: { key: unknown; rows: Photo[] } | undefined

const copy = (rows: Photo[]): Photo[] => JSON.parse(JSON.stringify(rows))

async function read(part: Part): Promise<Photo[]> {
  const key = currentKey()
  const packet = await savedValue(part)
  return packet ? JSON.parse(new TextDecoder().decode(open(await sodium(), key, packet, part))) : []
}

async function load() {
  const key = currentKey()
  if (list?.key === key) return list.rows
  const [head, more] = await Promise.all([read('timeline'), read('timeline-more')])
  const names = new Set(head.map((row) => row.name))
  const rows = head.concat(more.filter((row) => !names.has(row.name)))
  if (currentKey() !== key) return []
  if (list?.key !== key) list = { key, rows }
  return list!.rows
}

function change(update: (rows: Photo[]) => Photo[]) {
  if (!unlocked.value) return
  const key = currentKey()
  void load()
    .catch(() => [])
    .then(async (rows) => {
      const s = await sodium()
      if (currentKey() !== key) return
      list = { key, rows: update(list?.key === key ? list.rows : rows).slice(0, KEPT) }
      const save = (part: Part, rows: Photo[]) =>
        saveValue(part, seal(s, key, new TextEncoder().encode(JSON.stringify(rows)), part))
      save('timeline', list.rows.slice(0, HEAD))
      save('timeline-more', list.rows.slice(HEAD))
    })
    .catch(() => {})
}

export function keepRows(page: Photo[], start: number, more: boolean) {
  if (start >= KEPT) return
  const rows = copy(page)
  change((old) => {
    const names = new Set(rows.map((row) => row.name))
    const last = old.findIndex((row) => row.name === rows.at(-1)?.name)
    const tail = more && last >= 0 ? old.slice(last + 1).filter((row) => !names.has(row.name)) : []
    return [...old.slice(0, start).filter((row) => !names.has(row.name)), ...rows, ...tail]
  })
}

export function dropKept(names: string[]) {
  const gone = new Set(names)
  change((old) => old.filter((row) => !gone.has(row.name)))
}

export async function keptRows(all: boolean): Promise<Photo[]> {
  if (!unlocked.value) return []
  try {
    return all ? copy(await load()) : await read('timeline')
  } catch {
    return []
  }
}
