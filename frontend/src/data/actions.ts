import { reactive, watch } from 'vue'
import { call, toast } from 'frappe-ui'
import { readString, writeString } from '@/utils/localStorage'
import { type Photo, dropFromGroups, setArchived } from '../resources/photos'
import { dropKept } from './kept'
import { deleteForever, restoreNodes, setFavourite, trashNodes } from '../resources/drive'
import { hydrate, originalFile, saveOriginal } from '../vault/media'
import { unlocked } from '../vault/session'
import { ZIP_LIMIT, type ZipFile, zipFiles } from '../zip'
import { downloadUrl } from '../resources/media'
import { HIDDEN_PHOTOS, hiddenState, setHidden } from '../resources/hidden'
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
  dropKept(names)
  void dropFromGroups(names).catch(() => {})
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
  const shown = new Set(rows.map((row) => row.name))
  for (const step of [...removal.steps].reverse()) {
    for (const { row, index } of step) if (!shown.has(row.name)) rows.splice(Math.min(index, rows.length), 0, row)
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
        ? __('Moved to Hidden. Unlock Hidden to view.')
        : (value ? hiddenLabel : backLabel)(count),
    (all) => setHidden(all, !value),
    value ? backLabel : hiddenLabel,
  )
}
export const downloadLabel = () => (import.meta.env.VITE_NATIVE ? __('Save to phone') : __('Download'))
async function saveZip(files: ZipFile[], name: string) {
  const link = document.createElement('a')
  link.href = URL.createObjectURL(await zipFiles(files))
  link.download = name
  link.click()
  setTimeout(() => URL.revokeObjectURL(link.href), 60000)
}

type Library = { progress: (done: number) => void; signal: AbortSignal; hidden: Set<string> }

async function hiddenClosed(photo: Photo, { hidden }: Library) {
  if (!hidden.has(photo.name)) return false
  if ((await hiddenState().catch(() => null))?.unlocked !== false) {
    hidden.delete(photo.name)
    return false
  }
  toast.warning(
    hidden.size === 1
      ? __('1 hidden photo was not saved because Hidden locked. Unlock it and download again.')
      : __('{0} hidden photos were not saved because Hidden locked. Unlock it and download again.', [hidden.size]),
    { duration: Infinity, closeButton: true },
  )
  return true
}

async function downloadZip(photos: Photo[], title: string, library?: Library) {
  if (!library) toast.info(__('Preparing {0} items. Keep this tab open.', [photos.length]))
  const limit = library ? LIBRARY_PART : ZIP_LIMIT
  let files: ZipFile[] = []
  let size = 0
  let part = 0
  let missed = 0
  let clipsMissed = 0
  let left = 0
  const flush = async () => {
    await saveZip(files, `${title} ${++part}.zip`)
    files = []
    size = 0
  }
  for (let at = 0; at < photos.length; at += LIBRARY_CHUNK) {
    const chunk = photos.slice(at, at + LIBRARY_CHUNK).filter((photo) => !left || !library?.hidden.has(photo.name))
    const scope = new AbortController()
    try {
      if (library) await hydrate(chunk, scope.signal, () => true)
      for (const photo of chunk) {
        if (library?.signal.aborted) throw new DOMException('Cancelled', 'AbortError')
        if (left && library?.hidden.has(photo.name)) continue
        let file
        try {
          file = await originalFile(photo)
        } catch (error) {
          if (!library || library.signal.aborted) throw error
          if (await hiddenClosed(photo, library)) {
            left = library.hidden.size
            if (files.length) await flush()
          } else missed++
          continue
        }
        library?.hidden.delete(photo.name)
        if (file.clipMissed) clipsMissed++
        const bytes = file.blob.size + (file.clip?.size ?? 0)
        if (files.length && (size + bytes > limit || files.length >= 30000)) await flush()
        files.push(file)
        size += bytes
      }
    } finally {
      scope.abort()
    }
    library?.progress(Math.min(at + LIBRARY_CHUNK, photos.length))
  }
  if (part && files.length) await flush()
  else if (files.length) await saveZip(files, `${title}.zip`)
  const saved = photos.length - left
  if (missed) toast.warning(countLabel('1 item could not be opened and is not in the download', '{0} items could not be opened and are not in the download', missed))
  else if (saved)
    toast.success(part > 1 ? __('{0} items saved in {1} zip files', [saved, part]) : __('{0} items saved as a zip file', [saved]))
  if (clipsMissed)
    toast.warning(countLabel('1 motion clip could not be opened and is not in the download', '{0} motion clips could not be opened and are not in the download', clipsMissed))
}

const LIBRARY_PART = 1024 ** 3
const LIBRARY_CHUNK = 60

export const libraryDownload = reactive({ running: false, done: 0, total: 0 })
let libraryJob: AbortController | undefined
const warnBeforeLeaving = (event: BeforeUnloadEvent) => event.preventDefault()

export const stopLibraryDownload = () => libraryJob?.abort()
watch(unlocked, (open) => open || stopLibraryDownload(), { flush: 'sync' })

export async function startLibraryDownload() {
  if (libraryDownload.running) return
  const { signal } = (libraryJob = new AbortController())
  Object.assign(libraryDownload, { running: true, done: 0, total: 0 })
  window.addEventListener('beforeunload', warnBeforeLeaving)
  try {
    await downloadLibrary((done, total) => Object.assign(libraryDownload, { done, total }), signal)
  } catch {
    if (!signal.aborted || !unlocked.value) toast.error(__('Could not finish the download. Try again.'))
  } finally {
    libraryDownload.running = false
    window.removeEventListener('beforeunload', warnBeforeLeaving)
  }
}

async function downloadLibrary(progress: (done: number, total: number) => void, signal: AbortSignal) {
  const photos: Photo[] = []
  const hidden = new Set<string>()
  const sources: { method: string; args: object }[] = [{ method: 'photos.api.photos.timeline', args: { local_search: 1 } }]
  if ((await hiddenState().catch(() => null))?.unlocked) sources.unshift({ method: HIDDEN_PHOTOS, args: {} })
  for (const { method, args } of sources)
    for (let start = 0, more = true; more; ) {
      const page = (await call(method, { ...args, start, limit: 2000, encrypted: 1 })) as {
        rows: (Photo & { own?: number })[]; has_next: boolean; next_start: number
      }
      const rows = page.rows.filter((row) => row.encrypted && row.own)
      photos.push(...rows)
      if (method === HIDDEN_PHOTOS) rows.forEach((row) => hidden.add(row.name))
      more = page.has_next
      start = page.next_start
    }
  if (!photos.length) return toast.info(__('You have no encrypted photos to download'))
  progress(0, photos.length)
  const library = { progress: (done: number) => progress(done, photos.length), signal, hidden }
  if (import.meta.env.VITE_NATIVE) await saveToPhone(photos, library)
  else await downloadZip(photos, __('Photos library'), library)
}

async function saveToPhone(photos: Photo[], library: Library) {
  let missed = 0
  let left = 0
  for (let at = 0; at < photos.length; at += LIBRARY_CHUNK) {
    const chunk = photos.slice(at, at + LIBRARY_CHUNK).filter((photo) => !left || !library.hidden.has(photo.name))
    const scope = new AbortController()
    try {
      await hydrate(chunk, scope.signal, () => true)
      for (const [index, photo] of chunk.entries()) {
        if (library.signal.aborted) throw new DOMException('Cancelled', 'AbortError')
        if (left && library.hidden.has(photo.name)) continue
        try {
          await saveOriginal(photo)
          library.hidden.delete(photo.name)
        } catch (error) {
          if (library.signal.aborted) throw error
          if (await hiddenClosed(photo, library)) left = library.hidden.size
          else missed++
        }
        library.progress(at + index + 1)
      }
    } finally {
      scope.abort()
    }
  }
  savedToPhone(photos.length - left, missed)
}

function savedToPhone(total: number, missed: number) {
  if (missed) toast.warning(__('{0} items could not be saved to your phone', [missed]))
  else if (total) toast.success(total === 1 ? __('Saved to your phone') : __('{0} items saved to your phone', [total]))
}

let savingEncrypted = false
async function saveEncrypted(photos: Photo[]) {
  savingEncrypted = true
  const progress = toast.loading(__('Saving to your phone'), { duration: Infinity })
  let missed = 0
  try {
    const { savingText } = await import('../native/save')
    for (const [index, photo] of photos.entries()) {
      toast.loading(savingText(index + 1, photos.length, -1), { id: progress, duration: Infinity })
      await saveOriginal(photo).catch(() => missed++)
    }
  } finally {
    savingEncrypted = false
    toast.dismiss(progress)
  }
  if (missed && photos.length === 1) toast.error(__('Could not verify or save the original.'))
  else savedToPhone(photos.length, missed)
}

export const download = async (photos: Photo[], title = __('Photos')): Promise<void> => {
  if (photos.some(photo => photo.encrypted)) {
    try {
      if (!import.meta.env.VITE_NATIVE && photos.length > 1 && photos.every((photo) => photo.encrypted))
        return await downloadZip(photos, title)
      if (import.meta.env.VITE_NATIVE) {
        if (savingEncrypted) return void toast.info(__('Wait for the current save to finish.'))
        await saveEncrypted(photos.filter((photo) => photo.encrypted))
        const plain = photos.filter((photo) => !photo.encrypted)
        return plain.length ? await download(plain) : undefined
      }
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
      toast.success(__('Download started'))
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
