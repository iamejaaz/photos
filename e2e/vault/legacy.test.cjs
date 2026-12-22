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
  let network = 'mobile'
  const { startLegacyCopy } = load('vault/legacy', {
    vue: { watch: (_, fn) => { abort = fn; return () => {} } },
    'frappe-ui': { toast: { warning() {} } },
    '@/boot/session': { getSessionUser: () => 'owner' },
    '../resources/drive': drive,
    '../native/backup': { photosBackup: () => ({ plugin: { getStatus: () => ({ network }) } }) },
    './session': session,
    './crypto': api,
    './transport': transport,
  }, { localStorage: { getItem() {}, removeItem() {} } }, true)
  await startLegacyCopy('scope')
  assert.equal(uploads, 0)
  network = 'wifi'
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
