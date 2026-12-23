import { call } from 'frappe-ui'
import dayjs from 'dayjs'
import { isEncrypted, previewOf } from '../vault/media'
import { activeFeed } from '../data/feed'
import type { Edits } from '../vault/edits'

export interface PlaceMatch {
  label: string
  country: string
  latitude: number
  longitude: number
}
const EDIT = 'photos.api.edit'
async function sealed(files: string[], change: (file: string) => Edits) {
  const { saveEdits, shown } = await import('../vault/edits')
  const format = (date?: number) => (date === undefined ? undefined : dayjs(date).format('YYYY-MM-DD HH:mm:ss'))
  for (const file of files) {
    const edits = change(file)
    const row = shown(await saveEdits(file, edits, format(edits.date)))
    activeFeed.value?.feed.rows.filter((item) => item.name === file).forEach((item) => Object.assign(item, row))
  }
}
const split = (files: string[]) => [files.filter((file) => !isEncrypted(file)), files.filter(isEncrypted)]

export async function editDate(files: string[], values: { taken_on?: string; shift_minutes?: number }) {
  const [plain, encrypted] = split(files)
  const shown = (file: string) => activeFeed.value?.feed.rows.find((row) => row.name === file)?.taken
  await sealed(encrypted, (file) => ({
    date: values.taken_on
      ? dayjs(values.taken_on).valueOf()
      : dayjs(shown(file) ?? previewOf(file)?.date).add(values.shift_minutes ?? 0, 'minute').valueOf(),
  }))
  if (plain.length) await call(`${EDIT}.edit_date`, { files: plain, ...values })
}
export async function editLocation(files: string[], place: PlaceMatch | null) {
  const [plain, encrypted] = split(files)
  await sealed(encrypted, () => ({
    latitude: place?.latitude ?? 0,
    longitude: place?.longitude ?? 0,
    place: place?.label ?? null,
  }))
  if (plain.length)
    await call(`${EDIT}.edit_location`, {
      files: plain,
      latitude: place?.latitude ?? null,
      longitude: place?.longitude ?? null,
      place: place?.label ?? null,
    })
}
export async function editCaption(file: string, caption: string) {
  if (!isEncrypted(file)) return call(`${EDIT}.edit_caption`, { file, caption }) as Promise<string | null>
  const description = caption.trim().slice(0, 2000)
  await sealed([file], () => ({ description }))
  return description || null
}
export const createAnimation = (files: string[], album?: string) =>
  call(`${EDIT}.create_animation`, { files, album }) as Promise<string>
export const markEdited = (file: string, original: string) => call(`${EDIT}.mark_edited`, { file, original })
export const trimVideo = (file: string, ranges: [number, number][], mute = false, album?: string | null) =>
  call(`${EDIT}.trim_video`, { file, ranges: JSON.stringify(ranges), mute: mute ? 1 : 0, album })
export const exportFrame = (file: string, at: number) =>
  call(`${EDIT}.export_frame`, { file, at }) as Promise<string>
export const searchPlaces = (query: string) =>
  call(`${EDIT}.search_places`, { query }) as Promise<PlaceMatch[]>
