import type { Photo } from '../resources/photos'
import { base64, open, requireKey, seal, sodium } from './crypto'
import { currentKey } from './session'
import { privateCall } from './transport'

export type Edits = {
  description?: string
  date?: number
  latitude?: number
  longitude?: number
  place?: string | null
  still?: { title: string; turn: number }
  original?: string
  camera?: string
}
const known = new Map<string, Edits>()

export const forgetEdits = (node?: string) => (node ? known.delete(node) : known.clear())

export async function readEdits(node: string, packet: string) {
  const s = await sodium()
  const key = requireKey(currentKey())
  const raw = open(s, key, s.from_base64(packet, s.base64_variants.ORIGINAL), 'edits:' + node)
  const edits = JSON.parse(new TextDecoder().decode(raw)) as Edits
  known.set(node, edits)
  return edits
}

export function shown(edits: Edits) {
  const row: Partial<Photo> = {}
  if (edits.description !== undefined) row.description = edits.description
  if (edits.date !== undefined) row.taken = new Date(edits.date).toISOString()
  if (edits.original) row.edited_from = edits.original
  if (edits.camera) row.camera = edits.camera
  if (edits.latitude !== undefined && edits.longitude !== undefined)
    Object.assign(row, { latitude: edits.latitude, longitude: edits.longitude, place: edits.place ?? null })
  return row
}

export async function saveEdits(node: string, change: Edits, takenOn?: string) {
  const key = requireKey(currentKey())
  const next = { ...known.get(node), ...change }
  if (!next.description) delete next.description
  const s = await sodium()
  const packet = Object.keys(next).length
    ? base64(seal(s, key, new TextEncoder().encode(JSON.stringify(next)), 'edits:' + node))
    : null
  if (currentKey() !== key) throw new Error()
  await privateCall('photos.api.vault.set_edits', { node, packet, taken_on: takenOn })
  known.set(node, next)
  return next
}
