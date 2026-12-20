const assert = require('node:assert/strict')
const fs = require('node:fs')
const ts = require('typescript')
const source = fs.readFileSync(__dirname + '/../../frontend/src/vault/crypto.ts', 'utf8')
const js = ts.transpileModule(source, {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
}).outputText
const api = {}
new Function('exports', js)(api)

async function verify(original, encrypted) {
  const image = fs.readFileSync(original)
  const file = Uint8Array.from(fs.readFileSync(encrypted))
  const testKey = Uint8Array.from({ length: 32 }, (_, i) => i)
  const key = await crypto.subtle.importKey('raw', testKey, 'AES-GCM', true, ['decrypt'])
  const name = await api.encryptedName(key, new File([image], 'fixture.jpg'))
  const end = 8 + new DataView(file.buffer).getUint32(4)
  const preview = await api.decryptPreview(key, name, file.slice(8, end).buffer)
  assert.equal(preview.size, image.length)
  assert.equal(Buffer.from(preview.thumb, 'base64').readUInt16BE(), 0xffd8)
  const photo = await api.decryptOriginal(key, name, file.buffer)
  assert.ok(Buffer.from(photo).equals(image))
  file[end - 1] ^= 1
  await assert.rejects(api.decryptPreview(key, name, file.slice(8, end).buffer))
  file[end] ^= 1
  await assert.rejects(api.decryptOriginal(key, name, file.buffer))
  console.log('Verified native to web title, thumbnail, original, tamper detection for', image.length, 'bytes.')
}
verify(process.argv[2], process.argv[3]).catch((err) => {
  console.error(err.message)
  process.exitCode = 1
})
