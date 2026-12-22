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

async function request(user: string, salt: Uint8Array, id?: string): Promise<Result> {
  if (!supportsPasskeys()) throw new Error('Unavailable')
  const host = new URL(siteOrigin()).hostname
  const challenge = random()
  const handle = id ? bytes(id) : random()
  const create = !id
  const extensions = { prf: { eval: { first: salt } } }
  const options = create ? {
    rp: { id: host, name: 'Photos' },
    user: { id: handle, name: user, displayName: user },
    pubKeyCredParams: [{ type: 'public-key', alg: -7 }, { type: 'public-key', alg: -257 }],
    authenticatorSelection: { residentKey: 'required', userVerification: 'required' },
    attestation: 'none', challenge, extensions,
  } : {
    rpId: host, challenge, allowCredentials: [{ type: 'public-key', id: handle }],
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

async function derive(user: string, origin: string, salt: Uint8Array, id?: string): Promise<{ key: VaultKey; context: string; id: string }> {
  let result = await request(user, salt, id)
  if (!result.id || (id && result.id !== id)) throw new Error('Incorrect credential')
  if (!id && !result.output) return derive(user, origin, salt, result.id)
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
      return JSON.stringify({ id: result.id, salt: base64(salt), wrapped })
    },
    clear() { result.key.fill(0) },
  }
}

export async function unlockPasskey(user: string, packet: string) {
  const { id, salt, wrapped }: Passkey = JSON.parse(packet)
  if (!id || !/^[A-Za-z0-9_-]{1,1400}$/.test(id)) throw new Error('Invalid credential')
  const result = await derive(user, siteOrigin(), decode(salt, 32), id)
  try {
    return open(await sodium(), result.key, decode(wrapped, 72), result.context)
  } finally {
    result.key.fill(0)
  }
}
