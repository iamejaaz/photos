const assert = require('node:assert/strict')
const test = require('node:test')
const vue = require('vue')
const load = require('./load-client.cjs')

test('only unenrolled accounts can opt into legacy album uploads', async () => {
  const user = vue.ref('owner')
  let message = { user: user.value, envelope: null }
  const session = load('vault/session', {
    vue,
    '@/boot/session': { getSessionUser: () => user.value },
    '../native/site': { siteOrigin: () => 'https://fixture.invalid' },
    './transport': { privateFetch: async () => Response.json({ message }) },
  })
  const sent = []
  let allowed = true
  const albums = load('resources/albums', {
    '../vault/session': session,
    '@/boot/session': { getSessionUser: () => user.value },
    '../native/site': { siteOrigin: () => 'https://fixture.invalid' },
    '../vault/transport': {
      privateFetch: async (path, options) => {
        if (path.endsWith('.album_upload_access')) {
          const { album, operation } = JSON.parse(options.body)
          return Response.json({ message: allowed && { user: user.value, operation, album } })
        }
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
    '../vault/crypto': { supportedMime: () => true },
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
      uploadUnencryptedAlbumFile: async () => { copies++; return 'legacy' },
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
