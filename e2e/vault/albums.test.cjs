const assert = require('node:assert/strict')
const test = require('node:test')
const vue = require('vue')
const load = require('./load-client.cjs')

test('only unenrolled accounts can opt into legacy album uploads', async () => {
  const user = vue.ref('owner')
  let message = { user: user.value, envelope: null }
  const identity = {
    '@/boot/session': { getSessionUser: () => user.value },
    '../native/site': { siteOrigin: () => 'https://fixture.invalid' },
  }
  const session = load('vault/session', { vue, ...identity, './transport': { privateCall: async () => message } })
  const sent = []
  let allowed = true
  const albums = load('resources/albums', {
    ...identity,
    '../vault/session': session,
    '../vault/transport': {
      privateCall: async (_, params) => allowed && { user: user.value, ...params },
      privateFetch: async (path, options) => {
        sent.push(path)
        assert.ok(options.body instanceof FormData)
        return Response.json({ message: [] })
      },
    },
  })
  const file = new File(['fixture'], 'legacy.jpg', { type: 'image/jpeg' })
  assert.equal(session.enrolled.value, null)
  assert.equal(await session.checkEnrollment(), false)
  await albums.collectUpload('album', file)
  await albums.findMe('album', file)
  assert.equal(sent.length, 2)
  allowed = false
  await assert.rejects(albums.collectUpload('album', file))
  await assert.rejects(albums.findMe('album', file))
  allowed = true
  message.envelope = 'wrapped'
  assert.equal(await session.checkEnrollment(), true)
  session.lock()
  await assert.rejects(albums.requireAlbumUpload('album', 'write'))
  await assert.rejects(albums.collectUpload('album', file))
  await assert.rejects(albums.findMe('album', file))
  assert.equal(sent.length, 2)
  await albums.findMe('album')
  assert.equal(sent.length, 3)
  user.value = 'other'
  assert.equal(session.enrolled.value, null)
  assert.equal(await session.checkEnrollment(), null)
})

test('personal uploads stay encrypted and album uploads need explicit consent and current access', async () => {
  const session = { enrolled: vue.ref(null), requestUnlock: async () => true }
  const file = new File(['fixture'], 'picture.jpg', { type: 'image/jpeg' })
  const events = []
  let account = 'one'
  let copies = 0
  let rejectInsert = false
  let confirmed = false
  let allowed = true
  const client = load('data/uploads', {
    vue,
    'frappe-ui': { toast: { warning() {} } },
    '../vault/session': session,
    '../vault/crypto': { supportedMime: () => true, labelled: (file) => file },
    '../resources/albums': {
      albumAccount: () => account,
      requireAlbumUpload: async () => { if (!allowed) throw new Error('No album access') },
      // The original insert succeeded, but the reply was lost. A repeated insert returns zero.
      addToAlbum: async (album, files) => {
        if (rejectInsert) {
          events.push([album, files])
          throw new Error('lost reply')
        }
        return 0
      },
      getAlbumFiles: async () => events.flatMap(([, files]) => files),
    },
    '../resources/drive': {
      uploadLegacyFile: async () => { copies++; return 'legacy' },
      uploadFile: async () => 'encrypted',
    },
    '../resources/photos': { getUploadFolder: async () => 'photos' },
  }, { confirm: () => confirmed })
  assert.deepEqual(await client.uploadPhotos([file], 'album'), [])
  session.enrolled.value = false
  assert.deepEqual(await client.uploadPhotos([file], 'album'), [])
  assert.deepEqual(await client.uploadPhotos([file]), ['encrypted'])
  confirmed = true
  allowed = false
  assert.deepEqual(await client.uploadPhotos([file], 'album'), [])
  assert.equal(client.upload.items[0].status, 'failed')
  allowed = true
  rejectInsert = true
  assert.deepEqual(await client.uploadPhotos([file], 'album'), [])
  assert.equal(copies, 1)
  const retry = () => new Promise((resolve) => {
    const off = client.onUploaded(() => {
      if (!client.upload.active) {
        off()
        resolve()
      }
    })
    client.retryUploads()
  })
  rejectInsert = false
  account = 'other'
  await retry()
  assert.equal(client.upload.items[0].status, 'failed')
  account = 'one'
  await retry()
  assert.equal(client.upload.items[0].status, 'done')
  assert.equal(copies, 1)
  session.enrolled.value = true
  assert.deepEqual(await client.uploadPhotos([file], 'album'), [])
  assert.deepEqual(events, [['album', ['legacy']]])
})

test('Takeout requires consent and current confirmation of a legacy account for each part', async () => {
  const sent = []
  let consent = false
  let enabled = null
  const { startTakeout, takeout } = load('data/imports', {
    '../resources/takeout': { createImport: async (files) => ({ files }) },
    vue,
    '../vault/session': { enrolled: vue.ref(false), checkEnrollment: async () => enabled },
    '../resources/photos': { getUploadFolder: async () => 'photos' },
    '../resources/drive': {
      errorText: String,
      uploadLegacyFile(file) { sent.push(file.name); enabled = true; return 'node' },
    },
  }, { confirm: () => consent })
  const zip = new File(['fixture'], 'part.zip')
  await startTakeout([zip])
  consent = true
  await startTakeout([zip])
  assert.deepEqual(sent, [])
  enabled = false
  await startTakeout([zip, zip])
  assert.deepEqual(sent, ['part.zip'])
  assert.equal(takeout.job, null)
  enabled = false
  await startTakeout([zip])
  assert.deepEqual(takeout.job.files, ['node'])
})

test('encrypted albums use wrapped file keys and fragment links without a plaintext fallback', async () => {
  const legacy = []
  const files = ['node']
  const albums = load('resources/albums', {
    'frappe-ui': { call: async (name) => legacy.push(name) },
    '../native/site': { siteOrigin: () => 'https://fixture.invalid' },
    '../vault/albums': {
      createEncryptedAlbum: async (_, items, link) => {
        assert.deepEqual(items, files)
        return link ? 'public' : 'private'
      },
      addEncryptedFiles: async () => { throw new Error('Locked') },
      encryptedAlbumLink: async (id) => 'https://fixture.invalid/photos/albums/' + id + '#key=test',
    },
  })
  assert.equal(await albums.createAlbum('Title', files, true), 'private')
  assert.equal(await albums.createShareLink(files, true), 'public')
  assert.equal(await albums.shareUrl('public', true), 'https://fixture.invalid/photos/albums/public#key=test')
  await assert.rejects(albums.addToAlbum('private', files, true), /Locked/)
  assert.deepEqual(legacy, [])
  await albums.addToAlbum('plain', files)
  assert.deepEqual(legacy, ['photos.api.albums.add_to_album'])
})
