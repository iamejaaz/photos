import { reactive } from 'vue'
import { siteOrigin } from '../native/site'
import { base64, decode, decryptPreview, keyNumber, open, requireKey, seal, sodium, type VaultKey } from './crypto'
import { albumOwner, checkAlbumOwner, checkContact, keepAlbumOwner, keepEpoch, keepRotation } from './contacts'
import { savePacket, savedPacket, savedValue, saveValue } from './packets'
import { currentKey, unlocked } from './session'
import { privateCall, privateFetch } from './transport'

type Packets = Record<string, string>
type State = { title: string; epoch: string; items: Packets; recipients: Record<string, string | Packets>; public: boolean }
type Access = { epoch: string; owner: boolean; packet: string | null; public: boolean; proof?: string; owner_user?: string; owner_key?: string }
const call = <T>(name: string, data: object) => privateCall<T>('photos.api.album_keys.' + name, data)
const epochId = () => crypto.randomUUID().replaceAll('-', '')
export const albumContext = (epoch: string, node: string) => 'album-file:' + epoch + ':' + node

type Identity = { public_key: string; private_key: string; challenge?: string }
const identities = new WeakMap<VaultKey, Identity>()

export async function registerSharing(master: VaultKey) {
  const s = await sodium()
  const pair = s.crypto_box_keypair()
  try {
    const public_key = base64(pair.publicKey)
    const private_key = base64(seal(s, requireKey(master), pair.privateKey, 'identity:' + public_key))
    if (currentKey() !== master) throw new Error()
    const saved = await call<Identity>('register', { public_key, private_key })
    if (currentKey() !== master) throw new Error()
    const secret = open(s, requireKey(master), decode(saved.private_key, 72), 'identity:' + saved.public_key)
    try {
      if (!s.memcmp(s.crypto_scalarmult_base(secret), decode(saved.public_key, 32))) throw new Error()
      if (saved.challenge) {
        const challenge = s.crypto_box_seal_open(decode(saved.challenge, 80), decode(saved.public_key, 32), secret)
        try {
          const input = new Uint8Array([...new TextEncoder().encode('photos-confirm:'), ...challenge])
          if (currentKey() !== master) throw new Error()
          await call('confirm', { proof: s.crypto_hash_sha256(input, 'hex') })
        } finally {
          challenge.fill(0)
        }
      }
      identities.set(master, saved)
    } finally {
      secret.fill(0)
    }
  } finally {
    pair.privateKey.fill(0)
  }
}

export async function useSharing(master: VaultKey, sharing?: Identity | null) {
  if (!sharing) return
  const s = await sodium()
  const secret = open(s, requireKey(master), decode(sharing.private_key, 72), 'identity:' + sharing.public_key)
  try {
    if (s.memcmp(s.crypto_scalarmult_base(secret), decode(sharing.public_key, 32))) identities.set(master, sharing)
  } finally {
    secret.fill(0)
  }
}

async function identity(master: VaultKey) {
  if (!identities.has(master)) await registerSharing(master)
  const saved = identities.get(master)!
  const s = await sodium()
  return {
    publicKey: decode(saved.public_key, 32),
    privateKey: open(s, requireKey(master), decode(saved.private_key, 72), 'identity:' + saved.public_key),
  }
}

export async function ownKeyNumber() {
  const { publicKey, privateKey } = await identity(currentKey())
  privateKey.fill(0)
  return keyNumber(base64(publicKey))
}

export async function keyProof(master: VaultKey, label: string, challenge: () => Promise<string>) {
  const s = await sodium()
  const pair = await identity(master)
  try {
    const opened = s.crypto_box_seal_open(decode(await challenge(), 80), pair.publicKey, pair.privateKey)
    try {
      return s.crypto_hash_sha256(new Uint8Array([...new TextEncoder().encode(label), ...opened]), 'hex')
    } finally {
      opened.fill(0)
    }
  } finally {
    pair.privateKey.fill(0)
  }
}

async function grantProof(pair: Awaited<ReturnType<typeof identity>>, other: string, owner: string, album: string, epoch: string, key: Uint8Array) {
  const s = await sodium()
  const shared = s.crypto_box_beforenm(decode(other, 32), pair.privateKey)
  try {
    return s.crypto_auth_hmacsha256(['PHS1:grant', album, epoch, owner, base64(key)].join(':'), shared)
  } finally {
    shared.fill(0)
  }
}

async function grantProofs(master: VaultKey, album: string, epoch: string, key: Uint8Array, keys: Record<string, string>) {
  if (converted(epoch)) throw new Error('Invalid album version')
  const pair = await identity(master)
  try {
    const proofs: Packets = Object.create(null)
    for (const [user, recipient] of Object.entries(keys)) {
      if (recipient) proofs[user] = base64(await grantProof(pair, recipient, base64(pair.publicKey), album, epoch, key))
    }
    return proofs
  } finally {
    pair.privateKey.fill(0)
  }
}

async function checkGrant(master: VaultKey, album: string, access: Access, key: Uint8Array, ask: boolean) {
  const known = albumOwner(album)
  if (!access.proof && !known) return
  const failed = () => new Error(__('Ask the owner to open this album in the latest Photos first, then try again.'))
  if (!access.proof || !access.owner_user || !access.owner_key || (known && known !== access.owner_user)) throw failed()
  const pair = await identity(master)
  try {
    const wanted = await grantProof(pair, access.owner_key, access.owner_key, album, access.epoch, key)
    if (!(await sodium()).memcmp(wanted, decode(access.proof, 32))) throw failed()
  } finally {
    pair.privateKey.fill(0)
  }
  await checkContact(access.owner_user, access.owner_key, ask)
  keepEpoch(album, access.epoch)
  keepAlbumOwner(album, access.owner_user)
}

async function unseal(master: VaultKey, packet: string, length = 80) {
  const s = await sodium()
  const pair = await identity(master)
  try {
    return s.crypto_box_seal_open(decode(packet, length), pair.publicKey, pair.privateKey)
  } finally {
    pair.privateKey.fill(0)
  }
}

export async function libraryWrap(master: VaultKey, node: string, header: string | null) {
  if (!header) return
  const s = await sodium()
  const [collection, packet] = header.split('.')
  const key = await unseal(master, collection)
  try {
    const context = 'library:' + node
    const file = open(s, key, decode(packet, 72), context)
    try {
      if (currentKey() !== master) throw new Error()
      return { packet: base64(seal(s, master, file, context)), context }
    } finally {
      file.fill(0)
    }
  } finally {
    key.fill(0)
  }
}

type IndexEntry = {
  place?: string; latitude?: number; longitude?: number; camera?: string; things?: string
  faces?: { p: string; n?: string | null; h?: number; b: number[] }[]
}

export async function indexUpload(master: VaultKey, node: string, file: File) {
  if (!file.type.startsWith('image/')) return
  const { default: exifr } = await import('exifr/dist/lite.esm.mjs')
  const tags = await exifr.parse(file, { gps: true, exif: false, ifd0: { pick: ['Make', 'Model'] } }).catch(() => undefined)
  const words = [tags?.Make, tags?.Model].filter(Boolean).join(' ').split(/\s+/).filter(Boolean)
  const repeat = words.findIndex((word, at) => at > 0 && word.toLowerCase() === words[0].toLowerCase())
  const entry: IndexEntry = {}
  if (words.length) entry.camera = words.slice(Math.max(repeat, 0)).join(' ').slice(0, 140)
  if (Number.isFinite(tags?.latitude) && Number.isFinite(tags?.longitude)) {
    entry.latitude = Number(tags.latitude.toFixed(6))
    entry.longitude = Number(tags.longitude.toFixed(6))
  }
  if (!Object.keys(entry).length || currentKey() !== master) return
  const s = await sodium()
  const packet = base64(seal(s, master, new TextEncoder().encode(JSON.stringify(entry)), 'index:' + node))
  await privateCall('photos.api.vault.set_index', { node, packet })
}

export type IndexRow = [string, string, string | null, string | null, string | null, string?]
export type SavedIndex = { digest: string; rows: IndexRow[]; read: Record<string, [string, IndexEntry]> }

export async function savedIndex(master: VaultKey): Promise<SavedIndex | undefined> {
  const packet = await savedValue('index')
  if (!packet) return
  try {
    return JSON.parse(new TextDecoder().decode(open(await sodium(), master, packet, 'index')))
  } catch {
    return
  }
}

export async function saveIndex(master: VaultKey, index: SavedIndex) {
  const s = await sodium()
  if (currentKey() === master) saveValue('index', seal(s, master, new TextEncoder().encode(JSON.stringify(index)), 'index'))
}

export async function readIndex(master: VaultKey, rows: IndexRow[], read: SavedIndex['read'] = {}) {
  const { readEdits, shown } = await import('./edits')
  const s = await sodium()
  const keys = new Map<string, Uint8Array>()
  const entries: (IndexEntry & { name: string; title: string; modified?: string })[] = []
  let pair: Awaited<ReturnType<typeof identity>> | undefined
  let rested = performance.now()
  try {
    for (const [name, title, header, packet, edits, modified] of rows) {
      const entry: IndexEntry = {}
      if (packet && read[name]?.[0] === packet.slice(0, 32)) Object.assign(entry, read[name][1])
      else if (packet) {
        if (performance.now() - rested > 12) {
          await new Promise((resolve) => setTimeout(resolve))
          if (currentKey() !== master) throw new Error()
          rested = performance.now()
        }
        const sealed = header?.split('.')[0]
        if (sealed && !keys.has(sealed)) {
          pair ??= await identity(master)
          keys.set(sealed, s.crypto_box_seal_open(decode(sealed, 80), pair.publicKey, pair.privateKey))
        }
        const key = sealed ? keys.get(sealed)! : master
        try {
          const raw = open(s, key, s.from_base64(packet, s.base64_variants.ORIGINAL), 'index:' + name)
          Object.assign(entry, JSON.parse(new TextDecoder().decode(raw)))
          raw.fill(0)
          read[name] = [packet.slice(0, 32), { ...entry }]
        } catch {
          console.warn('Skipped photo details that could not be read')
        }
      }
      if (edits) {
        const { latitude, longitude, place } = shown(await readEdits(name, edits).catch(() => ({})))
        if (latitude !== undefined) Object.assign(entry, { latitude, longitude, place: place ?? undefined })
      }
      entries.push({ ...entry, name, title, modified })
    }
    if (currentKey() !== master) throw new Error()
    return entries
  } finally {
    pair?.privateKey.fill(0)
    for (const key of keys.values()) key.fill(0)
  }
}

export async function ownerDetails(master: VaultKey, node: string, header: string, packet: string) {
  const s = await sodium()
  const key = await unseal(master, header.split('.')[0])
  try {
    const bytes = s.from_base64(packet, s.base64_variants.ORIGINAL)
    const raw = open(s, key, bytes, 'details:' + node)
    try {
      if (currentKey() !== master) throw new Error()
      const data = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(raw))
      const text = (value: unknown) => typeof value === 'string' ? value : null
      const names = (Array.isArray(data.faces) ? data.faces : [])
        .filter((face: any) => !face.not_a_face && text(face.person_name))
        .map((face: any) => face.person_name as string)
      return {
        camera: text(data.camera), place: text(data.place), labels: text(data.labels),
        latitude: Number.isFinite(data.latitude) ? data.latitude : null,
        longitude: Number.isFinite(data.longitude) ? data.longitude : null,
        edited_from: text(data.edited_from), people: [...new Set<string>(names)],
        search_terms: [data.labels, data.country, data.things, data.text, ...names].filter(text) as string[],
      }
    } finally {
      raw.fill(0)
    }
  } finally {
    key.fill(0)
  }
}

async function ownerKey(master: VaultKey, epoch: string) {
  if (epoch.startsWith('m:')) return unseal(master, epoch.slice(2))
  if (!/^[a-f0-9]{32}$/.test(epoch)) throw new Error('Invalid album version')
  const s = await sodium()
  return s.crypto_auth_hmacsha256('PHS1:album:' + epoch, requireKey(master))
}

export async function openAlbum(album: string, hash: string, writing = false) {
  const access = await call<Access>('open_album', { album })
  if (!(access.public && hash)) checkAlbumOwner(album, access.owner)
  const opened = await resolveKey(album, hash, access)
  if (access.owner || !access.packet || (access.public && hash)) return opened
  try {
    await checkGrant(currentKey(), album, access, opened.key, writing)
  } catch (error) {
    if (writing) {
      opened.key.fill(0)
      throw error
    }
  }
  return opened
}

const converted = (epoch: string) => epoch.startsWith('m:')

async function openForWriting(album: string) {
  const access = await openAlbum(album, '', true)
  if (!converted(access.epoch)) return access
  access.key.fill(0)
  if (!access.owner) throw new Error(__('Ask the owner to open this album in the latest Photos first, then try again.'))
  await revokeAlbumKey(album)
  const renewed = await openAlbum(album, '', true)
  if (renewed.owner && !converted(renewed.epoch)) return renewed
  renewed.key.fill(0)
  throw new Error(__('Cannot verify this album. Reload Photos and try again.'))
}

async function ownerState(album: string) {
  const state = await call<State>('owner_state', { album })
  if (!converted(state.epoch)) return state
  await revokeAlbumKey(album)
  return call<State>('owner_state', { album })
}

export async function renewAlbumKeys(rows: AlbumRow[]) {
  for (const row of rows) {
    if (!row.key_epoch || row.key_packet) continue
    if (!converted(row.key_epoch)) {
      if (row.needs_proof) await proveAlbum(row.name, row.key_epoch).catch(() => {})
      continue
    }
    const state = await call<State>('owner_state', { album: row.name }).catch(() => null)
    if (state && converted(state.epoch) && !state.public) await revokeAlbumKey(row.name, '', false).catch(() => {})
  }
}

async function proveAlbum(album: string, epoch: string) {
  keepEpoch(album, epoch)
  const master = currentKey()
  const keys = await call<Record<string, string>>('recipient_keys', { album })
  for (const [user, recipient] of Object.entries(keys)) {
    if (recipient) await checkContact(user, recipient, false).catch(() => delete keys[user])
  }
  const key = await ownerKey(master, epoch)
  try {
    const proofs = await grantProofs(master, album, epoch, key, keys)
    if (currentKey() !== master) throw new Error()
    if (Object.keys(proofs).length) await call('prove', { album, epoch, proofs })
  } finally {
    key.fill(0)
  }
}

async function resolveKey(album: string, hash: string, access: Access) {
  const s = await sodium()
  let key: VaultKey
  if (access.public && /^#key=[A-Za-z0-9_-]{43}$/.test(hash)) {
    key = s.from_base64(hash.slice(5), s.base64_variants.URLSAFE_NO_PADDING)
  } else if (access.owner) {
    key = await ownerKey(currentKey(), access.epoch)
  } else {
    if (!access.packet) throw Object.assign(new Error(__('Open the complete link from the album owner.')), { incomplete: true })
    key = await unseal(currentKey(), access.packet)
  }
  return { album, key: requireKey(key), epoch: access.epoch, owner: access.owner }
}

export type OpenAlbum = Awaited<ReturnType<typeof openAlbum>>

function titleText(title: string, description?: string) {
  return description ? '\0' + JSON.stringify([title, description]) : title
}

async function sealTitle(master: VaultKey, epoch: string, title: string, description?: string) {
  const s = await sodium()
  const key = await ownerKey(master, epoch)
  try {
    return base64(seal(s, key, new TextEncoder().encode(titleText(title.trim(), description)), 'album-title:' + epoch))
  } finally {
    key.fill(0)
  }
}

export async function readAlbumDetails(access: OpenAlbum, packet: string) {
  const s = await sodium()
  const bytes = s.from_base64(packet, s.base64_variants.ORIGINAL)
  const text = new TextDecoder('utf-8', { fatal: true }).decode(
    open(s, requireKey(access.key), bytes, 'album-title:' + access.epoch)
  )
  if (!text.startsWith('\0')) return { title: text }
  const parts = JSON.parse(text.slice(1))
  if (!Array.isArray(parts) || parts.length !== 2 || parts.some(part => typeof part !== 'string'))
    throw new Error('Invalid album details')
  return { title: parts[0] as string, description: parts[1] as string }
}

export async function readTitle(access: OpenAlbum, packet: string) {
  return (await readAlbumDetails(access, packet)).title
}

type AlbumRow = {
  name: string; title: string; encrypted?: number; key_title?: string; key_epoch?: string; key_packet?: string; needs_proof?: boolean
  cover?: string | null; cover_title?: string; cover_key?: string; cover_thumb?: string
}

const covers = new Map<string, string>()

async function readCover(access: OpenAlbum, row: AlbumRow) {
  if (!row.cover || !row.cover_title || !row.cover_key) return
  const id = [row.name, access.epoch, row.cover, row.cover_key].join(':')
  if (!covers.has(id)) {
    const path = '/api/method/photos.api.album_keys.content?kind=preview&album=' + encodeURIComponent(row.name) + '&node='
    const place = 'cover:' + row.name
    let packet = (await savedPacket(row.cover, id, place))?.packet
    if (!packet) {
      const response = await privateFetch(path + encodeURIComponent(row.cover))
      if (!response.ok) return
      packet = await response.arrayBuffer()
      savePacket(row.cover, { stamp: id, packet, keys: null }, place)
    }
    const wrap = { packet: row.cover_key, context: albumContext(access.epoch, row.cover) }
    const { thumb } = await decryptPreview(access.key, row.cover_title, packet, wrap)
    covers.set(id, 'data:image/jpeg;base64,' + thumb)
  }
  return covers.get(id)
}

export async function readTitles<T extends AlbumRow>(rows: T[]) {
  const waiting: (() => Promise<void>)[] = []
  await Promise.all(rows.map(async (row) => {
    if (!row.encrypted || !row.key_title || !row.key_epoch) return
    let access: OpenAlbum | undefined
    try {
      const master = currentKey()
      access = await resolveKey(row.name, '', {
        epoch: row.key_epoch, public: false, owner: !row.key_packet, packet: row.key_packet || null,
      })
      const title = await readTitle(access, row.key_title)
      if (master !== currentKey()) return
      row.title = title
      const own = access
      access = undefined
      waiting.push(async () => {
        try {
          const cover_thumb = unlocked.value && (await readCover(own, row).catch(() => undefined))
          if (cover_thumb && unlocked.value) Object.assign(reactive(row), { cover_thumb })
        } finally {
          own.key.fill(0)
        }
      })
    } catch {
      row.title = __('Locked album')
    } finally {
      access?.key.fill(0)
    }
  }))
  const next = async () => {
    for (let job = waiting.shift(); job; job = waiting.shift()) await job()
  }
  for (let at = 0; at < 6; at++) void next()
  return rows
}

export async function renameEncryptedAlbum(album: string, name: string, description?: string) {
  const master = currentKey()
  const { epoch, key } = await openForWriting(album)
  try {
    const title = base64(seal(await sodium(), key, new TextEncoder().encode(titleText(name.trim(), description)), 'album-title:' + epoch))
    if (master !== currentKey()) throw new Error()
    await call('rename', { album, epoch, title })
  } finally {
    key.fill(0)
  }
}

const RULE = 'k:'
export const ruleConfirmed = (packet: string) => packet.startsWith(RULE)

async function openRule(master: VaultKey, album: string, packet: string) {
  if (!ruleConfirmed(packet)) return unseal(master, packet, atob(packet).length)
  const s = await sodium()
  return open(s, requireKey(master), s.from_base64(packet.slice(RULE.length), s.base64_variants.ORIGINAL), 'people-rule:' + album)
}

export async function confirmPeopleRule(album: string, packet: string) {
  const master = currentKey()
  await peopleRule(master, album, packet)
  const raw = await openRule(master, album, packet)
  try {
    const rule = RULE + base64(seal(await sodium(), requireKey(master), raw, 'people-rule:' + album))
    await ownerState(album)
    if (currentKey() !== master) throw new Error()
    await privateCall('photos.api.people_albums.set_rule', { album, rule })
  } finally {
    raw.fill(0)
  }
}

export const stopPeopleRule = (album: string) => privateCall('photos.api.people_albums.set_rule', { album, rule: '' })

function faceVector(centroid: string) {
  const vector = new Float32Array(decode(centroid, 2048).buffer)
  const length = Math.hypot(...vector)
  if (!(length > 0.9 && length < 1.1)) throw new Error('Invalid rule')
  return vector
}

export async function peopleRule(master: VaultKey, album: string, packet: string) {
  const raw = await openRule(master, album, packet)
  try {
    const rule = JSON.parse(new TextDecoder().decode(raw))
    if (rule.album !== album || currentKey() !== master) throw new Error('Invalid rule')
    return (rule.people as { centroid: string; person_name: string | null }[]).map(person => ({
      name: person.person_name || __('Unnamed'),
      vector: faceVector(person.centroid),
    }))
  } finally {
    raw.fill(0)
  }
}

export async function wrapMatch(master: VaultKey, epoch: string, node: string, preview: Uint8Array) {
  return (await wrapFiles(master, epoch, [node], await ownerKey(master, epoch), preview))[node]
}

async function wrapFiles(master: VaultKey, epoch: string, files: string[], key: VaultKey, preview?: Uint8Array) {
  const s = await sodium()
  const items: Packets = Object.create(null)
  try {
    const waiting = [...new Set(files)]
    const wrapNode = async (node: string) => {
      let bytes = preview
      let header = null
      if (!bytes) {
        const response = await privateFetch('/api/method/photos.api.vault.preview?node=' + encodeURIComponent(node))
        if (!response.ok || currentKey() !== master) throw new Error(__('Cannot share this photo.'))
        bytes = new Uint8Array(await response.arrayBuffer())
        header = response.headers.get('X-Photos-Keys')
      }
      const id = new TextDecoder().decode(bytes.subarray(0, 64))
      const wrap = await libraryWrap(master, node, header)
      const fileKey = wrap
        ? open(s, requireKey(master), decode(wrap.packet, 72), wrap.context)
        : open(s, requireKey(master), bytes.subarray(64, 136), 'key:' + id)
      try {
        items[node] = base64(seal(s, key, fileKey, albumContext(epoch, node)))
      } finally {
        fileKey.fill(0)
      }
    }
    const worker = async () => {
      for (let node = waiting.shift(); node; node = waiting.shift())
        await wrapNode(node).catch((error) => {
          waiting.length = 0
          throw error
        })
    }
    const done = await Promise.allSettled(Array.from({ length: Math.min(6, waiting.length) }, worker))
    const failed = done.find((result) => result.status === 'rejected')
    if (failed) throw failed.reason
    return items
  } finally {
    key.fill(0)
  }
}

export async function createEncryptedAlbum(title: string, files: string[], isLink = false) {
  const master = currentKey()
  const epoch = epochId()
  const items = await wrapFiles(master, epoch, files, await ownerKey(master, epoch))
  if (currentKey() !== master) throw new Error()
  const packet = await sealTitle(master, epoch, title)
  if (currentKey() !== master) throw new Error()
  const album = await call<string>('create', { title: packet, epoch, items, is_link: isLink })
  checkAlbumOwner(album, true)
  keepEpoch(album, epoch)
  if (isLink && currentKey() === master) await shareAlbumKey(album, '$PUBLIC')
  return album
}

export async function addEncryptedFiles(album: string, files: string[]) {
  const master = currentKey()
  const { epoch, key } = await openForWriting(album)
  const items = await wrapFiles(master, epoch, files, key)
  if (currentKey() !== master) throw new Error()
  return call<number>('add', { album, epoch, items })
}

async function recipientKey(principal: string, required = true, ask = true) {
  const recipient = await call<string>('lookup', { user: principal })
  if (!recipient && !required) return ''
  if (!recipient) throw new Error(__('This person has not set up Photos yet. Ask them to open Photos and create a passkey or password, then share again.'))
  await checkContact(principal, recipient, ask)
  return recipient
}

const inviteContext = (album: string, principal: string, role: number) => ['invite', album, principal, role].join(':')

async function invitedEpoch(master: VaultKey, { album, principal, role, proof }: Invite) {
  try {
    const s = await sodium()
    return new TextDecoder().decode(open(s, requireKey(master), decode(proof!, 72), inviteContext(album, principal, role)))
  } catch {
    return null
  }
}

export async function finishInvite(invite: Invite) {
  const master = currentKey()
  const epoch = await invitedEpoch(master, invite)
  if (!epoch) return false
  return (await shareAlbumKey(invite.album, invite.principal, invite.role, epoch)) === 'shared'
}

export async function shareAlbumKey(album: string, principal: string, waitRole?: number, invited?: string) {
  const master = currentKey()
  const { epoch } = await ownerState(album)
  if (invited && invited !== epoch) return 'changed' as const
  const key = await ownerKey(master, epoch)
  try {
    const recipient = principal === '$PUBLIC' ? '' : await recipientKey(principal, !waitRole, !invited)
    if (currentKey() !== master) throw new Error()
    if (principal !== '$PUBLIC' && !recipient) {
      const proof = seal(await sodium(), master, new TextEncoder().encode(epoch), inviteContext(album, principal, waitRole!))
      await call('invite', { album, principal, role: waitRole, proof: base64(proof) })
      return 'waiting' as const
    }
    const packet = recipient ? base64((await sodium()).crypto_box_seal(requireKey(key), decode(recipient, 32))) : ''
    const proofs = recipient ? await grantProofs(master, album, epoch, key, { [principal]: recipient }) : {}
    if (currentKey() !== master) throw new Error()
    await call('share', { album, epoch, principal, packet, proof: proofs[principal] })
    return 'shared' as const
  } finally {
    key.fill(0)
  }
}

export type Invite = { album: string; node: string; principal: string; role: number; name: string; image: string | null; ready: boolean; proof?: string | null }
export const albumInvites = (album?: string) => call<Invite[]>('invites', album ? { album } : {})
export const cancelInvite = (album: string, principal: string) => call('cancel_invite', { album, principal })

export async function encryptedAlbumLink(album: string) {
  const master = currentKey()
  const { epoch, public: enabled } = await ownerState(album)
  if (!enabled) throw new Error(__('Public sharing is off.'))
  const s = await sodium()
  const key = await ownerKey(master, epoch)
  try {
    if (currentKey() !== master) throw new Error()
    return siteOrigin() + '/photos/albums/' + encodeURIComponent(album) + '#key=' +
      s.to_base64(key, s.base64_variants.URLSAFE_NO_PADDING)
  } finally {
    key.fill(0)
  }
}

export async function revokeAlbumKey(album: string, principal = '', ask = true) {
  const master = currentKey()
  const state = await call<State>('owner_state', { album })
  const s = await sodium()
  const epoch = epochId()
  const previous = await ownerKey(master, state.epoch)
  const key = await ownerKey(master, epoch)
  try {
    const items: Packets = Object.create(null)
    for (const [node, packet] of Object.entries(state.items)) {
      const fileKey = open(s, previous, decode(packet, 72), albumContext(state.epoch, node))
      try {
        items[node] = base64(seal(s, key, fileKey, albumContext(epoch, node)))
      } finally {
        fileKey.fill(0)
      }
    }
    const keys = await call<Record<string, string>>('recipient_keys', { album })
    const left = new Set(Object.entries(state.recipients).flatMap(([user, grant]) =>
      user === principal ? [] : typeof grant === 'string' ? [user] : Object.keys(grant)))
    for (const user of Object.keys(keys)) if (!left.has(user)) delete keys[user]
    for (const [user, recipient] of Object.entries(keys)) {
      if (recipient) await checkContact(user, recipient, ask)
    }
    const packetFor = (user: string) =>
      keys[user] ? base64(s.crypto_box_seal(requireKey(key), decode(keys[user], 32))) : ''
    const recipients: State['recipients'] = Object.create(null)
    for (const [user, grant] of Object.entries(state.recipients)) {
      if (user === principal) continue
      if (typeof grant === 'string') {
        const packet = packetFor(user)
        if (packet) recipients[user] = packet
      } else {
        const packets: Packets = Object.create(null)
        for (const member of Object.keys(grant)) {
          const packet = packetFor(member)
          if (packet) packets[member] = packet
        }
        recipients[user] = packets
      }
    }
    const proofs = await grantProofs(master, album, epoch, key, keys)
    if (currentKey() !== master) throw new Error()
    const details = await readAlbumDetails({ album, key: previous, epoch: state.epoch }, state.title)
    const title = await sealTitle(master, epoch, details.title, details.description)
    if (currentKey() !== master) throw new Error()
    await call('revoke', { album, epoch: state.epoch, principal, new_epoch: epoch, items, recipients, title, proofs })
    keepRotation(album, state.epoch, epoch)
    if (state.public && principal !== '$PUBLIC')
      void import('./confirmContact').then(({ linkChanged }) => linkChanged())
  } finally {
    previous.fill(0)
    key.fill(0)
  }
}
