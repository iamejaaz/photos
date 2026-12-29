import { reactive, ref, watch } from 'vue'
import { toast } from 'frappe-ui'
import { type Photo } from '../resources/photos'
import { type Settings, getSettings } from '../resources/settings'
import { lightbox } from './viewer'
import { clearSelection } from './selection'
import { notifyUploaded } from './uploads'
import { activeFeed } from './feed'

export const collage = reactive<{ open: boolean; files: string[] }>({ open: false, files: [] })
export function makeCollage(files: string[]) {
  if (files.length < 2 || files.length > 9) {
    toast.warning(__('Pick 2 to 9 photos for a collage'))
    return
  }
  collage.files = files
  collage.open = true
}
export const libraryShare = reactive({ open: false })
export const shortcutsHelp = reactive({ open: false })
export const sharePhotos = reactive({ open: false, files: [] as string[], encrypted: false, video: false })
export function openShare(files: string[], encrypted = false, video = false) {
  sharePhotos.video = video
  sharePhotos.encrypted = encrypted
  sharePhotos.files = files
  sharePhotos.open = true
}
export const editing = reactive<{ kind: 'date' | 'location' | null; files: string[]; version: number }>({
  kind: null,
  files: [],
  version: 0,
})
export function editMetadata(kind: 'date' | 'location', files: string[]) {
  editing.files = files
  editing.kind = kind
}
export function metadataSaved(taken?: (photo: Photo) => string) {
  editing.kind = null
  editing.version++
  if (!lightbox.open) {
    clearSelection()
    notifyUploaded()
    return
  }
  if (taken)
    activeFeed.value?.feed.rows
      .filter((row) => editing.files.includes(row.name))
      .forEach((row) => (row.taken = taken(row)))
}
export const settings = reactive<{ open: boolean; tab: string; data: Settings | null }>({
  open: false,
  tab: 'import',
  data: null,
})
export function openSettings(tab?: string) {
  if (!window.matchMedia('(min-width: 768px)').matches) {
    import('../router').then(({ default: router }) =>
      router.push({ name: 'photos-settings', params: tab ? { section: tab } : {} }),
    )
    return
  }
  settings.tab = tab ?? 'memories'
  settings.open = true
}
export async function loadSettings() {
  settings.data = await getSettings()
}
export const movie = reactive<{ open: boolean; files: string[]; album?: string }>({ open: false, files: [] })
export function makeMovie(files: string[], album?: string) {
  if (files.length < 2) {
    toast.warning(__('Pick at least two photos for a movie'))
    return
  }
  movie.files = files
  movie.album = album
  movie.open = true
}
export const accountSheet = reactive({ open: false })

export function useGoogleSetupNeeded() {
  const needed = ref(false)
  const checked = ref(false)
  watch(
    () => settings.data?.can_manage,
    (canManage) => {
      if (canManage)
        import('../resources/google')
          .then(({ googleStatus }) => googleStatus())
          .then((status) => (needed.value = status.can_set_up))
          .catch(() => {})
          .finally(() => (checked.value = true))
    },
    { immediate: true },
  )
  return { needed, checked }
}
