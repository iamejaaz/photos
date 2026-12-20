import { hydrate } from '../vault/media'
import { unlocked } from '../vault/session'
import { call, frappeRequest } from 'frappe-ui'
import { siteOrigin } from '../native/site'

export interface Photo {
  encrypted?: number
  name: string
  file_name: string
  folder: string
  mime_type: string
  file_size: number
  taken: string
  metadata?: string | null
  width: number | null
  height: number | null
  duration: number | null
  camera: string | null
  latitude: number | null
  longitude: number | null
  is_favourite: string | null
  owner: string
  added_by?: string
  likes?: number
  liked?: boolean
  write?: number
  own?: number
  owner_full_name?: string | null
  owner_image?: string | null
  album?: string
  added?: string
  trashed_on?: string
  download?: number
  added_by_name?: string | null
  live_video?: string | null
  motion_photo?: number
  edited_from?: string | null
}
export interface Page {
  rows: Photo[]
  has_next: boolean
  next_start: number
  total?: number
}
export interface Memory {
  year: number
  years_ago: number
  photos: Photo[]
  seen?: boolean
}
export interface Place {
  place: string | null
  latitude: number
  longitude: number
  count: number
  cover: string
}
export interface MonthCount {
  year: number
  month: number
  count: number
}
const PHOTOS = 'photos.api.photos'
export const isVideo = (photo: Photo) => photo.mime_type?.startsWith('video/')
const personal = new Set([
  'timeline',
  'recently_added',
  'favourites',
  'archived',
  'trash',
  'folder_photos',
  'photos.api.hidden.hidden_photos',
])
export async function fetchPage(method: string, params: Record<string, unknown>, signal?: AbortSignal): Promise<Page> {
  const include = unlocked.value && personal.has(method.replace(PHOTOS + '.', ''))
  const target = method.includes('.') ? method : `${PHOTOS}.${method}`
  const args: Record<string, unknown> = { ...params }
  const query =
    target === PHOTOS + '.timeline'
      ? String(args.search || '')
          .trim()
          .toLowerCase()
      : ''
  if (query) {
    delete args.search
    args.local_search = 1
  }
  if (include) args.encrypted = 1
  const matches = (row: Photo) => {
    const type = isVideo(row) ? 'videos' : 'photos'
    return [row.file_name, row.taken, row.camera, row.mime_type, type].some((field) =>
      field?.toLowerCase().includes(query)
    )
  }
  for (;;) {
    if (signal?.aborted) throw new DOMException('Cancelled', 'AbortError')
    const page = await frappeRequest<Page>({ url: target, method: 'POST', params: args, signal })
    if (signal?.aborted) throw new DOMException('Cancelled', 'AbortError')
    if (include) await hydrate(page.rows, signal, query ? matches : undefined)
    if (!query) return page
    page.rows = page.rows.filter(matches)
    delete page.total
    if (page.rows.length || !page.has_next) return page
    if (page.next_start <= Number(args.start || 0)) throw new Error(__('Invalid pagination'))
    args.start = page.next_start
  }
}
export const getDetails = (name: string, album?: string) =>
  call(`${PHOTOS}.get_details`, { name, album }) as Promise<any>
export async function getPhotoRow(name: string) {
  const row = (await call(`${PHOTOS}.photo_row`, { name, encrypted: Number(unlocked.value) })) as Photo | null
  if (row) await hydrate([row])
  return row
}
export const getMemories = () => call(`${PHOTOS}.memories`) as Promise<Memory[]>
export const markMemoriesSeen = (files: string[]) => call(`${PHOTOS}.mark_memories_seen`, { files })
export const getPlaces = () => call(`${PHOTOS}.places`) as Promise<Place[]>
export const getMonths = () =>
  call(`${PHOTOS}.months`, { encrypted: Number(unlocked.value) }) as Promise<MonthCount[]>
export const hasMedia = () =>
  call(`${PHOTOS}.has_media`, { encrypted: Number(unlocked.value) }) as Promise<boolean>
export const getScanPending = () => call(`${PHOTOS}.scan_pending`) as Promise<number>
export interface Folder {
  name: string
  title: string
  owner: string
  owner_name: string
  count: number
  cover: string | null
  encrypted_title?: string | null
}
export async function getFolders(loadCovers = false) {
  const folders = (await call(`${PHOTOS}.folders`, { encrypted: Number(unlocked.value) })) as Folder[]
  if (loadCovers) {
    await hydrate(folders.flatMap(({ cover, encrypted_title }) =>
      cover && encrypted_title ? [{ name: cover, file_name: encrypted_title, encrypted: 1 }] : []
    ))
  }
  return folders
}
export interface SharedLibrary {
  name: string
  owner: string
  owner_name: string
  count: number
  cover: string | null
  in_timeline: boolean
  can_leave: boolean
  unseen: boolean
}
export const getSharedLibraries = () => call(`${PHOTOS}.shared_libraries`) as Promise<SharedLibrary[]>
export const showLibraryInTimeline = (folder: string, show: boolean) =>
  call(`${PHOTOS}.show_library_in_timeline`, { folder, show })
export const leaveLibrary = (folder: string) => call(`${PHOTOS}.leave_library`, { folder })
export const getExplore = () =>
  call(`${PHOTOS}.explore`) as Promise<{
    places: Place[]
    things: { thing: string; count: number; cover: string }[]
    cameras: { camera: string; cover: string; count: number }[]
    videos: { count: number; cover: string | null }
  }>
export const setArchived = (files: string[], archived: boolean) =>
  call(`${PHOTOS}.set_archived`, { files, archived })
export const folderLink = (folder: string) => `${siteOrigin()}/photos/folders/${folder}`
export const getLibraryFolder = () => call(`${PHOTOS}.library_folder`) as Promise<Record<string, unknown>>
export const saveToLibrary = (files: string[], album?: string) =>
  call(`${PHOTOS}.save_to_library`, { files, album }) as Promise<string[]>
export const existingUploads = (files: File[]) =>
  call(`${PHOTOS}.existing_uploads`, {
    items: files.map((file, index) => ({ key: String(index), name: file.name, size: file.size })),
  }) as Promise<string[]>
export const getUploadFolder = () => call(`${PHOTOS}.get_upload_folder`) as Promise<string>
export const missingHashes = (hashes: string[]) =>
  call('photos.api.backup.missing', { hashes }) as Promise<string[]>
