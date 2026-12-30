const assert = require('node:assert/strict')
const test = require('node:test')
const load = require('./load-client.cjs')

test('verify duplicate contents on reselect, retry, conflict and within the same batch', async () => {
  const api = await import('../../frontend/src/vault/crypto.ts')
  const { key } = await api.createVault(crypto.randomUUID())
  const metadata = async () => ({ width: 320, height: 240, duration: 2, thumb: '/9j/2Q==' })
  const codec = { ...api, encryptMedia: (key, file) => api.encryptMedia(key, file, metadata) }
  const file = () => new File(['fixture'], 'test.mp4', { type: 'video/mp4' })
  const title = await api.encryptedName(key, file())
  const checksum = require('node:crypto').createHash('sha256').update('fixture').digest('hex')
  assert.equal(await api.copyName(key, checksum), title)
  const row = { name: 'node', title, parent_node: 'photos' }
  let uploads = 0,
    reads = 0,
    remote,
    race = false
  const session = {
    enrolled: { value: true },
    currentKey: () => key,
    requestUnlock: async () => true,
    vaultCall: async (method, params) => {
      if (method === 'missing') return remote && !race ? [] : [title]
      assert.equal(method, 'library')
      assert.equal(params.title, title)
      return remote ? [row] : []
    },
  }
  const privateFetch = async (url, options) => {
    if (url.endsWith('/uploads')) {
      if (race) throw new Error('Conflict')
      uploads++
      return Response.json({ data: { mode: 'chunked', upload_id: 'test' } })
    }
    if (url.endsWith('/chunk?offset=0')) {
      remote = options.body
      return Response.json({ data: { received: remote.size } })
    }
    if (url.endsWith('/finish')) return Response.json({ data: { ...row, size: remote.size } })
    assert.ok(url.endsWith('vault.original?node=node'))
    reads++
    return new Response(remote, { headers: { 'Content-Type': 'application/octet-stream' } })
  }
  const media = load('vault/media', {
    vue: { watch() {} },
    './session': session,
    './packets': { savedPacket: async () => undefined, savedPackets: async () => new Map(), savePacket() {} },
    './transport': { privateFetch },
    './crypto': codec,
  })
  const drive = load('resources/drive', {
    '@/boot/session': { getSessionUser: () => 'user' },
    '../vault/media': media,
    '../vault/session': session,
    '../vault/crypto': codec,
    '../vault/transport': { privateFetch },
  })
  const { uploadPhotos, upload, retryUploads, onUploaded } = load('data/uploads', {
    '../vault/session': session,
    '../vault/crypto': codec,
    '../resources/drive': drive,
    '../resources/photos': { getUploadFolder: async () => 'photos' },
    vue: { reactive: (obj) => obj, watch: () => {} },
    'frappe-ui': {},
  })
  const status = () => upload.items.map((item) => item.status)
  assert.deepEqual(await uploadPhotos([file(), file()]), ['node'])
  assert.deepEqual(status(), ['done', 'skipped'])
  assert.equal(reads, 1)
  await uploadPhotos([file()])
  assert.deepEqual(status(), ['skipped'])
  assert.equal(reads, 2)
  const good = remote
  remote = good.slice(0, -1)
  await uploadPhotos([file(), file()])
  assert.deepEqual(status(), ['failed', 'failed'])
  race = true
  await uploadPhotos([file()])
  assert.deepEqual(status(), ['failed'])
  remote = good
  assert.deepEqual(await uploadPhotos([file()]), ['node'])
  assert.deepEqual(status(), ['done'])
  assert.equal(uploads, 1)
  race = false
  remote = good.slice(0, -1)
  await uploadPhotos([file()])
  assert.deepEqual(status(), ['failed'])
  remote = undefined
  const finished = new Promise((resolve) => onUploaded((fresh) => fresh && resolve()))
  retryUploads()
  await finished
  assert.deepEqual(status(), ['done'])
  assert.equal(uploads, 2)
})
