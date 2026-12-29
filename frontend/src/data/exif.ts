import dayjs from 'dayjs'
import type { Photo } from '../resources/photos'

type Tag = [id: number, type: 2 | 4 | 5, count: number, bytes: Uint8Array]
type Tags = { Make?: string; Model?: string; latitude?: number; longitude?: number }

const longs = (...values: number[]) => new Uint8Array(new Uint32Array(values).buffer)
const text = (id: number, value: string): Tag => {
  const bytes = new TextEncoder().encode(value.slice(0, 140) + '\0')
  return [id, 2, bytes.length, bytes]
}

function degrees(id: number, value: number): Tag {
  const total = Math.round(Math.abs(value) * 36e6)
  return [id, 5, 3, longs(Math.floor(total / 36e6), 1, Math.floor((total % 36e6) / 6e5), 1, total % 6e5, 1e4)]
}

function directory(at: number, tags: Tag[]) {
  const table = 6 + tags.length * 12
  const size = tags.reduce((sum, [, , , bytes]) => sum + (bytes.length > 4 ? bytes.length + (bytes.length % 2) : 0), table)
  const data = new Uint8Array(size)
  const view = new DataView(data.buffer)
  view.setUint16(0, tags.length, true)
  let end = table
  tags.forEach(([id, type, count, bytes], index) => {
    const entry = 2 + index * 12
    view.setUint16(entry, id, true)
    view.setUint16(entry + 2, type, true)
    view.setUint32(entry + 4, count, true)
    if (bytes.length <= 4) return data.set(bytes, entry + 8)
    view.setUint32(entry + 8, at + end, true)
    data.set(bytes, end)
    end += bytes.length + (bytes.length % 2)
  })
  return data
}

function describe({ Make, Model, latitude, longitude }: Tags, taken: string) {
  const exif = [text(0x9003, dayjs(taken).format('YYYY:MM:DD HH:mm:ss'))]
  const gps = latitude || longitude
    ? [text(1, latitude! < 0 ? 'S' : 'N'), degrees(2, latitude!), text(3, longitude! < 0 ? 'W' : 'E'), degrees(4, longitude!)]
    : []
  const main = (exifAt: number, gpsAt: number) => [
    ...(Make ? [text(0x010f, Make)] : []),
    ...(Model ? [text(0x0110, Model)] : []),
    [0x8769, 4, 1, longs(exifAt)] as Tag,
    ...(gps.length ? [[0x8825, 4, 1, longs(gpsAt)] as Tag] : []),
  ]
  const exifAt = 8 + directory(8, main(0, 0)).length
  const exifPart = directory(exifAt, exif)
  const gpsAt = exifAt + exifPart.length
  return [longs(0x002a4949, 8), directory(8, main(exifAt, gpsAt)), exifPart, ...(gps.length ? [directory(gpsAt, gps)] : [])]
}

async function originalTags(photo: Photo): Promise<Tags> {
  if (!photo.encrypted) return {}
  const [{ prepareOriginal }, { default: exifr }] = await Promise.all([
    import('../vault/media'),
    import('exifr/dist/lite.esm.mjs'),
  ])
  const file = await (await fetch(await prepareOriginal(photo.name, photo.album))).blob()
  return (await exifr.parse(file, { gps: true, exif: false, ifd0: { pick: ['Make', 'Model'] } })) ?? {}
}

export async function withDetails(jpeg: Blob, photo: Photo) {
  const tags = await originalTags(photo).catch(() => ({}) as Tags)
  if (!tags.Make && !tags.Model && photo.camera) tags.Model = photo.camera
  if (!photo.encrypted || photo.people || photo.latitude != null)
    Object.assign(tags, { latitude: photo.latitude, longitude: photo.longitude })
  const parts = describe(tags, photo.taken)
  const size = parts.reduce((sum, part) => sum + part.length, 8)
  const head = new Uint8Array([0xff, 0xd8, 0xff, 0xe1, size >> 8, size & 255, 0x45, 0x78, 0x69, 0x66, 0, 0])
  return new Blob([head, ...parts, jpeg.slice(2)], { type: 'image/jpeg' })
}
