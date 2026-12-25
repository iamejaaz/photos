import { call } from 'frappe-ui'
import { getSessionUser } from '@/boot/session'
import { privateCall, privateFetch } from '../vault/transport'
import { addEncryptedFiles, createEncryptedAlbum, encryptedAlbumLink, readTitles } from '../vault/albums'
import { enrolled } from '../vault/session'
import { errorMessage } from './drive'
import { siteOrigin } from '../native/site'

export interface Album {
  encrypted?: number
  key_title?: string
  needs_proof?: boolean
  key_epoch?: string
  key_packet?: string
  node?: string | null
  name: string
  title: string
  description?: string
  cover: string | null
  cover_title?: string
  cover_key?: string
  cover_thumb?: string
  count: number
  owner: string
  owner_name: string
  general: 'public' | 'site' | null
  shared: boolean
  is_link?: number
  people?: number
  shared_on?: string | null
  direct?: boolean
  unseen?: boolean
  creation?: string
  modified?: string
  latest?: string | null
  earliest?: string | null
  people_rule?: string
  people_unconfirmed?: boolean
  auto_people?: string[]
  auto_people_names?: string[]
  allow_plaintext_upload?: boolean
  find_me?: number
  me?: number
  access?: { read: number; write: number; share: number; owner: number; download: number; upload: number }
}
const ALBUMS = 'photos.api.albums'
export const ALBUM_PHOTOS = `${ALBUMS}.album_photos`
export const createShareLink = (files: string[], encrypted = false) =>
  encrypted
    ? createEncryptedAlbum(__('Shared photos'), files, true)
    : call(`${ALBUMS}.create_share_link`, { files }) as Promise<string>
export const setAutoPeople = (album: string, people: string[]) =>
  call(`${ALBUMS}.set_auto_people`, { album, people }) as Promise<number>
export const albumLink = (album: string) => `${siteOrigin()}/photos/albums/${album}`
export const shareUrl = (album: string, encrypted: boolean) =>
  encrypted
    ? encryptedAlbumLink(album)
    : Promise.resolve(albumLink(album))
export const getShareLinks = () => (call(`${ALBUMS}.share_links`) as Promise<Album[]>).then(readTitles)
export const getAlbums = () => (call(`${ALBUMS}.albums`) as Promise<Album[]>).then(readTitles)
export const getSharedAlbums = () => (call(`${ALBUMS}.shared_albums`) as Promise<Album[]>).then(readTitles)
export const markSharingSeen = () => call(`${ALBUMS}.mark_sharing_seen`)
export const getAlbum = (album: string) => call(`${ALBUMS}.get_album`, { album }) as Promise<Album>
export const getAlbumFiles = (album: string) => call(`${ALBUMS}.album_files`, { album }) as Promise<string[]>
export const createAlbum = (title: string, files: string[] = [], encrypted = false) =>
  encrypted
    ? createEncryptedAlbum(title, files)
    : call(`${ALBUMS}.create_album`, { title, files }) as Promise<string>
export const renameAlbum = (album: string, title: string) => call(`${ALBUMS}.rename_album`, { album, title })
export const setCover = (album: string, file: string) => call(`${ALBUMS}.set_cover`, { album, file })
export const deleteAlbum = (album: string, trashPhotos = false) =>
  call(`${ALBUMS}.delete_album`, { album, trash_photos: trashPhotos })
export const deleteAlbumOnLeave = (album: string, trashPhotos = false) =>
  fetch(`/api/method/${ALBUMS}.delete_album`, {
    method: 'POST',
    keepalive: true,
    headers: { 'Content-Type': 'application/json', 'X-Frappe-CSRF-Token': window.csrf_token ?? '' },
    body: JSON.stringify({ album, trash_photos: trashPhotos }),
  })
export const leaveAlbum = (album: string) => call(`${ALBUMS}.leave_album`, { album })
export const addToAlbum = (album: string, files: string[], encrypted = false) =>
  encrypted
    ? addEncryptedFiles(album, files)
    : call(`${ALBUMS}.add_to_album`, { album, files }) as Promise<number>
export const removeFromAlbum = (album: string, files: string[]) =>
  call(`${ALBUMS}.remove_from_album`, { album, files })
export interface Activity {
  name: string
  type: 'Comment' | 'Like'
  file: string | null
  content: string | null
  owner: string
  full_name: string
  user_image: string | null
  creation: string
}
export const getActivity = (album: string) => call(`${ALBUMS}.activity`, { album }) as Promise<Activity[]>
export const addComment = (album: string, content: string, file?: string) =>
  call(`${ALBUMS}.add_comment`, { album, content, file })
export const toggleLike = (album: string, file?: string) =>
  call(`${ALBUMS}.toggle_like`, { album, file }) as Promise<boolean>
export const deleteActivity = (name: string) => call(`${ALBUMS}.delete_activity`, { name })
export interface LinkSettings {
  allow_uploads: number
  allow_download: number
  link_expires_on: string | null
  has_password: boolean
  public: boolean
}
export interface AlbumGate {
  expired: boolean
  locked: boolean
  missing?: boolean
  title?: string
  owner_name?: string
}
export const albumGate = (album: string) => call(`${ALBUMS}.album_gate`, { album }) as Promise<AlbumGate>
export const unlockAlbum = (album: string, password: string) =>
  call(`${ALBUMS}.unlock_album`, { album, password })
export const getLinkSettings = (album: string) =>
  call(`${ALBUMS}.get_link_settings`, { album }) as Promise<LinkSettings>
export const saveLinkSettings = (album: string, values: Record<string, unknown>) =>
  call(`${ALBUMS}.save_link_settings`, { album, ...values }) as Promise<LinkSettings>
export const albumAccount = () => JSON.stringify([siteOrigin(), getSessionUser() ?? 'Guest'])

export async function requireAlbumUpload(album: string, operation: 'collect' | 'write' | 'selfie') {
  // get_album can be served from the native offline cache. Never send bytes based on that response.
  const account = albumAccount()
  const result = await privateCall<{ user: string; album: string; operation: string }>(
    `${ALBUMS}.album_upload_access`, { album, operation }
  )
  if (!result || result.album !== album || result.operation !== operation ||
      result.user !== (getSessionUser() ?? 'Guest') || account !== albumAccount() || enrolled.value)
    throw new Error(__('Unencrypted uploads are unavailable for this album.'))
}

async function submitAlbumForm(method: string, form: FormData) {
  const response = await privateFetch(`/api/method/${method}`, {
    method: 'POST',
    body: form,
    headers: { 'X-Frappe-CSRF-Token': window.csrf_token ?? '' },
  })
  if (!response.ok) throw new Error(await errorMessage(response))
  return response
}

export async function collectUpload(album: string, file: File, name?: string) {
  await requireAlbumUpload(album, 'collect')
  const form = new FormData()
  form.append('album', album)
  if (name) form.append('name', name)
  form.append('file', file, file.name)
  await submitAlbumForm('photos.api.collect.upload', form)
}

export async function findMe(album: string, selfie?: File) {
  const form = new FormData()
  form.append('album', album)
  if (selfie) {
    await requireAlbumUpload(album, 'selfie')
    form.append('selfie', selfie, selfie.name)
  }
  const response = await submitAlbumForm(`${ALBUMS}.find_me`, form)
  return (await response.json()).message as string[]
}
