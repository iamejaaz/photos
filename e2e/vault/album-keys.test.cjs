const test = require('node:test')
const assert = require('node:assert/strict')
const load = require('./load-client.cjs')

test('only an invited device or complete public link can read an album, including after rotation', async () => {
  const api = await import('../../frontend/src/vault/crypto.ts')
  const [owner, viewer, other] = Array.from({length: 3}, () => crypto.getRandomValues(new Uint8Array(32)))
  let master = owner
  const photo = new File(['private'], 'image.jpg', { type: 'image/jpeg' })
  const media = await api.encryptMedia(master, photo, async () => ({
    width: 1, height: 1, duration: 0, thumb: '/9j/2Q==',
  }))
  const length = new DataView(await media.slice(0, 8).arrayBuffer()).getUint32(4)
  const preview = await media.slice(8, 8 + length).arrayBuffer()
  let state, recipient
  const session = { currentKey() { if (!master) throw Error('locked'); return master } }
  const transport = {
    privateFetch: async () => new Response(preview),
    privateCall: async (method, data) => {
      for (const key of [owner, viewer, other]) assert.ok(!JSON.stringify(data).includes(api.base64(key)))
      switch (method.split('.').pop()) {
        case 'register': if (master === viewer) recipient = data.public_key; return data
        case 'lookup': return recipient
        case 'recipient_keys': return Object.fromEntries(Object.keys(state.recipients).map((user) => [user, recipient]))
        case 'create': assert.notEqual(data.title, 'album'); state = { ...data, public: false, recipients: {} }; return 'album-id'
        case 'owner_state': return structuredClone(state)
        case 'share':
          if (data.principal === '$PUBLIC') state.public = true
          else state.recipients[data.principal] = data.packet
          return true
        case 'open_album': return { owner: master === owner, public: state.public, epoch: state.epoch,
                                    packet: state.recipients.viewer }
        case 'revoke':
          state = { ...state, title: data.title, public: false, epoch: data.new_epoch, items: data.items, recipients: data.recipients }
          return true
        default: assert.fail(method)
      }
    },
  }
  const album = load('vault/albums', {
    './contacts': { checkContact: async () => {}, checkAlbumOwner() {}, albumOwner() {}, keepAlbumOwner() {}, keepEpoch() {}, keepRotation() {} },
    './crypto': api, './session': session, './transport': transport,
    '../native/site': { siteOrigin: () => 'https://photos.invalid' },
  })
  master = viewer
  await album.registerSharing(viewer)
  master = owner
  const id = await album.createEncryptedAlbum('album', ['node'])
  await album.shareAlbumKey(id, 'viewer')
  await album.shareAlbumKey(id, '$PUBLIC')
  const url = new URL(await album.encryptedAlbumLink(id))
  assert.equal(url.search, '')
  assert.match(url.hash, /^#key=[A-Za-z0-9_-]{43}$/)
  async function read(access, node = 'node') {
    assert.equal(await album.readTitle(access, state.title), 'album')
    const wrap = { packet: state.items.node, context: album.albumContext(state.epoch, node) }
    const info = await api.decryptPreview(access.key, media.name, preview, wrap)
    assert.equal(info.name, photo.name)
    assert.equal(await (await api.decryptBlob(access.key, media.name, media, wrap)).text(), 'private')
  }
  await read(await album.openAlbum(id, ''))
  master = viewer
  const device = await album.openAlbum(id, '')
  await read(device)
  await assert.rejects(read(device, 'substituted'))
  master = other
  await assert.rejects(album.openAlbum(id, ''))
  master = null
  const guest = await album.openAlbum(id, url.hash)
  await read(guest)
  await assert.rejects(album.openAlbum(id, ''))
  master = owner
  await album.revokeAlbumKey(id, '$PUBLIC')
  await assert.rejects(read(guest))
  master = viewer
  await read(await album.openAlbum(id, ''))
})
