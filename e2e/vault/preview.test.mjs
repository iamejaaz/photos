import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { decryptPreview } from '../../frontend/src/vault/crypto.ts'

const fixtures = new URL('../../mobile/android/app/src/androidTest/resources/phe2-previews.json', import.meta.url)

async function seal(key, context, bytes) {
  const iv = crypto.getRandomValues(new Uint8Array(12))
  const params = { name: 'AES-GCM', iv, additionalData: Buffer.from(context) }
  return Buffer.concat([iv, Buffer.from(await crypto.subtle.encrypt(params, key, bytes))])
}

test('PHE2 preview contract shared with Android and iOS', async () => {
  const id = 'a'.repeat(64)
  const generate = () => crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, true, ['encrypt', 'decrypt'])
  const master = await generate()
  for (const { valid, metadata } of JSON.parse(readFileSync(fixtures))) {
    const key = await generate()
    const wrapped = await seal(master, 'PHE2:key:' + id, await crypto.subtle.exportKey('raw', key))
    const payload = await seal(key, 'PHE2:preview:' + id, Buffer.from(JSON.stringify(metadata)))
    const packet = new Blob([id, wrapped, payload])
    const preview = decryptPreview(master, id + '.penc', await packet.arrayBuffer())
    if (valid) assert.deepEqual(await preview, metadata)
    else await assert.rejects(preview)
  }
})
