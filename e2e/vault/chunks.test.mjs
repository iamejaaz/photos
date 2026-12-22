import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash, createHmac, randomUUID } from 'node:crypto'
import * as api from '../../frontend/src/vault/crypto.ts'

const metadata = async () => ({ width: 320, height: 240, duration: 2, thumb: '/9j/2Q==' })
const part = api.chunkBytes + 17
const media = (length) =>
  new File([Buffer.alloc(length, 42)], 'test.mp4', { type: 'video/mp4', lastModified: 1500000000000 })
const pack = (...parts) => new Blob(parts)

test('multi-chunk verification, substitution, order, length, MIME, key rotation and recovery', async () => {
  const pass = randomUUID()
  const { key, envelope, recovery } = await api.createVault(pass)
  const swapped = { ...JSON.parse(envelope), recovery: JSON.parse(envelope).pass }
  await assert.rejects(api.unlockVault(JSON.stringify(swapped), recovery, true))
  const source = media(api.chunkBytes * 4 + 3)
  const file = await api.encryptMedia(key, source, metadata)
  const bytes = Buffer.from(await source.arrayBuffer())
  const digest = createHash('sha256').update(bytes).digest('hex')
  const id = createHmac('sha256', key)
    .update('PHS1:dedup:' + digest)
    .digest('hex')
  assert.equal(file.name, id + '.penc')
  const wrong = 'e'.repeat(64) + '.penc'
  const start = 24 + 8 + new DataView(await file.slice(0, 8).arrayBuffer()).getUint32(4)
  const packet = await file.slice(8, start - 24).arrayBuffer()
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
  await bad(pack('PHE2', file.slice(4)))
  await assert.rejects(api.unlockVault(JSON.stringify({ ...JSON.parse(envelope), v: 1 }), pass))
  await bad(pack(file.slice(0, start - 24), Buffer.alloc(24), file.slice(start)))
  await bad(pack(header, second, first, tail))
  await bad(pack(header, first, first, tail))
  const retry = await api.encryptMedia(key, source, metadata)
  assert.equal(retry.name, file.name)
  assert.ok(!Buffer.from(await retry.slice(72, 144).arrayBuffer()).equals(Buffer.from(packet.slice(64, 136))))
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
  const interrupted = api.encryptMedia(key, source, metadata)
  key.fill(0)
  await assert.rejects(interrupted, /locked/)
})
