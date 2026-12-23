import { toast } from 'frappe-ui'
import { readString, writeString } from '@/utils/localStorage'
import { type Photo, setArchived } from '../resources/photos'
import { deleteForever, restoreNodes, setFavourite, trashNodes } from '../resources/drive'
import { originalFile, saveOriginal } from '../vault/media'
import { ZIP_LIMIT, zipFiles } from '../zip'
import { downloadUrl } from '../resources/media'
import { setHidden } from '../resources/hidden'
import { undoMerge } from '../resources/people'
import { exportFiles } from '../resources/export'
import { startExport } from './imports'
import { type FeedHandle, activeFeed } from './feed'
import { lightbox, openLightbox } from './viewer'
import { selection } from './selection'
import { notifyUploaded } from './uploads'

export async function toggleFavourite(photos: Photo[], value?: boolean, announce = false) {
  const target = value ?? !photos.every((photo) => photo.is_favourite)
  const changed = photos.filter((photo) => Boolean(photo.is_favourite) !== target)
  const names = changed.map((photo) => photo.name)
  if (!(await attempt(() => setFavourite(names, target), __('Could not update favourites. Try again.'))))
    return false
  changed.forEach((photo) => (photo.is_favourite = target ? photo.name : null))
  const feed = activeFeed.value
  const listed = !lightbox.open && feed?.feed.method === 'favourites'
  if (!target && listed) feed?.remove(names)
  if (!announce) return
  const added = (count: number) => countLabel('Added to favourites', '{0} items added to favourites', count)
  const removed = (count: number) =>
    countLabel('Removed from favourites', '{0} items removed from favourites', count)
  toast.success((target ? added : removed)(names.length), {
    id: UNDO_TOAST,
    duration: 8000,
    action: {
      label: __('Undo'),
      onClick: async () => {
        toast.dismiss(UNDO_TOAST)
        if ((await toggleFavourite(changed, !target)) === false) return
        if (listed) feed?.refresh()
        toast.success((target ? removed : added)(names.length))
      },
    },
  })
}
function dropFromFeed(names: string[]) {
  activeFeed.value?.remove(names)
  names.forEach((name) => selection.delete(name))
}
export const countLabel = (one: string, many: string, count: number) =>
  count === 1 ? __(one) : __(many, [count])
const UNDO_TOAST = 'photos-undo'
interface Removal {
  key: string
  feed: FeedHandle | null
  names: string[]
  steps: { row: Photo; index: number }[][]
  viewing: boolean
  undone?: boolean
}
let lastRemoval: Removal | null = null

function removeWithUndo(
  key: string,
  names: string[],
  label: (count: number) => string,
  revert: (names: string[]) => Promise<unknown>,
  reverted: (count: number) => string,
) {
  const feed = activeFeed.value
  const wanted = new Set(names)
  const step = (feed?.feed.rows ?? []).flatMap((row, index) => (wanted.has(row.name) ? [{ row, index }] : []))
  dropFromFeed(names)
  notifyUploaded()
  if (lastRemoval?.key === key && lastRemoval.feed === feed && lastRemoval.viewing && lightbox.open) {
    lastRemoval.names.push(...names)
    lastRemoval.steps.push(step)
  } else lastRemoval = { key, feed, names: [...names], steps: [step], viewing: lightbox.open }
  const removal = lastRemoval
  const forget = () => lastRemoval === removal && (lastRemoval = null)
  toast.success(label(removal.names.length), {
    id: UNDO_TOAST,
    duration: 8000,
    onAutoClose: forget,
    onDismiss: forget,
    action: {
      label: __('Undo'),
      onClick: async () => {
        if (removal.undone) return
        removal.undone = true
        forget()
        toast.dismiss(UNDO_TOAST)
        if (!(await attempt(() => revert(removal.names), __('Could not undo. Try again.')))) return
        putBack(removal)
        notifyUploaded()
        const last = removal.names[removal.names.length - 1]
        if (removal.viewing && removal.feed) openLightbox(removal.feed, last)
        toast.success(reverted(removal.names.length))
      },
    },
  })
}
function putBack(removal: Removal) {
  const rows = removal.feed?.feed.rows
  if (!rows) return
  for (const step of [...removal.steps].reverse()) {
    for (const { row, index } of step) rows.splice(Math.min(index, rows.length), 0, row)
  }
}
export function mergedToast(token: string | undefined, afterUndo: () => unknown) {
  toast.success(__('Merged'), {
    id: UNDO_TOAST,
    duration: 10000,
    action: token
      ? {
          label: __('Undo'),
          onClick: async () => {
            toast.dismiss(UNDO_TOAST)
            await undoMerge(token)
            await afterUndo()
            toast.success(__('Merge undone'))
          },
        }
      : undefined,
  })
}
async function attempt(work: () => Promise<unknown>, message: string) {
  try {
    await work()
    return true
  } catch {
    toast.error(message)
    return false
  }
}
export async function trash(names: string[]) {
  if (!(await attempt(() => trashNodes(names), __('Could not move to trash. Try again.')))) return false
  removeWithUndo(
    'trash',
    names,
    (count) => countLabel('Moved to trash', '{0} items moved to trash', count),
    restoreNodes,
    (count) => countLabel('Restored', '{0} items restored', count),
  )
}
export async function restore(names: string[]) {
  if (!(await attempt(() => restoreNodes(names), __('Could not restore. Try again.')))) return false
  dropFromFeed(names)
  notifyUploaded()
  toast.success(countLabel('Restored', '{0} items restored', names.length))
}
export async function removeForever(names: string[]) {
  if (!(await attempt(() => deleteForever(names), __('Could not delete. Try again.')))) return false
  dropFromFeed(names)
  toast.success(countLabel('Deleted forever', '{0} items deleted forever', names.length))
}
const backLabel = (count: number) => countLabel('Moved back to photos', '{0} items moved back to photos', count)
const archivedLabel = (count: number) => countLabel('Archived', '{0} items archived', count)
const hiddenLabel = (count: number) => countLabel('Hidden', '{0} items hidden', count)
export async function archive(names: string[], value = true) {
  if (!(await attempt(() => setArchived(names, value), __('Could not update. Try again.')))) return false
  removeWithUndo(
    `archive:${value}`,
    names,
    value ? archivedLabel : backLabel,
    (all) => setArchived(all, !value),
    value ? backLabel : archivedLabel,
  )
}
const HIDE_TIP = 'photos-hide-tip'
export async function hide(names: string[], value = true) {
  if (!(await attempt(() => setHidden(names, value), __('Could not update. Try again.')))) return false
  const tip = value && !readString(HIDE_TIP)
  if (tip) writeString(HIDE_TIP, '1')
  removeWithUndo(
    `hide:${value}`,
    names,
    (count) =>
      tip
        ? __('Hidden. To see it again, open Hidden and unlock it with the password you sign in with or a code we email you.')
        : (value ? hiddenLabel : backLabel)(count),
    (all) => setHidden(all, !value),
    value ? backLabel : hiddenLabel,
  )
}
export const downloadLabel = () => (import.meta.env.VITE_NATIVE ? __('Save to phone') : __('Download'))
async function saveZip(files: { name: string; blob: Blob }[], name: string) {
  const link = document.createElement('a')
  link.href = URL.createObjectURL(await zipFiles(files))
  link.download = name
  link.click()
  setTimeout(() => URL.revokeObjectURL(link.href), 60000)
}

async function downloadZip(photos: Photo[], title: string) {
  toast.info(__('Preparing {0} items. Keep this tab open.', [photos.length]))
  let files: { name: string; blob: Blob }[] = []
  let size = 0
  let part = 0
  for (const photo of photos) {
    const file = await originalFile(photo)
    if (files.length && (size + file.blob.size > ZIP_LIMIT || files.length >= 60000)) {
      await saveZip(files, `${title} ${++part}.zip`)
      files = []
      size = 0
    }
    files.push(file)
    size += file.blob.size
  }
  await saveZip(files, part ? `${title} ${part + 1}.zip` : `${title}.zip`)
  toast.success(__('{0} items saved as a zip file', [photos.length]))
}

export const download = async (photos: Photo[], title = __('Photos')): Promise<void> => {
  if (photos.some(photo => photo.encrypted)) {
    try {
      if (!import.meta.env.VITE_NATIVE && photos.length > 1 && photos.every((photo) => photo.encrypted))
        return await downloadZip(photos, title)
      for (const photo of photos) {
        if (photo.encrypted) await saveOriginal(photo)
        else await download([photo])
      }
    } catch {
      toast.error(__('Could not verify or save the original.'))
    }
    return
  }
  if (!import.meta.env.VITE_NATIVE) {
    if (photos.length === 1) {
      toast.success(__('Downloading {0}. Your browser shows the progress.', [photos[0].file_name]))
      return window.location.assign(downloadUrl(photos[0].name, photos[0].album))
    }
    await startExport(() =>
      exportFiles(
        photos.map((photo) => photo.name),
        photos[0]?.album,
      ),
    )
    return
  }
  const { saveFiles } = await import('../native/save')
  await saveFiles(
    photos.map((photo) => ({ url: downloadUrl(photo.name, photo.album), name: photo.file_name })),
  )
}
