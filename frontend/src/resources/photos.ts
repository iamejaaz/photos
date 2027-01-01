import { ref, watch } from 'vue'
import { hold, hydrate, hydrateSaved, isOpened, isWaiting } from '../vault/media'
import type { IndexRow, SavedIndex, readIndex } from '../vault/albums'
import type { People } from '../vault/faces'
import { unlocked, checkEnrollment } from '../vault/session'
import { call, frappeRequest } from 'frappe-ui'
import { keepRows, keptRows } from '../data/kept'
import { siteOrigin } from '../native/site'
import { within } from '../native/offline'

export interface Photo {
  album_key?: string
  encrypted?: number
  place?: string | null
  description?: string
  people?: string[]
  search_terms?: string[]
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
  turn?: number
  camera: string | null
  latitude: number | null
  longitude: number | null
  is_favourite: string | null
  owner: string
  added_by?: string
  likes?: number
  liked?: boolean
  write?: number
  mine?: number
  own?: number
  owner_full_name?: string | null
  owner_image?: string | null
  album?: string
  added?: string
  trashed_on?: string
  download?: number
  added_by_name?: string | null
  live_video?: string | null
  space?: number
  motion_photo?: number
  screen?: number
  edited_from?: string | null
}
export interface Page {
  rows: Photo[]
  has_next: boolean
  next_start: number
  search_ranges?: Record<string, [string, string]>
  search_paused?: boolean
  rest?: Promise<Page>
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
const CHUNK = 12
export const FIRST_PAGE = 36
export const isVideo = (photo: Photo) => photo.mime_type?.startsWith('video/')
const personal = new Set([
  'timeline',
  'recently_added',
  'largest',
  'favourites',
  'archived',
  'trash',
  'folder_photos',
  'photos.api.hidden.hidden_photos',
])
const months = 'january february march april may june july august september october november december'.split(' ')
const stopWords = new Set('a an and at by for from in my near of on or our some the to with'.split(' '))

// Match the timeline's token and date syntax without sending private text to the server.
function localMatcher(query: string, ranges: Page['search_ranges'] = {}, names?: Map<string, string[]>) {
  const dates: [string, string][] = []
  const single = !/\s/.test(query)
  let text = query
  for (const [phrase, range] of Object.entries(ranges)) {
    if (!/^[a-z ]+$/.test(phrase)) continue
    const pattern = new RegExp(`\\b${phrase}\\b`, 'g')
    if (pattern.test(text)) {
      dates.push(range)
      text = text.replace(pattern, ' ')
    }
  }
  const tests: ((row: Photo) => boolean)[] = []
  const words = []
  for (const token of text.split(/\s+/).filter(Boolean)) {
    const month = token.length >= 3 ? months.findIndex((name) => name.startsWith(token)) : -1
    if (/^(19|20)\d\d$/.test(token)) tests.push((row) => row.taken?.slice(0, 4) === token)
    else if (month >= 0) tests.push((row) => Number(row.taken?.slice(5, 7)) === month + 1)
    else if (/^videos?$/.test(token)) tests.push(isVideo)
    else if (/^(photos?|images?)$/.test(token)) {
      if (single) tests.push((row) => !!row.mime_type?.startsWith('image/'))
    } else words.push(token)
  }
  const terms = words.filter((word) => !stopWords.has(word))
  if (!terms.length && !dates.length && !tests.length) terms.push(...words)
  return (row: Photo) => {
    if (row.metadata === 'unavailable' || !tests.every((test) => test(row))) return false
    const day = row.taken?.slice(0, 10)
    if (!dates.every(([first, last]) => day && day >= first && day <= last)) return false
    const fields = [row.file_name, row.description, row.taken, row.place, row.camera, row.mime_type, ...(row.search_terms || []), ...(names?.get(row.name) || [])]
    return terms.every((term) => fields.some((field) => field?.toLowerCase().includes(term)))
  }
}

async function searchKept(query: string, files?: string[], names?: Promise<Map<string, string[]> | undefined>) {
  const wanted = files && new Set(files)
  const rows = (await keptRows(true)).filter((row) => !wanted || wanted.has(row.name))
  await hydrateSaved(rows)
  const matches = localMatcher(query, undefined, names && (await within(names)))
  return rows.filter((row) => !isWaiting(row) && (!query || matches(row)))
}

export async function fetchPage(
  method: string,
  params: Record<string, unknown>,
  signal?: AbortSignal,
  show?: (rows: Photo[]) => void,
  ready?: Promise<unknown>,
  lazy = false,
  patient = false,
): Promise<Page> {
  if (method === 'photos.api.people.person_photos' && unlocked.value && (await getLocalPeople()).some((row) => row.person === params.person))
    method = 'timeline'
  const include = unlocked.value && personal.has(method.replace(PHOTOS + '.', ''))
  const target = method.includes('.') ? method : `${PHOTOS}.${method}`
  const args: Record<string, unknown> = { ...params }
  let group: Group | undefined
  if (include && target === PHOTOS + '.timeline' && (args.place || args.camera || args.thing || args.person)) {
    const find = async () => {
      const local = await localGroups()
      return (
        local?.people.find((row) => row.person === args.person) ??
        local?.places.find((row) => row.place === args.place) ??
        local?.things.find((row) => row.thing === args.thing) ??
        local?.cameras.find((row) => row.camera === args.camera)
      )
    }
    group = await find()
    if (!group && args.person && refreshing) {
      await refreshing
      group = await find()
    }
    if (group) args.files = group.files
    else if (args.person) return { rows: [], has_next: false, next_start: 0 } as unknown as Page
    delete args.person
  }
  const query =
    target === PHOTOS + '.timeline'
      ? String(args.search || '')
          .trim()
          .toLowerCase()
      : ''
  // Only a confirmed legacy account may send free text to server search.
  const local = query && (include || (await checkEnrollment()) !== false)
  if (local) {
    delete args.search
    args.local_search = 1
    args.limit = Math.min(Number(args.limit) || 120, 120)
  }
  if (include) args.encrypted = 1
  const year = local && Number(query.split(/\s+/).find((token) => /^(19|20)\d\d$/.test(token)))
  if (year && !args.start) args.start = (await within(countAfter(year).catch(() => 0))) ?? 0
  const names = local && include ? namesByPhoto().catch(() => undefined) : undefined
  let scanned = 0
  for (;;) {
    if (signal?.aborted) throw new DOMException('Cancelled', 'AbortError')
    const answer = frappeRequest<Page>({ url: target, method: 'POST', params: args, signal })
    if (!patient && include && !params.start && (local || group)) {
      const first = await within(answer.catch(() => undefined))
      const saved = first ? undefined : await searchKept(local ? query : '', group?.files, names)
      if (signal?.aborted) throw new DOMException('Cancelled', 'AbortError')
      if (saved?.length) {
        const rest = answer.then(() => fetchPage(method, params, signal, show, ready, lazy, true))
        rest.catch(() => {})
        return { rows: saved, has_next: false, next_start: 0, rest }
      }
    }
    const page = await answer
    await ready
    if (signal?.aborted) throw new DOMException('Cancelled', 'AbortError')
    if (include && method === 'timeline' && Object.keys(params).every((key) => key === 'start' || key === 'limit'))
      keepRows(page.rows, Number(args.start || 0), page.has_next)
    const matches = local ? localMatcher(query, page.search_ranges, await names) : undefined
    const album = target === 'photos.api.albums.album_photos' ? String(args.album) : undefined
    const now = lazy && include
      ? page.rows.filter((row, at) => !row.encrypted || isOpened(row) || (!args.start && at < FIRST_PAGE))
      : page.rows
    if (now.length < page.rows.length) {
      const names = new Set(now.map((row) => row.name))
      hold(page.rows.filter((row) => !names.has(row.name)))
    }
    if (album || include || (target === 'photos.api.albums.album_candidates' && args.encrypted)) {
      if (show && !matches) {
        const chunks = Array.from({ length: Math.ceil(now.length / CHUNK) }, (_, i) =>
          now.slice(i * CHUNK, (i + 1) * CHUNK),
        )
        const jobs = chunks.map((chunk) => hydrate(chunk, signal, undefined, album))
        void Promise.allSettled(jobs)
        for (const job of jobs) show(await job)
      } else await hydrate(now, signal, matches, album)
    }
    if (!matches) return page
    scanned += page.rows.length
    const oldest = page.rows.at(-1)?.taken
    if (year && oldest && oldest < `${year - 1}-12`) page.has_next = false
    page.rows = page.rows.filter(matches)
    for (const row of page.rows) delete row.search_terms
    delete page.total
    if (page.rows.length || !page.has_next) return page
    if (page.next_start <= Number(args.start || 0)) throw new Error(__('Invalid pagination'))
    if (scanned >= 120) {
      page.search_paused = true
      page.has_next = false
      return page
    }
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
export const getMemories = () => call(`${PHOTOS}.memories`, { encrypted: Number(unlocked.value) }) as Promise<Memory[]>
export const markMemoriesSeen = (files: string[]) => call(`${PHOTOS}.mark_memories_seen`, { files })
type Group = { count: number; cover: string; files: string[] }
export type LocalPerson = Group & { person: string; person_name: string | null; hidden: number; box: number[]; cover_thumb?: string }
type Groups = Awaited<ReturnType<typeof buildGroups>>
export const localVersion = ref(0)
let groups: { at: number; result: Promise<Groups> } | undefined
let index: SavedIndex | undefined
watch(unlocked, () => ((groups = index = peopleUsed = lastExplore = undefined), coverRows.clear()), { flush: 'sync' })

function faceCrop(url: string, [x, y, width, height]: number[]) {
  return new Promise<string | undefined>((resolve) => {
    const image = new Image()
    image.onerror = () => resolve(undefined)
    image.onload = () => {
      const side = Math.max(width * image.width, height * image.height) * 1.6
      const left = Math.max(0, (x + width / 2) * image.width - side / 2)
      const top = Math.max(0, (y + height / 2) * image.height - side / 2)
      const canvas = document.createElement('canvas')
      canvas.width = canvas.height = 192
      canvas.getContext('2d')!.drawImage(
        image, left, top, Math.min(image.width - left, side), Math.min(image.height - top, side), 0, 0, 192, 192,
      )
      resolve(canvas.toDataURL('image/jpeg', 0.85))
    }
    image.src = url
  })
}

const coverRows = new Map<string, Photo>()
let peopleUsed: People | undefined

async function readCovers(names: string[]) {
  const missing = names.filter((name) => !coverRows.has(name))
  if (missing.length) {
    const page = await frappeRequest<Page>({
      url: PHOTOS + '.timeline', method: 'POST', params: { files: missing, limit: missing.length, encrypted: 1 },
    }).catch(() => undefined)
    page?.rows.forEach((row) => coverRows.set(row.name, row))
  }
  return names.flatMap((name) => coverRows.get(name) ?? [])
}

async function buildGroups(entries: Awaited<ReturnType<typeof readIndex>>) {
  const { localSource } = await import('../vault/media')
  const { findPerson, openPeople } = await import('../vault/faces')
  const saved = (peopleUsed = await within(openPeople().catch(() => undefined)))
  const seen = new Set(saved?.seen)
  const covers = new Map<string, { name: string; file_name: string; modified?: string; encrypted: number }>()
  const add = <T extends Group>(map: Map<string, T>, key: string, make: () => T, entry: (typeof entries)[number]) => {
    let group = map.get(key)
    if (!group) {
      map.set(key, (group = make()))
      covers.set(entry.name, { name: entry.name, file_name: entry.title, modified: entry.modified, encrypted: 1 })
    }
    if (group.files[group.files.length - 1] === entry.name) return group
    group.count++
    group.files.push(entry.name)
    return group
  }
  const places = new Map<string, Place & Group>(), things = new Map<string, { thing: string } & Group>()
  const cameras = new Map<string, { camera: string } & Group>(), people = new Map<string, LocalPerson>()
  for (const entry of entries) {
    const cover = entry.name
    const base = () => ({ count: 0, cover, files: [] })
    if (entry.latitude || entry.longitude)
      add(places, entry.place || `${entry.latitude!.toFixed(1)},${entry.longitude!.toFixed(1)}`, () => ({
        ...base(), place: entry.place ?? null, latitude: entry.latitude ?? 0, longitude: entry.longitude ?? 0,
      }), entry)
    for (const thing of entry.things?.split(', ') ?? []) add(things, thing, () => ({ ...base(), thing }), entry)
    if (entry.camera) add(cameras, entry.camera, () => ({ ...base(), camera: entry.camera! }), entry)
    for (const face of seen.has(entry.name) ? [] : entry.faces ?? []) {
      const known = saved && findPerson(saved, face.p)
      if (known?.not.includes(entry.name)) continue
      const person = add(people, known?.id ?? face.p, () => ({
        ...base(), person: known?.id ?? face.p, person_name: known ? known.name : face.n ?? null,
        hidden: (known ? known.hidden : face.h) ? 1 : 0, box: face.b,
      }), entry)
      if (person.cover === cover && face.b[2] * face.b[3] > person.box[2] * person.box[3]) person.box = face.b
    }
  }
  for (const row of saved?.people ?? []) {
    if (!row.faces.length) continue
    const [file, ...box] = row.faces.find(([name]) => name === row.cover) ??
      row.faces.reduce((best, face) => (face[3] * face[4] > best[3] * best[4] ? face : best))
    const files = [...new Set([...row.faces.map(([name]) => name).reverse(), ...(people.get(row.id)?.files ?? [])])]
    people.set(row.id, { person: row.id, person_name: row.name, hidden: row.hidden, box, cover: file, files, count: files.length })
  }
  const faceCovers = saved
    ? (await within(readCovers([...people.values()].filter((row) => row.person_name || row.count >= 3).map((row) => row.cover)))) ?? []
    : []
  const shown = [...covers.values(), ...faceCovers] as Photo[]
  await hydrateSaved(shown)
  const known = [...people.values()].filter((person) => person.person_name || person.count >= 3)
  const cropFaces = () => Promise.all(known.map(async (person) => {
    const url = person.cover_thumb ? undefined : localSource(person.cover, true)
    if (url) person.cover_thumb = await faceCrop(url, person.box)
  }))
  const missing = shown.filter(isWaiting)
  const loading = hydrate(missing).then(() => true)
  if (!(await within(loading)))
    void loading
      .then(cropFaces)
      .then(() => void (missing.some((row) => row.metadata === 'encrypted') && localVersion.value++), () => {})
  await cropFaces()
  const sorted = <T extends Group>(map: Map<string, T>) => [...map.values()].sort((a, b) => b.count - a.count)
  return { places: sorted(places), things: sorted(things), cameras: sorted(cameras), people: sorted(people) }
}

async function readGroups(before?: Promise<Groups>): Promise<Groups> {
  const { privateCall } = await import('../vault/transport')
  const { readIndex, saveIndex } = await import('../vault/albums')
  const { currentKey } = await import('../vault/session')
  const master = currentKey()
  const from = index
  const answer = await privateCall<IndexRow[] | { digest: string; rows: IndexRow[] | null }>(
    'photos.api.vault.index', { edits: 1, known: (before && index?.digest) ?? '' },
  )
  const { digest, rows } = Array.isArray(answer) ? { digest: '', rows: answer } : answer
  const { openPeople } = await import('../vault/faces')
  const saved = await openPeople(true).catch(() => peopleUsed)
  if (!rows) {
    const { previewOf } = await import('../vault/media')
    const last = await before!
    const complete = [last.places, last.things, last.cameras, last.people].flat().every((group) => previewOf(group.cover))
    return complete && saved === peopleUsed ? last : buildGroups(await readIndex(master, index!.rows, index!.read))
  }
  const read = index?.read ?? {}
  const entries = await readIndex(master, rows, read)
  const names = new Set(rows.map(([name]) => name))
  for (const name of Object.keys(read)) if (!names.has(name)) delete read[name]
  if (index === from) {
    index = { digest, rows, read }
    void saveIndex(master, index).catch(() => {})
  }
  return buildGroups(entries)
}

async function openGroups(): Promise<Groups> {
  const { readIndex, savedIndex } = await import('../vault/albums')
  const { currentKey } = await import('../vault/session')
  const master = currentKey()
  const saved = await savedIndex(master)
  if (!saved) {
    const result = await readGroups()
    if (groups) groups.at = Date.now()
    return result
  }
  index = saved
  return buildGroups(await readIndex(master, saved.rows, saved.read))
}

let refreshing: Promise<void> | undefined
function refreshGroups() {
  const current = groups
  if (refreshing || !current) return
  refreshing = (async () => {
    const before = await current.result
    if (Date.now() - current.at <= 5000) return
    const result = await readGroups(current.result)
    if (groups !== current) return
    groups = { at: Date.now(), result: Promise.resolve(result) }
    if (result !== before) localVersion.value++
  })().catch(() => {}).finally(() => (refreshing = undefined))
}

const localGroups = () => {
  if (!unlocked.value) return Promise.resolve(undefined)
  if (!groups) {
    const current = (groups = { at: 0, result: openGroups() })
    current.result.catch(() => groups === current && (groups = undefined))
  }
  if (Date.now() - groups.at > 5000) refreshGroups()
  return groups.result.catch(() => undefined)
}
export async function dropFromGroups(names: string[]) {
  if (!unlocked.value) return
  const { readIndex, savedIndex, saveIndex } = await import('../vault/albums')
  const { currentKey } = await import('../vault/session')
  const master = currentKey()
  const saved = index ?? (await savedIndex(master))
  if (!saved) return
  const gone = new Set(names)
  const rows = saved.rows.filter(([name]) => !gone.has(name))
  if (rows.length === saved.rows.length) return
  const next = { digest: '', rows, read: saved.read }
  names.forEach((name) => delete next.read[name])
  await saveIndex(master, next)
  if (!groups || currentKey() !== master) return
  index = next
  groups = { at: 0, result: readIndex(master, rows, next.read).then(buildGroups) }
  localVersion.value++
}

export async function peopleChanged() {
  if (!groups) return
  const result = readGroups(groups.result)
  groups = { at: Date.now(), result }
  await result
  localVersion.value++
}

export async function faceHints() {
  await localGroups()
  return new Map(Object.entries(index?.read ?? {}).flatMap(([name, [, entry]]) => (entry.faces ? [[name, entry.faces]] : [])))
}

async function namesByPhoto() {
  const names = new Map<string, string[]>()
  for (const { person_name, files } of (await localGroups())?.people ?? [])
    if (person_name) for (const file of files) names.set(file, [...(names.get(file) ?? []), person_name])
  return names
}

export const warmLocalGroups = () => void localGroups()

export const getLocalPeople = async () => (await localGroups())?.people ?? []

export const getPlaces = async () => {
  const [places, local] = await Promise.all([call(`${PHOTOS}.places`) as Promise<Place[]>, localGroups()])
  return [...places, ...(local?.places ?? [])]
}
export const getMonths = () =>
  call(`${PHOTOS}.months`, { encrypted: Number(unlocked.value) }) as Promise<MonthCount[]>
async function countAfter(year: number) {
  const months = await getMonths()
  return months.reduce((sum, row) => sum + (row.year > year + 1 || (row.year > year && row.month > 1) ? row.count : 0), 0)
}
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
  cover_modified?: string
}
export async function getFolders(loadCovers = false) {
  const folders = (await call(`${PHOTOS}.folders`, { encrypted: Number(unlocked.value) })) as Folder[]
  if (loadCovers) {
    await hydrate(folders.flatMap(({ cover, encrypted_title, cover_modified }) =>
      cover && encrypted_title ? [{ name: cover, file_name: encrypted_title, modified: cover_modified, encrypted: 1 }] : []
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
type Explore = {
  places: Place[]
  things: { thing: string; count: number; cover: string }[]
  cameras: { camera: string; cover: string; count: number }[]
  videos: { count: number; cover: string | null }
}
let lastExplore: Explore | undefined
export const getExplore = async () => {
  const answer = call(`${PHOTOS}.explore`) as Promise<Explore>
  const [first, local] = await Promise.all([within(answer), localGroups()])
  if (!first && local)
    void answer.then((result) => {
      const same = JSON.stringify(result) === JSON.stringify(lastExplore)
      lastExplore = result
      if (!same && unlocked.value) localVersion.value++
    }, () => {})
  const data = first ?? (local && (lastExplore ?? { places: [], things: [], cameras: [], videos: { count: 0, cover: null } })) ?? (await answer)
  if (first) lastExplore = first
  if (!local) return data
  return {
    ...data,
    places: [...data.places, ...local.places].slice(0, 12),
    things: [...data.things, ...local.things],
    cameras: [...data.cameras, ...local.cameras],
  }
}
export const setArchived = (files: string[], archived: boolean) =>
  call(`${PHOTOS}.set_archived`, { files, archived })
export const folderLink = (folder: string) => `${siteOrigin()}/photos/folders/${folder}`
export const getLibraryFolder = () => call(`${PHOTOS}.library_folder`) as Promise<Record<string, unknown>>
export const saveToLibrary = (files: string[], album?: string) =>
  call(`${PHOTOS}.save_to_library`, { files, album }) as Promise<string[]>
export const getUploadFolder = () => call(`${PHOTOS}.get_upload_folder`) as Promise<string>

export async function personThumbs(person: string) {
  const { findPerson, openPeople } = await import('../vault/faces')
  const { localSource } = await import('../vault/media')
  const saved = await openPeople()
  const faces = [...((saved && findPerson(saved, person)?.faces) ?? [])]
    .sort((a, b) => b[3] * b[4] - a[3] * a[4]).slice(0, 60)
  await hydrate(await readCovers(faces.map(([file]) => file)))
  const made = await Promise.all(faces.map(async ([file, ...box]) => {
    const url = localSource(file, true)
    return { name: file, file, thumb: url ? await faceCrop(url, box) : undefined }
  }))
  return made.filter((face) => face.thumb)
}
