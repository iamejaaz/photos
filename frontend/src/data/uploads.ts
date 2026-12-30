import { reactive, watch } from 'vue'
import { toast } from 'frappe-ui'
import { addToAlbum, albumAccount, getAlbumFiles, requireAlbumUpload } from '../resources/albums'
import { enrolled, currentKey, requestUnlock, vaultCall } from '../vault/session'
import { encryptedName, isHeic, labelled, supportedMime } from '../vault/crypto'
import { getUploadFolder } from '../resources/photos'
import { indexed, pause, uploadFile, uploadLegacyFile, verifyUpload } from '../resources/drive'

export type UploadStatus = 'waiting' | 'uploading' | 'done' | 'failed' | 'skipped' | 'cancelled' | 'unsupported'
export interface UploadItem {
  name: string
  size: number
  status: UploadStatus
  error?: string
  final?: boolean
}
export const upload = reactive({
  active: false,
  preparing: false,
  offline: false,
  done: 0,
  total: 0,
  bytes: 0,
  totalBytes: 0,
  items: [] as UploadItem[],
  open: false,
})
const warnBeforeLeaving = (event: BeforeUnloadEvent) => event.preventDefault()
watch(
  () => upload.active,
  (active) => window[active ? 'addEventListener' : 'removeEventListener']('beforeunload', warnBeforeLeaving),
)
type UploadListener = (fresh: boolean, names: string[]) => void
const uploadListeners = new Set<UploadListener>()
export const notifyUploaded = (fresh = false, names: string[] = []) =>
  uploadListeners.forEach((fn) => fn(fresh, names))
export const onUploaded = (fn: UploadListener) => {
  uploadListeners.add(fn)
  return () => uploadListeners.delete(fn)
}
const REFRESH_MS = 2000
const RETRY_WAITS = [2000, 5000, 10000]
interface Task {
  album?: string
  account?: string
  uploadedNode?: string
  candidate?: string
  attempts?: number
  file: File
  item: UploadItem
  batch: Batch
}
interface Batch {
  into?: string
  known?: string[]
  names: string[]
  left: number
  finish: (names: string[]) => void
}
const queue: Task[] = []
const failedTasks: Task[] = []
const cancelledTasks: Task[] = []
const uploadedNames: string[] = []
async function knownUploads(files: File[]) {
  const key = currentKey()
  const known = new Map<number, string>()
  const seen = new Set<string>()
  for (let start = 0; start < files.length; start += 500) {
    const names: string[] = []
    for (const file of files.slice(start, start + 500)) names.push(await encryptedName(key, file))
    if (key !== currentKey()) throw new Error(__('Account changed'))
    const result = await vaultCall<string[]>('missing', { names })
    if (!Array.isArray(result) || result.some((name) => !names.includes(name))) throw new Error(__('Invalid backup response'))
    const missing = new Set(result)
    names.forEach((name, index) => {
      if (seen.has(name) || !missing.has(name)) known.set(start + index, name)
      seen.add(name)
    })
  }
  return known
}

let refreshed = 0
let running = false
let preparing = 0
let cancels = 0
let controller: AbortController | undefined
let wake: (() => void) | undefined

const online = () =>
  new Promise<void>((resolve) => {
    upload.offline = true
    wake = () => {
      window.removeEventListener('online', wake!)
      wake = undefined
      upload.offline = false
      resolve()
    }
    window.addEventListener('online', wake)
  })

export async function savePersonalCopy(file: File) {
  if (!(await requestUnlock())) return
  const name = await uploadFile(file, await getUploadFolder(), () => {})
  await indexed
  return name
}

export async function uploadToAlbum(files: File[], album: string) {
  const known: string[] = []
  return addUploaded(album, await uploadPhotos(files, undefined, known, album), known)
}

async function addUploaded(album: string, names: string[], known: string[]) {
  const all = [...names, ...known]
  if (!all.length) return 0
  try {
    await addToAlbum(album, all, true)
  } catch {
    toast.error(__('Saved to your photos, but not added to the album. Add them again.'))
    return 0
  }
  notifyUploaded(true, all)
  if (!names.length) toast.success(__('Already in your photos. Added to the album.'))
  return all.length
}

export async function uploadPhotos(files: File[], album?: string, known?: string[], into?: string): Promise<string[]> {
  if (album) {
    if (enrolled.value !== false) {
      toast.warning(__('Encrypted photos cannot be added to albums yet. Upload from Photos.'))
      return []
    }
    if (!window.confirm(__('Album uploads are unencrypted and readable on the server. Continue?'))) return []
  }
  if (enrolled.value !== false) files = files.map(labelled)
  const media = files.filter((file) => supportedMime(file.type))
  if (media.length !== files.length) {
    const rejected = files.filter((file) => !supportedMime(file.type))
    toast.warning(rejected.every((file) => isHeic(file.name)) ? heicError() : __('Unsupported files were not uploaded.'))
  }
  if (!media.length || (!album && !(await requestUnlock()))) return []
  if (!upload.active) {
    Object.assign(upload, { active: true, done: 0, total: 0, bytes: 0, totalBytes: 0, items: [] })
    failedTasks.length = 0
    cancelledTasks.length = 0
    uploadedNames.length = 0
  }
  upload.open = true
  preparing++
  upload.preparing = !running
  const items = media.map((file) => reactive<UploadItem>({ name: file.name, size: file.size, status: 'waiting' }))
  upload.items.push(
    ...items,
    ...files
      .filter((file) => !media.includes(file))
      .map((file) => ({ name: file.name, size: file.size, status: 'unsupported' as const, error: isHeic(file.name) ? heicError() : undefined })),
  )
  upload.total += media.length
  const started = cancels
  const existing = album ? undefined : await knownUploads(media).catch(() => new Map<number, string>())
  const stopped = started !== cancels
  const account = album ? albumAccount() : undefined
  const fresh = media.map((file, index) => ({ file, item: items[index], album, account, candidate: existing?.get(index) }))
  const tasks = stopped ? [] : fresh
  if (stopped)
    for (const task of fresh) {
      task.item.status = 'cancelled'
      cancelledTasks.push({ ...task, batch: { into, names: [], left: 0, finish: () => {} } })
    }
  upload.totalBytes += tasks.reduce((sum, { file }) => sum + file.size, 0)
  preparing--
  const done = new Promise<string[]>((resolve) => {
    const batch: Batch = { into, names: [], known, left: tasks.length, finish: resolve }
    queue.push(...tasks.map((task) => ({ ...task, batch })))
    if (!tasks.length) resolve([])
  })
  if (!running && queue.length) run()
  else if (!running && !preparing) finish()
  return done
}

async function run() {
  running = true
  upload.preparing = false
  refreshed = 0
  try {
    let folder: string | undefined
    let task: Task | undefined
    while ((task = queue.shift())) {
      const { file, item, batch } = task
      const before = upload.bytes
      const { signal } = (controller = new AbortController())
      item.status = 'uploading'
      try {
        const stored = task.candidate && (await verifyUpload(file, task.candidate, signal))
        if (stored) {
          item.status = 'skipped'
          batch.known?.push(stored)
          upload.totalBytes -= file.size
        } else {
          folder ??= await getUploadFolder()
          const progress = (loaded: number) => (upload.bytes = before + loaded)
          let name: string
          if (task.album) {
            if (task.account !== albumAccount()) throw new Error(__('Account changed'))
            await requireAlbumUpload(task.album, 'write')
            // A failed album insert must not resend an already stored original on retry.
            task.uploadedNode ??= await uploadLegacyFile(file, folder, progress, signal)
            name = task.uploadedNode
            if (task.account !== albumAccount()) throw new Error(__('Account changed'))
            const added = await addToAlbum(task.album, [name])
            if (!added && !(await getAlbumFiles(task.album)).includes(name))
              throw new Error(__('Could not add photo to album.'))
            if (task.account !== albumAccount()) throw new Error(__('Account changed'))
          } else {
            name = await uploadFile(file, folder, progress, signal)
          }
          batch.names.push(name)
          uploadedNames.push(name)
          item.status = 'done'
          upload.bytes = before + file.size
        }
      } catch (error) {
        upload.bytes = before
        if (!signal.aborted && !navigator.onLine) {
          item.status = 'waiting'
          queue.unshift(task)
          await online()
          continue
        }
        const attempts = task.attempts ?? 0
        if (
          !signal.aborted &&
          (error as Error).message === __('Upload failed. Try again.') &&
          attempts < RETRY_WAITS.length
        ) {
          item.status = 'waiting'
          task.attempts = attempts + 1
          await pause(RETRY_WAITS[attempts], signal)
          if (!signal.aborted) {
            queue.unshift(task)
            continue
          }
        }
        if (signal.aborted) cancel(task)
        else fail(task, (error as Error).message)
      }
      if (item.status === 'done' || (!signal.aborted && item.status !== 'skipped')) upload.done++
      if (!--batch.left) batch.finish(batch.names)
      if (Date.now() - refreshed > REFRESH_MS) {
        refreshed = Date.now()
        notifyUploaded()
      }
    }
  } finally {
    for (const task of queue.splice(0)) {
      fail(task)
      upload.done++
      if (task.batch.left) (task.batch.finish(task.batch.names), (task.batch.left = 0))
    }
    running = false
    if (!preparing) finish()
  }
}

const DAMAGED = /could not be decoded|cannot decode the data|Invalid media|Unsupported media/i

const heicError = () => __('This HEIC photo could not be read.')

function plainError(error?: string, type = '') {
  if (!error) return __('Upload failed. Try again.')
  if (DAMAGED.test(error)) return isHeic(type) ? heicError() : __('This file is damaged and cannot be read.')
  if (error === 'Cannot decode this video') return __('This video could not be read.')
  if (/Failed to fetch|NetworkError|Load failed/i.test(error)) return __("You're offline. Try again.")
  if (/thumbnail|requested file/i.test(error)) return __('This file could not be read. Choose it again.')
  return error
}

function fail(task: Task, error?: string) {
  task.item.status = 'failed'
  task.item.error = plainError(error, task.file.type)
  task.item.final = Boolean(error && (DAMAGED.test(error) || error === 'Cannot decode this video'))
  upload.totalBytes -= task.file.size
  if (!task.item.final) failedTasks.push(task)
}

function cancel(task: Task) {
  task.item.status = 'cancelled'
  upload.totalBytes -= task.file.size
  cancelledTasks.push(task)
}

export function cancelUpload() {
  cancels++
  for (const task of queue.splice(0)) {
    cancel(task)
    if (!--task.batch.left) task.batch.finish(task.batch.names)
  }
  controller?.abort()
  wake?.()
}

export function retryUploads() {
  upload.done -= failedTasks.length
  const tasks = [...failedTasks.splice(0), ...cancelledTasks.splice(0)]
  if (!tasks.length) return
  const batches = new Map<string | undefined, Batch>()
  for (const task of tasks) {
    const { into } = task.batch
    if (!batches.has(into)) {
      const known: string[] = []
      batches.set(into, { into, known, names: [], left: 0, finish: (names) => into && void addUploaded(into, names, known) })
    }
    const batch = batches.get(into)!
    batch.left++
    Object.assign(task.item, { status: 'waiting', error: undefined })
    upload.totalBytes += task.file.size
    queue.push({ ...task, batch, attempts: 0 })
  }
  Object.assign(upload, { active: true, open: true })
  if (!running) run()
}

function finish() {
  upload.active = false
  upload.preparing = false
  notifyUploaded(
    upload.items.some((item) => item.status === 'done'),
    [...uploadedNames],
  )
}

export const MEDIA_TYPES = 'image/*,video/*,image/heic,image/heif,.heic,.heif,.cr2,.cr3,.nef,.arw,.dng,.raf,.orf,.rw2,.pef,.srw'

export function chooseFiles(accept: string, onPick: (files: File[]) => void) {
  const input = document.createElement('input')
  input.type = 'file'
  input.multiple = true
  input.accept = accept
  input.hidden = true
  input.onchange = () => {
    input.remove()
    if (input.files?.length) onPick([...input.files])
  }
  input.oncancel = () => input.remove()
  document.body.append(input)
  input.click()
}

export function pickAndUpload(album?: string) {
  chooseFiles(MEDIA_TYPES, (files) => uploadPhotos(files, album))
}
