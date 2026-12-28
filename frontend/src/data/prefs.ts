import { computed, ref, watch } from 'vue'
import { readString, writeString } from '@/utils/localStorage'
import { markSharingSeen as saveSharingSeen } from '../resources/albums'
import { hasMedia } from '../resources/photos'
import { sharedAlbums, sharedLibraries } from './albums'
import { onUploaded } from './uploads'
import { enrolled, settled, unlocked } from '../vault/session'

export const hasNewShares = computed(() => [...sharedAlbums.value, ...sharedLibraries.value].some((row) => row.unseen))
export async function markSharingSeen() {
  if (!hasNewShares.value) return
  await saveSharingSeen()
  ;[...sharedAlbums.value, ...sharedLibraries.value].forEach((row) => (row.unseen = false))
}
export const zoom = ref(Number(readString('photos-zoom', '1')) || 1)
watch(zoom, (value) => writeString('photos-zoom', String(value)))
export function changeZoom(step: number) {
  zoom.value = Math.min(1.8, Math.max(0.5, Math.round((zoom.value + step) * 10) / 10))
}
export const libraryHasMedia = ref(true)
export const checkLibraryMedia = () =>
  settled()
    .then(() => (enrolled.value && !unlocked.value) || hasMedia())
    .then((value) => (libraryHasMedia.value = value))
    .catch(() => {})
onUploaded(() => libraryHasMedia.value || checkLibraryMedia())
