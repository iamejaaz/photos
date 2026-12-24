import { getSessionUser } from '@/boot/session'
import { siteOrigin } from '../native/site'

type Seen = { keys: Record<string, string>; albums: string[] }
const slot = () => 'photos.contacts:' + siteOrigin() + '|' + getSessionUser()

function read(): Seen {
  try {
    const { keys, albums } = JSON.parse(localStorage.getItem(slot())!)
    return { keys: Object.assign(Object.create(null), keys), albums: [...albums] }
  } catch {
    return { keys: Object.create(null), albums: [] }
  }
}

function save(seen: Seen) {
  try {
    localStorage.setItem(slot(), JSON.stringify(seen))
  } catch {
    console.warn('Photos could not remember a sharing key')
  }
}

export async function checkContact(user: string, key: string, ask = true) {
  const known = read().keys[user]
  if (known === key) return
  if (known && !(ask && (await (await import('./confirmContact')).confirmContact(user))))
    throw new Error(__('Not shared. The Photos key of {0} has changed.', [user]))
  const seen = read()
  seen.keys[user] = key
  save(seen)
}

export function checkAlbumOwner(album: string, owner: boolean) {
  const seen = read()
  if (seen.albums.includes(album) === owner) return
  if (!owner) throw new Error(__('Cannot verify this album. Reload Photos and try again.'))
  seen.albums.push(album)
  save(seen)
}
