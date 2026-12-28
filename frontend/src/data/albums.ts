import { computed, reactive, ref, watch } from 'vue'
import { settled, unlocked } from '../vault/session'
import { toast } from 'frappe-ui'
import {
  type Album,
  deleteAlbum,
  deleteAlbumOnLeave,
  getAlbums,
  getSharedAlbums,
} from '../resources/albums'
import { errorText } from '../resources/drive'
import { nodeGrants } from '@/apps/drive/client/grants'
import { type SharedLibrary, getSharedLibraries } from '../resources/photos'

export const albums = ref<Album[]>([])
export const sharedAlbums = ref<Album[]>([])
export const sharedLibraries = ref<SharedLibrary[]>([])
export const albumsStatus = ref<'loading' | 'ready' | 'failed'>('loading')
export const albumsLoaded = computed(() => albumsStatus.value === 'ready')
export async function loadAlbums() {
  try {
    const [own, shared, libraries] = await Promise.all([getAlbums(), getSharedAlbums(), getSharedLibraries().catch(() => [])])
    albums.value = own.filter((album) => !deleting.has(album.name))
    sharedAlbums.value = shared
    sharedLibraries.value = libraries
    albumsStatus.value = 'ready'
  } catch (error) {
    if (albumsStatus.value !== 'ready') albumsStatus.value = 'failed'
    throw error
  }
}
export const loadAlbumsFirst = () => settled().then(() => unlocked.value || loadAlbums())
let finishing = false
export async function finishInvites() {
  if (finishing || !unlocked.value) return 0
  finishing = true
  let done = 0
  try {
    const { albumInvites, finishInvite } = await import('../vault/albums')
    for (const row of (await albumInvites()).filter((each) => each.ready)) {
      if (!(await finishInvite(row).catch(() => false))) continue
      await nodeGrants(row.node).put(row.principal, { role: row.role, notify: true })
      toast.success(__('{0} set up Photos and can now open the album you shared.', [row.name]))
      done++
    }
  } catch {
    return done
  } finally {
    finishing = false
  }
  return done
}
async function renewKeys() {
  const { renewAlbumKeys } = await import('../vault/albums')
  await renewAlbumKeys(albums.value.filter((album) => album.encrypted && !window.location.pathname.includes(album.name)))
}
watch(unlocked, (ready) => {
  if (ready) setTimeout(() => void finishInvites(), 4000)
  if (ready) void loadAlbums().then(renewKeys).catch(() => {})
  else for (const album of [...albums.value, ...sharedAlbums.value]) {
    if (album.encrypted) album.title = __('Locked album')
  }
})

const deleting = new Map<string, boolean>()
window.addEventListener('pagehide', () => {
  for (const [album, trashPhotos] of deleting) deleteAlbumOnLeave(album, trashPhotos)
  deleting.clear()
})
export function deleteAlbumWithUndo(album: Album, trashPhotos: boolean) {
  deleting.set(album.name, trashPhotos)
  albums.value = albums.value.filter((row) => row.name !== album.name)
  const finish = async () => {
    if (!deleting.delete(album.name)) return
    try {
      await deleteAlbum(album.name, trashPhotos)
    } catch (error) {
      toast.error(errorText(error) || __('Could not delete {0}. Try again.', [album.title]))
    }
    loadAlbums().catch(() => {})
  }
  toast.success(trashPhotos ? __('Album deleted and photos moved to trash') : __('Album deleted'), {
    duration: 8000,
    onAutoClose: finish,
    onDismiss: finish,
    action: {
      label: __('Undo'),
      onClick: () => {
        if (!deleting.delete(album.name)) return
        loadAlbums().catch(() => {})
        toast.success(__('{0} is back', [album.title]))
      },
    },
  })
}
export const albumPicker = reactive<{ open: boolean; files: string[]; create: boolean; encrypted: boolean }>({
  open: false,
  files: [],
  create: false,
  encrypted: false,
})
export function pickAlbumFor(files: string[], create = false, encrypted = false) {
  albumPicker.encrypted = encrypted
  albumPicker.files = files
  albumPicker.create = create
  albumPicker.open = true
}
