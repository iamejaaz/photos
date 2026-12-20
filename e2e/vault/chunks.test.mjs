import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash, createHmac, randomBytes, randomUUID } from 'node:crypto'
import * as api from '../../frontend/src/vault/crypto.ts'

const metadata = async () => ({ width: 320, height: 240, duration: 2, thumb: '/9j/2Q==' })
const part = api.chunkBytes + 28
const media = (length) =>
  new File([Buffer.alloc(length, 42)], 'test.mp4', { type: 'video/mp4', lastModified: 1500000000000 })
const pack = (...parts) => new Blob(parts)

test('multi-chunk verification, substitution, order, length, MIME, key rotation and recovery', async () => {
  const pass = randomUUID()
  const { key, envelope, recovery } = await api.createVault(pass)
  const source = media(api.chunkBytes * 4 + 3)
  const file = await api.encryptMedia(key, source, metadata)
  const bytes = Buffer.from(await source.arrayBuffer())
  const digest = createHash('sha256').update(bytes).digest('hex')
  const id = createHmac('sha256', Buffer.from(await api.exportMaster(key), 'base64'))
    .update('PHE2:dedup:' + digest)
    .digest('hex')
  assert.equal(file.name, id + '.penc')
  const wrong = 'e'.repeat(64) + '.penc'
  const start = 8 + new DataView(await file.slice(0, 8).arrayBuffer()).getUint32(4)
  const packet = await file.slice(8, start).arrayBuffer()
  const header = file.slice(0, start)
  const first = file.slice(start, start + part)
  const second = file.slice(start + part, start + 2 * part)
  const tail = file.slice(start + 2 * part)
  const bad = (blob) => assert.rejects(api.decryptBlob(key, file.name, blob))
  await assert.rejects(api.decryptPreview(key, wrong, packet))
  await assert.rejects(api.decryptBlob(key, wrong, file))
  const altered = new Uint8Array(await file.arrayBuffer())
  altered[altered.length - 1] ^= 1
  await bad(pack(altered))
  new Uint8Array(packet)[packet.byteLength - 1] ^= 1
  await assert.rejects(api.decryptPreview(key, file.name, packet))
  await bad(file.slice(0, -1))
  await bad(pack(file, 'x'))
  await bad(pack('PHE1', file.slice(4)))
  await bad(pack(header, second, first, tail))
  await bad(pack(header, first, first, tail))
  const retry = await api.encryptMedia(key, source, metadata)
  assert.equal(retry.name, file.name)
  assert.ok(!Buffer.from(await retry.slice(72, 132).arrayBuffer()).equals(Buffer.from(packet.slice(64, 124))))
  await bad(pack(header, retry.slice(start, start + part), second, tail))
  const recovered = await api.unlockVault(envelope, recovery, true)
  const output = await api.decryptBlob(recovered, 'renamed.penc', file)
  assert.ok(bytes.equals(Buffer.from(await output.arrayBuffer())))
  assert.equal(output.type, 'video/mp4')
  const full = await api.encryptMedia(key, media(api.chunkBytes), metadata)
  assert.equal((await api.decryptBlob(key, full.name, full)).size, api.chunkBytes)
  await assert.rejects(api.encryptMedia(key, media(0), metadata))
  await assert.rejects(api.encryptMedia(key, new File(['a'], 'x.svg', { type: 'image/svg+xml' }), metadata))
  await assert.rejects(api.encryptMedia(key, media(4), async () => ({ ...(await metadata()), duration: 0 })))
})

test('legacy PHE1 ciphertext remains readable and authenticated', async () => {
  const { key } = await api.createVault(randomUUID())
  const original = randomBytes(240)
  const name = 'a'.repeat(64) + '.penc'
  const seal = async (kind, plain) => {
    const iv = randomBytes(12)
    const aad = Buffer.from('PHE1:' + kind + ':' + name)
    const sealed = await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: aad }, key, plain)
    return Buffer.concat([iv, Buffer.from(sealed)])
  }
  const preview = await seal(
    'preview',
    Buffer.from(
      JSON.stringify({
        name: 'legacy.jpg',
        mime: 'image/jpeg',
        date: 1,
        size: original.length,
        thumb: '/9j/2Q==',
      })
    )
  )
  const header = Buffer.alloc(8)
  header.write('PHE1')
  header.writeUInt32BE(preview.length, 4)
  const file = pack(header, preview, await seal('original', original))
  const opened = await api.decryptOriginal(key, name, await file.arrayBuffer())
  assert.ok(original.equals(Buffer.from(opened)))
  await assert.rejects(api.decryptBlob(key, 'other.penc', file))
  await assert.rejects(api.decryptBlob(key, name, file.slice(0, -1)))
})
