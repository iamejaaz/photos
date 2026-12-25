import { getSessionUser } from '@/boot/session'
import { siteOrigin } from '../native/site'

type Seen = { keys: Record<string, string>; albums: string[]; owners: Record<string, string> }
const slot = () => 'photos.contacts:' + siteOrigin() + '|' + getSessionUser()

function read(): Seen {
  try {
    const { keys, albums, owners } = JSON.parse(localStorage.getItem(slot())!)
    return { keys: Object.assign(Object.create(null), keys), albums: [...albums], owners: Object.assign(Object.create(null), owners) }
  } catch {
    return { keys: Object.create(null), albums: [], owners: Object.create(null) }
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
  if (known && !(ask && (await (await import('./confirmContact')).confirmContact(user, key))))
    throw new Error(__('Stopped. The Photos key of {0} has changed.', [user]))
  const seen = read()
  seen.keys[user] = key
  save(seen)
}

export const savedContacts = () => Object.entries(read().keys).filter(([, key]) => key)

export const albumOwner = (album: string): string | undefined => read().owners[album]

export function keepAlbumOwner(album: string, user: string) {
  const seen = read()
  if (seen.owners[album] === user) return
  seen.owners[album] = user
  save(seen)
}

export function checkAlbumOwner(album: string, owner: boolean) {
  const seen = read()
  if (seen.albums.includes(album) === owner) return
  if (!owner) throw new Error(__('Cannot verify this album. Reload Photos and try again.'))
  seen.albums.push(album)
  save(seen)
}
