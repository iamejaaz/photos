import { ref, watch } from 'vue'
import { readString, writeString } from '@/utils/localStorage'
import { hasMedia } from '../resources/photos'
import { sharedAlbums } from './albums'
import { onUploaded } from './uploads'

export const sharingSeen = ref(readString('photos-sharing-seen', ''))
export function markSharingSeen() {
  const latest = sharedAlbums.value.reduce(
    (max, album) => (album.shared_on && album.shared_on > max ? album.shared_on : max),
    '',
  )
  if (latest <= sharingSeen.value) return
  sharingSeen.value = latest
  writeString('photos-sharing-seen', latest)
}
export const zoom = ref(Number(readString('photos-zoom', '1')) || 1)
watch(zoom, (value) => writeString('photos-zoom', String(value)))
export function changeZoom(step: number) {
  zoom.value = Math.min(1.8, Math.max(0.5, Math.round((zoom.value + step) * 10) / 10))
}
export const libraryHasMedia = ref(true)
export const checkLibraryMedia = () =>
  hasMedia()
    .then((value) => (libraryHasMedia.value = value))
    .catch(() => {})
onUploaded(() => libraryHasMedia.value || checkLibraryMedia())
