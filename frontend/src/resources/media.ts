import { localSource } from '../vault/media'
import { mediaSrc } from '../native/mediaUrl'
import { Photo } from './photos'

const MEDIA = 'photos.api.media'
const inAlbum = (album?: string) => (album ? `&album=${encodeURIComponent(album)}` : '')
export const mediaUrl = (url: string) => (import.meta.env.VITE_NATIVE ? mediaSrc(url) : url)
export const thumbnailUrl = (name: string, album?: string, large = false) =>
  localSource(name, true, album) ??
  mediaUrl(`/api/method/${MEDIA}.thumbnail?entity_name=${name}${inAlbum(album)}${large ? '&large=1' : ''}`)
export const contentUrl = (name: string, album?: string) =>
  localSource(name, false, album) ?? mediaUrl(`/api/method/${MEDIA}.content?entity_name=${name}&display=1${inAlbum(album)}`)
export const originalUrl = (name: string, album?: string) =>
  localSource(name, false, album, true) ?? mediaUrl(`/api/method/${MEDIA}.content?entity_name=${name}&display=2${inAlbum(album)}`)
export const streamUrl = contentUrl
export const downloadUrl = (name: string, album?: string) =>
  album
    ? `/api/method/${MEDIA}.content?entity_name=${name}&download=1${inAlbum(album)}`
    : `/api/suite/drive/nodes/${encodeURIComponent(name)}/content?download=1`
export const liveUrl = (photo: Photo) =>
  photo.live_video
    ? contentUrl(photo.live_video, photo.album)
    : photo.motion_photo
    ? mediaUrl(`/api/method/${MEDIA}.content?entity_name=${photo.name}&motion=1${inAlbum(photo.album)}`)
    : null
