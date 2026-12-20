const assert = require('node:assert/strict')
const fs = require('node:fs')
async function verify(original, encrypted) {
  const api = await import('../../frontend/src/vault/crypto.ts')
  const image = fs.readFileSync(original)
  const file = Uint8Array.from(fs.readFileSync(encrypted))
  const testKey = Uint8Array.from({ length: 32 }, (_, i) => i)
  const key = await crypto.subtle.importKey('raw', testKey, 'AES-GCM', true, ['decrypt'])
  assert.equal(Buffer.from(file.subarray(0, 4)).toString(), 'PHE2')
  const name = await api.encryptedName(key, new File([image], 'fixture'))
  assert.equal(Buffer.from(file.subarray(8, 72)).toString() + '.penc', name)
  const end = 8 + new DataView(file.buffer).getUint32(4)
  const preview = await api.decryptPreview(key, name, file.slice(8, end).buffer)
  assert.equal(preview.size, image.length)
  assert.equal(Buffer.from(preview.thumb, 'base64').readUInt16BE(), 0xffd8)
  const photo = await api.decryptOriginal(key, name, file.buffer)
  assert.ok(Buffer.from(photo).equals(image))
  assert.ok(preview.width > 0 && preview.height > 0)
  assert.equal(preview.mime.startsWith('video/'), original.endsWith('.mp4'))
  assert.equal(preview.duration > 0, original.endsWith('.mp4'))
  const renamed = await api.decryptBlob(key, 'renamed.penc', new Blob([file]))
  assert.ok(Buffer.from(await renamed.arrayBuffer()).equals(image))
  file[end - 1] ^= 1
  await assert.rejects(api.decryptPreview(key, name, file.slice(8, end).buffer))
  file[end - 1] ^= 1
  file[end] ^= 1
  await assert.rejects(api.decryptOriginal(key, name, file.buffer))
  console.log(
    'Verified native to web title, thumbnail, original, tamper detection for',
    image.length,
    'bytes.'
  )
}
verify(process.argv[2], process.argv[3]).catch((err) => {
  console.error(err.message)
  process.exitCode = 1
})
