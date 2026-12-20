import sodium from 'libsodium-wrappers-sumo'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { decryptPreview } from '../../frontend/src/vault/crypto.ts'

const fixtures = new URL('../../mobile/android/app/src/androidTest/resources/phs1-previews.json', import.meta.url)

function seal(key, context, bytes) {
  const nonce = sodium.randombytes_buf(24)
  return Buffer.concat([nonce, sodium.crypto_aead_xchacha20poly1305_ietf_encrypt(bytes, context, null, nonce, key)])
}

test('PHS1 preview contract shared with Android and iOS', async () => {
  const id = 'a'.repeat(64)
  await sodium.ready
  const master = sodium.randombytes_buf(32)
  for (const { valid, metadata } of JSON.parse(readFileSync(fixtures))) {
    const key = sodium.randombytes_buf(32)
    const wrapped = seal(master, 'PHS1:key:' + id, key)
    const payload = seal(key, 'PHS1:preview:' + id, Buffer.from(JSON.stringify(metadata)))
    const packet = new Blob([id, wrapped, payload])
    const preview = decryptPreview(master, id + '.penc', await packet.arrayBuffer())
    if (valid) assert.deepEqual(await preview, metadata)
    else await assert.rejects(preview)
  }
})
