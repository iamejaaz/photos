import { call } from 'frappe-ui'
import { mediaUrl } from './media'
import { getLocalPeople } from './photos'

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
export const personLink = (person: Person) =>
  person.local
    ? { name: 'photos-search', query: { person: person.name, title: person.person_name || undefined } }
    : { name: 'photos-person', params: { person: person.name } }
export interface PhotoPerson {
  face: string
  person: string
  person_name: string | null
  timestamp: number | null
}
const PEOPLE = 'photos.api.people'
export const PERSON_PHOTOS = `${PEOPLE}.person_photos`
export const faceUrl = (face: string) => mediaUrl(`/api/method/${PEOPLE}.face_thumbnail?face=${face}`)
export interface FaceScan {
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
  if (!found.length) return result
  const people = [...result.people, ...found].sort((a, b) => b.face_count - a.face_count)
  return {
    ...result, enabled: true,
    people: [...people.filter((row) => row.person_name), ...people.filter((row) => !row.person_name)],
  }
}
export function noPeopleText({ scanned = 0, total }: FaceScan, stalled = false) {
  if (total === undefined) return __('People show up here once photos with faces are processed.')
  if (!total) return __('Add photos with faces and the people in them show up here.')
  if (scanned < total && stalled)
    return __('This is taking longer than usual. We will keep checking. {0} of {1} photos checked.', [
      scanned,
      total,
    ])
  if (scanned < total) return __('Looking for faces: {0} of {1} photos checked.', [scanned, total])
  return __('A person shows up here once their face is found in 3 photos.')
}
export const rescanPeople = () => call(`${PEOPLE}.rescan`)
export const getPerson = (person: string) => call(`${PEOPLE}.person`, { person }) as Promise<Person>
export const getPhotoPeople = (file: string, album?: string) =>
  call(`${PEOPLE}.photo_people`, { file, album }) as Promise<PhotoPerson[]>
export const moveFace = (face: string, person: string | null, personName?: string) =>
  call(`${PEOPLE}.move_face`, { face, person, person_name: personName })
export const markNotAFace = (face: string) => call(`${PEOPLE}.not_a_face`, { face })
export const unassignFace = (face: string) => call(`${PEOPLE}.remove_face`, { face })
export interface PersonSummary {
  name: string
  person_name: string | null
  cover_face: string
  face_count: number
}
export const renamePerson = (person: string, personName: string, merge = false, separate = false) =>
  call(`${PEOPLE}.rename_person`, { person, person_name: personName, merge, separate }) as Promise<{
    duplicate?: PersonSummary
    merged_into?: string
    undo?: string
  } | null>
export const mergeSuggestions = () =>
  call(`${PEOPLE}.merge_suggestions`) as Promise<
    { first: PersonSummary; second: PersonSummary; score: number }[]
  >
export const notSamePeople = (first: string, second: string) =>
  call(`${PEOPLE}.not_same_people`, { first, second })
export const setPersonHidden = (person: string, hidden: boolean) =>
  call(`${PEOPLE}.set_hidden`, { person, hidden })
export const mergePeople = (target: string, sources: string[]) =>
  call(`${PEOPLE}.merge_people`, { target, sources }) as Promise<{ undo: string }>
export const undoMerge = (token: string) => call(`${PEOPLE}.undo_merge`, { token })
export const removePhotosFromPerson = (person: string, files: string[]) =>
  call(`${PEOPLE}.remove_photos`, { person, files })
export const personFaces = (person: string) =>
  call(`${PEOPLE}.person_faces`, { person }) as Promise<{ name: string; file: string }[]>
export const setCover = (person: string, face: string) => call(`${PEOPLE}.set_cover`, { person, face })
