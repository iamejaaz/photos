import test from 'node:test'
import assert from 'node:assert/strict'
import load from './load-client.cjs'
import * as api from '../../frontend/src/vault/crypto.ts'

test('passkey wraps on web and unlocks through both native encodings', async () => {
  const user = 'fixture@example.com'
  const master = crypto.getRandomValues(new Uint8Array(32))
  const id = Buffer.from([251, 255, 9])
  const output = crypto.getRandomValues(new Uint8Array(32))
  let origin = 'https://example.com'
  let enabled = true
  const imports = { './crypto': api, '../native/site': { siteOrigin: () => origin } }
  const credentials = {
    create: () => ({ rawId: id, getClientExtensionResults: () => ({}) }),
    get: ({ publicKey }) => {
      assert.equal(publicKey.userVerification, 'required')
      assert.deepEqual(Buffer.from(publicKey.allowCredentials[0].id), id)
      return { rawId: id, getClientExtensionResults: () => enabled ? { prf: { results: { first: output.buffer } } } : {} }
    },
  }
  const web = load('vault/passkey', imports, { PublicKeyCredential: {}, navigator: { credentials } })
  const credential = await web.createPasskey(user)
  const packet = await credential.wrap(master)
  credential.clear()
  await assert.rejects(credential.wrap(master))
  assert.deepEqual(Object.keys(JSON.parse(packet)).sort(), ['id', 'salt', 'wrapped'])
  for (const encoding of ['base64', 'base64url']) {
    const plugin = { passkey({ request, salt }) {
      assert.equal(JSON.parse(request).extensions.prf.eval.first, Buffer.from(salt, 'base64').toString('base64url'))
      return { id: id.toString(encoding), output: Buffer.from(output).toString(encoding) }
    } }
    const app = load('vault/passkey', { ...imports, '../native/shell': { photosShell: () => ({ plugin }) } }, {}, true)
    assert.deepEqual(await app.unlockPasskey(user, [packet]), master)
  }
  const id2 = Buffer.from([1, 2, 3])
  const prf = { prf: { results: { first: crypto.getRandomValues(new Uint8Array(32)).buffer } } }
  const other = load('vault/passkey', imports, { PublicKeyCredential: {}, navigator: { credentials: {
    create: () => ({ rawId: id2, getClientExtensionResults: () => prf }),
    get: ({ publicKey }) => {
      const ids = [id, id2].map((value) => value.toString('base64url'))
      assert.deepEqual(publicKey.allowCredentials.map((entry) => Buffer.from(entry.id).toString('base64url')), ids)
      assert.deepEqual(Object.keys(publicKey.extensions.prf.evalByCredential), ids)
      return { rawId: id2, getClientExtensionResults: () => prf }
    },
  } } })
  const added = await (await other.createPasskey(user)).wrap(master)
  assert.deepEqual(await other.unlockPasskey(user, [packet, added]), master)
  await assert.rejects(web.unlockPasskey('other@example.com', [packet]))
  await assert.rejects(web.unlockPasskey(user, [JSON.stringify({ ...JSON.parse(packet), wrapped: 'A'.repeat(96) })]))
  origin = 'https://another.example.com'
  await assert.rejects(web.unlockPasskey(user, [packet]))
  enabled = false
  await assert.rejects(web.createPasskey(user), /PRF unavailable/)
})
