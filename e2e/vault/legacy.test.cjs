const test = require('node:test')
const assert = require('node:assert/strict')
const load = require('./load-client.cjs')

test('legacy copy verifies after a lost finish, rejects tampering, resumes once and preserves source', async () => {
  const api = await import('../../frontend/src/vault/crypto.ts')
  const key = crypto.getRandomValues(new Uint8Array(32))
  const source = new Blob(['fixture'], { type: 'application/octet-stream' })
  const row = {
    name: 'source', title: 'photo.jpg', blob: 'original', mime: 'image/jpeg',
    parent_node: 'folder', size: source.size, taken: '2026-01-02T00:00:00Z',
  }
  let abort, lock = false
  let body, title, uploads = 0, completed = 0, tamper = false, interrupted = true
  const session = {
    unlocked: { value: true },
    currentKey: () => key,
    vaultCall: async () => title ? [{ name: 'copy', title }] : [],
  }
  const transport = {
    privateFetch: async (url, options) => {
      if (url.endsWith('.original')) {
        if (lock) abort()
        return new Response(source)
      }
      if (url.endsWith('/uploads')) {
        uploads++
        return Response.json({ data: { mode: 'chunked', upload_id: 'temp' } })
      }
      body = options.body
      return Response.json({ data: { received: body.size } })
    },
    privateCall: async (method, args) => {
      if (method.endsWith('.pending')) return args.after || completed ? [] : [row]
      if (method.endsWith('.finish')) {
        title = args.title
        throw Error('Lost finish response')
      }
      if (method.endsWith('.verified') && args.copy === 'copy') completed++
    },
  }
  const cryptoApi = {
    ...api,
    encryptMedia: (k, file) => api.encryptMedia(k, file, async () => ({
      width: 1, height: 1, duration: 0, thumb: '/9j/2Q==',
    })),
  }
  const drive = load('resources/drive', {
    '../vault/crypto': cryptoApi,
    '../vault/session': session,
    '../vault/transport': transport,
    '../vault/media': { readEncrypted: async () => {
      if (interrupted) throw Error('Disconnected')
      return new Response(tamper ? body.slice(0, -1) : body)
    } },
  })
  let network = 'mobile', legacyWorker = false
  const { startLegacyCopy } = load('vault/legacy', {
    vue: { watch: (_, fn) => { abort = fn; return () => {} } },
    'frappe-ui': { toast: { warning() {} } },
    '@/boot/session': { getSessionUser: () => 'owner' },
    '../resources/drive': drive,
    '../native/backup': { photosBackup: () => ({ plugin: { getStatus: () => ({ network, legacyWorker }) } }) },
    './session': session,
    './crypto': api,
    './transport': transport,
  }, { localStorage: { getItem() {}, removeItem() {} } }, true)
  await startLegacyCopy('scope')
  assert.equal(uploads, 0)
  network = 'wifi'
  legacyWorker = true
  await startLegacyCopy('scope')
  assert.equal(uploads, 0)
  legacyWorker = false
  lock = true
  await startLegacyCopy('scope')
  assert.equal(uploads, 0)
  lock = false
  await startLegacyCopy('scope')
  assert.equal(uploads, 1)
  assert.equal(completed, 0)
  interrupted = false
  tamper = true
  await startLegacyCopy('scope')
  assert.equal(completed, 0)
  tamper = false
  await startLegacyCopy('scope')
  await startLegacyCopy('scope')
  assert.equal(uploads, 1)
  assert.equal(completed, 1)
  assert.equal(await source.text(), 'fixture')
})

test('web copy limits parallel reads, isolates videos and wraps a saved cursor to retry pending sources', async () => {
  const key = {}
  const rows = Array.from('abcdefg', (name) => ({
    name, title: name, blob: name, size: 1, taken: '2026-01-02T00:00:00Z',
    mime: name === 'e' ? 'video/mp4' : 'image/jpeg',
  }))
  const done = new Set()
  const reads = []
  let active = 0, retry = true, cursor = 'a'
  const { startLegacyCopy } = load('vault/legacy', {
    vue: { watch: () => () => {} },
    'frappe-ui': { toast: { warning: assert.fail } },
    '@/boot/session': { getSessionUser: () => 'owner' },
    './session': { unlocked: { value: true }, currentKey: () => key },
    './crypto': { supportedMime: () => true, encryptedName: async (_, file) => file.name },
    '../resources/drive': { verifyUpload: async (_, title) => title },
    './transport': {
      privateCall: async (method, args) => {
        if (method.endsWith('.pending')) return rows.filter(r => r.name > args.after && !done.has(r.name))
        done.add(args.node)
      },
      privateFetch: async (_, { body }) => {
        const { node } = JSON.parse(body)
        reads.push([node, ++active])
        await Promise.resolve()
        active--
        if (node === 'c' && retry) {
          retry = false
          throw Error('Disconnected')
        }
        return new Response(new Blob([node], { type: 'application/octet-stream' }))
      },
    },
  }, { localStorage: { getItem: () => cursor, removeItem: () => { cursor = '' } } })
  await startLegacyCopy('scope')
  assert.deepEqual(reads, [['b', 1], ['c', 2], ['d', 3], ['e', 1], ['f', 1], ['g', 2], ['a', 1], ['c', 2]])
  assert.equal(done.size, 7)
  assert.equal(cursor, '')
})
