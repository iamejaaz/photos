import { base64, decode, open, requireKey, seal, sodium, type VaultKey } from './crypto'
import { photosShell } from '../native/shell'
import { siteOrigin } from '../native/site'

type Passkey = { id: string; salt: string; wrapped: string }
type Result = { id: string; output?: string }
type Extensions = { prf?: { results?: { first?: ArrayBuffer } } }
const random = () => crypto.getRandomValues(new Uint8Array(32))
const url = (bytes: Uint8Array) => base64(bytes).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '')
function bytes(value: string) {
  const raw = value.replaceAll('-', '+').replaceAll('_', '/')
  return Uint8Array.from(atob(raw.padEnd(Math.ceil(raw.length / 4) * 4, '=')), c => c.charCodeAt(0))
}

export function supportsPasskeys() {
  return siteOrigin().startsWith('https://') && (import.meta.env.VITE_NATIVE ||
    !!(window.PublicKeyCredential && window.navigator.credentials))
}

type Target = { id: string; salt: Uint8Array }
const flag = (user: string) => 'photos.passkey:' + siteOrigin() + ':' + user

export function usedPasskey(user: string) {
  try {
    return !!localStorage.getItem(flag(user))
  } catch {
    return false
  }
}

function remember(user: string, id: string) {
  try {
    localStorage.setItem(flag(user), id)
  } catch {}
}

async function request(user: string, salt: Uint8Array, targets?: Target[]): Promise<Result> {
  if (!supportsPasskeys()) throw new Error('Unavailable')
  const host = new URL(siteOrigin()).hostname
  const challenge = random()
  const handle = targets ? bytes(targets[0].id) : random()
  const create = !targets
  const prf = targets && targets.length > 1
    ? { evalByCredential: Object.fromEntries(targets.map((target) => [target.id, { first: target.salt }])) }
    : { eval: { first: salt } }
  const extensions = { prf }
  const options = create ? {
    rp: { id: host, name: 'Photos' },
    user: { id: handle, name: user, displayName: user },
    pubKeyCredParams: [{ type: 'public-key', alg: -7 }, { type: 'public-key', alg: -257 }],
    authenticatorSelection: { residentKey: 'required', userVerification: 'required' },
    attestation: 'none', challenge, extensions,
  } : {
    rpId: host, challenge, allowCredentials: targets!.map((target) => ({ type: 'public-key', id: bytes(target.id) })),
    userVerification: 'required', extensions,
  }
  if (import.meta.env.VITE_NATIVE) {
    const { plugin } = await photosShell()
    const response = await plugin.passkey({
      create, host, name: user, challenge: base64(challenge), salt: base64(salt), id: base64(handle),
      request: JSON.stringify(options, (_, v) => v instanceof Uint8Array ? url(v) : v),
    })
    return { id: url(bytes(response.id)), output: response.output }
  }
  const credential = (create
    ? await window.navigator.credentials.create({ publicKey: options as PublicKeyCredentialCreationOptions })
    : await window.navigator.credentials.get({ publicKey: options as PublicKeyCredentialRequestOptions })) as PublicKeyCredential | null
  if (!credential) throw new Error('Cancelled')
  const output = (credential.getClientExtensionResults() as Extensions).prf?.results?.first
  return { id: url(new Uint8Array(credential.rawId)), output: output && base64(new Uint8Array(output)) }
}

async function derive(user: string, origin: string, salt: Uint8Array, targets?: Target[]): Promise<{ key: VaultKey; context: string; id: string }> {
  const result = await request(user, salt, targets)
  const target = targets?.find((entry) => entry.id === result.id)
  if (!result.id || (targets && !target)) throw new Error('Incorrect credential')
  if (!targets && !result.output) return derive(user, origin, salt, [{ id: result.id, salt }])
  if (target) salt = target.salt
  if (!result.output || siteOrigin() !== origin) throw new Error('PRF unavailable')
  const raw = bytes(result.output)
  if (raw.length !== 32) throw new Error('Invalid PRF result')
  try {
    const context = JSON.stringify(['Photos unlock', origin, user, result.id, url(salt)])
    const key = (await sodium()).crypto_generichash(32, context, requireKey(raw))
    return { key, context, id: result.id }
  } finally {
    raw.fill(0)
  }
}

export async function createPasskey(user: string) {
  const origin = siteOrigin()
  const salt = random()
  const result = await derive(user, origin, salt)
  return {
    async wrap(master: VaultKey) {
      const s = await sodium()
      if (origin !== siteOrigin()) throw new Error('Account changed')
      const wrapped = base64(seal(s, requireKey(result.key), requireKey(master), result.context))
      remember(user, result.id)
      return JSON.stringify({ id: result.id, salt: base64(salt), wrapped })
    },
    clear() { result.key.fill(0) },
  }
}

export async function unlockPasskey(user: string, packets: string[], skip = 0) {
  let saved: Passkey[] = packets.map((packet) => JSON.parse(packet))
  if (!saved.length || saved.some(({ id }) => !id || !/^[A-Za-z0-9_-]{1,1400}$/.test(id))) throw new Error('Invalid credential')
  if (import.meta.env.VITE_NATIVE) {
    let known = ''
    try {
      known = localStorage.getItem(flag(user)) ?? ''
    } catch {}
    saved = [...saved].reverse().sort((a, b) => Number(b.id === known) - Number(a.id === known))
    saved = [saved[skip % saved.length]]
  }
  const targets = saved.map(({ id, salt }) => ({ id, salt: decode(salt, 32) }))
  const result = await derive(user, siteOrigin(), targets[0].salt, targets)
  try {
    const { wrapped } = saved.find(({ id }) => id === result.id)!
    const key = open(await sodium(), result.key, decode(wrapped, 72), result.context)
    remember(user, result.id)
    return key
  } finally {
    result.key.fill(0)
  }
}
