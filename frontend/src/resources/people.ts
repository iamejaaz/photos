import { watch } from 'vue'
import { call } from 'frappe-ui'
import type { People } from '../vault/faces'
import { unlocked } from '../vault/session'
import { mediaUrl } from './media'
import { type LocalPerson, getLocalPeople, peopleChanged, personThumbs } from './photos'

export interface Person {
  name: string
  person_name: string | null
  cover_face: string
  face_count: number
  hidden: number
  is_me?: number
  cover_thumb?: string
  local?: boolean
}
export const personLink = (person: Person) => ({ name: 'photos-person', params: { person: person.name } })
export interface PhotoPerson {
  face: string
  person: string
  person_name: string | null
  timestamp: number | null
  thumb?: string
  local?: boolean
}
const PEOPLE = 'photos.api.people'
export const PERSON_PHOTOS = `${PEOPLE}.person_photos`
export const faceUrl = (face: string) => mediaUrl(`/api/method/${PEOPLE}.face_thumbnail?face=${face}`)
export interface FaceScan {
  scan_on?: boolean
  started?: boolean
  scanned?: number
  total?: number
}
export const getPeople = async (includeHidden = false) => {
  const [result, local] = await Promise.all([
    call(`${PEOPLE}.people`, { include_hidden: includeHidden }) as Promise<
      FaceScan & {
        enabled: boolean
        people: Person[]
      }
    >,
    getLocalPeople(),
  ])
  const found = local
    .filter((row) => (includeHidden || !row.hidden) && (row.person_name || row.count >= 3))
    .map((row) => ({
      name: row.person, person_name: row.person_name, cover_face: '', cover_thumb: row.cover_thumb,
      face_count: row.count, hidden: row.hidden, local: true,
    }))
  const started = Boolean(unlocked.value && (await privatePeople()))
  const state = { ...result, scan_on: result.enabled, started }
  if (!found.length) return state
  const people = [...result.people, ...found].sort((a, b) => b.face_count - a.face_count)
  return {
    ...state, enabled: true,
    people: [...people.filter((row) => row.person_name), ...people.filter((row) => !row.person_name)],
  }
}
export function noPeopleText({ scanned = 0, total }: FaceScan) {
  if (total === undefined) return __('People show up here once photos with faces are processed.')
  if (!total) return __('Add photos with faces and the people in them show up here.')
  if (scanned < total) return __('Looking for faces: {0} of {1} photos checked.', [scanned, total])
  return __('A person shows up here once their face is found in 3 photos.')
}
export const rescanPeople = () => call(`${PEOPLE}.rescan`)
const privatePeople = async () => (await import('../vault/faces')).openPeople().catch(() => undefined)
const localIds = new Set<string>()
async function findLocal(person: string) {
  const rows = await getLocalPeople()
  rows.forEach((row) => localIds.add(row.person))
  const direct = rows.find((row) => row.person === person)
  if (direct || !unlocked.value) return direct
  const data = await privatePeople()
  const known = data && (await import('../vault/faces')).findPerson(data, person)
  const row = known && rows.find((row) => row.person === known.id)
  if (!row && (known || localIds.has(person))) throw new Error(__('This person changed. Open People again.'))
  return row
}
const summary = (row: LocalPerson): Person => ({
  name: row.person, person_name: row.person_name, cover_face: '', cover_thumb: row.cover_thumb,
  face_count: row.count, hidden: row.hidden, local: true,
})
async function change(edit: (data: People, faces: typeof import('../vault/faces')) => void) {
  const faces = await import('../vault/faces')
  await faces.changePeople((data) => edit(data, faces))
  await peopleChanged()
}
const undone = new Map<string, { known: People['people']; name: string | null; cover?: string }>()
watch(unlocked, () => (undone.clear(), localIds.clear()), { flush: 'sync' })

export const getPerson = async (person: string) => {
  const local = await findLocal(person)
  return local ? summary(local) : ((await call(`${PEOPLE}.person`, { person })) as Person)
}
export const getPhotoPeople = async (file: string, album?: string) => {
  const local = album ? [] : (await getLocalPeople()).filter((row) => row.files.includes(file) && (row.person_name || row.count >= 3))
  if (local.length)
    return local.map((row) => ({
      face: row.person, person: row.person, person_name: row.person_name, timestamp: null, thumb: row.cover_thumb, local: true,
    })) as PhotoPerson[]
  return (await call(`${PEOPLE}.photo_people`, { file, album })) as PhotoPerson[]
}
export const moveFace = (face: string, person: string | null, personName?: string) =>
  call(`${PEOPLE}.move_face`, { face, person, person_name: personName })
export const markNotAFace = (face: string) => call(`${PEOPLE}.not_a_face`, { face })
export const unassignFace = (face: string) => call(`${PEOPLE}.remove_face`, { face })
export interface PersonSummary {
  name: string
  person_name: string | null
  cover_face: string
  cover_thumb?: string
  face_count: number
}
type Renamed = { duplicate?: PersonSummary; merged_into?: string; undo?: string } | null
export const renamePerson = async (person: string, personName: string, merge = false, separate = false): Promise<Renamed> => {
  const local = await findLocal(person)
  if (!local) return call(`${PEOPLE}.rename_person`, { person, person_name: personName, merge, separate })
  const name = personName.trim().slice(0, 140)
  const same = name && !separate
    ? (await getLocalPeople()).find((row) => row.person !== local.person && row.person_name?.toLowerCase() === name.toLowerCase())
    : undefined
  if (same && !merge) return { duplicate: summary(same) }
  if (same) return { merged_into: same.person, undo: (await mergePeople(same.person, [person])).undo }
  await change((data, { personIn }) => (personIn(data, person, local.person_name, local.hidden).name = name || null))
  return null
}
type Suggestion = { first: PersonSummary; second: PersonSummary; score: number }
export const mergeSuggestions = async () => {
  const data = unlocked.value ? await privatePeople() : undefined
  const local = await getLocalPeople()
  const { closePairs } = await import('../vault/faces')
  const pairs = data ? closePairs(data) : []
  const own = pairs.flatMap(({ first, second, score }) => {
    const [a, b] = [first, second].map((side) => local.find((row) => row.person === side.id))
    return a && b ? [{ first: summary(a), second: summary(b), score }] : []
  })
  return own.length ? (own as Suggestion[]) : ((await call(`${PEOPLE}.merge_suggestions`)) as Suggestion[])
}
export const notSamePeople = async (first: string, second: string) =>
  (await findLocal(first)) ? (await import('../vault/faces')).keepApart(first, second) : call(`${PEOPLE}.not_same_people`, { first, second })
export const setPersonHidden = async (person: string, hidden: boolean) => {
  const local = await findLocal(person)
  if (!local) return call(`${PEOPLE}.set_hidden`, { person, hidden })
  await change((data, { personIn }) => (personIn(data, person, local.person_name).hidden = Number(hidden)))
}
export const mergePeople = async (target: string, sources: string[]): Promise<{ undo: string }> => {
  const rows = await Promise.all([target, ...sources].map(findLocal))
  if (!rows.some(Boolean)) return call(`${PEOPLE}.merge_people`, { target, sources })
  if (!rows.every(Boolean)) throw new Error(__('These two people cannot be merged yet.'))
  const undo = 'local-' + crypto.randomUUID()
  await change((data, { personIn, join }) => {
    const known = [...new Set(rows.map((row) => personIn(data, row!.person, row!.person_name, row!.hidden)))]
    const before = structuredClone(known)
    for (const source of known.slice(1)) join(data, known[0], source)
    undone.set(undo, { known: before, name: known[0].name, cover: known[0].cover })
  })
  return { undo }
}
export const undoMerge = async (token: string) => {
  const before = undone.get(token)
  if (!before) return call(`${PEOPLE}.undo_merge`, { token })
  await change((data, { findPerson }) => {
    const known = structuredClone(before.known)
    const [first] = known
    const ids = new Set(known.flatMap((person) => [person.id, ...person.also]))
    const had = new Set(known.flatMap((person) => person.faces.map(String)))
    const now = findPerson(data, first.id)
    if (now) {
      const left = new Set(now.faces.map(String))
      for (const person of known) person.faces = person.faces.filter((face) => left.has(String(face)))
      const added = now.faces.filter((face) => !had.has(String(face)))
      const also = now.also.filter((id) => !ids.has(id))
      if (now.id === first.id) {
        first.faces.push(...added)
        first.also.push(...also)
        first.not = [...new Set([...first.not, ...now.not])]
        first.hidden = now.hidden
        if (now.name !== before.name) first.name = now.name
        if (now.cover !== before.cover) first.cover = now.cover
      } else Object.assign(now, { faces: added, also })
    }
    data.people = [...data.people.filter((person) => !ids.has(person.id)), ...known]
  })
  undone.delete(token)
}
export const removePhotosFromPerson = async (person: string, files: string[]) => {
  const local = await findLocal(person)
  if (!local) return call(`${PEOPLE}.remove_photos`, { person, files })
  await change((data, { personIn }) => {
    const row = personIn(data, person, local.person_name, local.hidden)
    row.faces = row.faces.filter(([file]) => !files.includes(file))
    row.not.push(...files)
  })
}
export const personFaces = async (person: string): Promise<{ name: string; file: string; thumb?: string }[]> => {
  const local = await findLocal(person)
  return local ? personThumbs(person) : call(`${PEOPLE}.person_faces`, { person })
}
export const setCover = async (person: string, face: string) => {
  const local = await findLocal(person)
  if (!local) return call(`${PEOPLE}.set_cover`, { person, face })
  await change((data, { personIn }) => (personIn(data, person, local.person_name, local.hidden).cover = face))
}
