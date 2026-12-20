const assert = require('node:assert/strict')
const test = require('node:test')
const vue = require('vue')
const load = require('./load-client.cjs')

function fixture(request, read) {
  const key = {}
  const session = { unlocked: vue.ref(true), currentKey: () => key }
  const media = load('vault/media', {
    vue,
    './session': session,
    './transport': {
      privateFetch:
        read ||
        (async (url) =>
          new Response(url.split('=')[1], {
            headers: { 'Content-Type': 'application/octet-stream' },
          })),
    },
    './crypto': {
      base64: (b) => Buffer.from(b).toString('base64'),
      decryptPreview: async (_, title, bytes) => ({
        name: new TextDecoder().decode(bytes),
        thumb: title,
        date: 1,
        mime: 'image/jpeg',
      }),
    },
  })
  const photos = load('resources/photos', {
    '../vault/session': session,
    '../vault/media': media,
    'frappe-ui': { call: (url, params) => request({ params }), frappeRequest: request },
  })
  const { createFeed } = load('data/feed', {
    vue,
    '../resources/photos': photos,
    '../resources/drive': { errorText: String },
  })
  return { ...media, handle: createFeed('timeline', { search: 'absent' }) }
}

const row = (name) => ({ name, file_name: name + '.penc', encrypted: 1 })
const page = (names, next = 0) => ({ rows: names.map(row), next_start: next, has_next: !!next })

test('replacing a search aborts pagination and ignores late responses', async () => {
  let calls = 0,
    signal
  const first = Promise.withResolvers()
  const { handle } = fixture(async (opts) => {
    assert.ok(!('search' in opts.params))
    assert.equal(opts.params.local_search, 1)
    if (++calls === 1) {
      signal = opts.signal
      return first.promise
    }
    return page(['match'])
  })
  const stale = handle.reload()
  handle.feed.params.search = 'match'
  await handle.reload()
  first.resolve(page(['other'], 1))
  await stale
  assert.ok(signal.aborted)
  assert.equal(calls, 2)
  assert.deepEqual(
    handle.feed.rows.map((r) => r.name),
    ['match']
  )
})

test('clearing search interrupts all in-flight previews and no further work is scheduled', async () => {
  let aborted = 0,
    reads = 0
  const start = Promise.withResolvers()
  const { handle } = fixture(
    async () => page(Array.from({ length: 120 }, (_, i) => 'file' + i)),
    (_, { signal }) =>
      new Promise((resolve, reject) => {
        if (++reads === 6) start.resolve()
        signal.addEventListener('abort', () => {
          aborted++
          reject(signal.reason)
        })
      })
  )
  const work = handle.reload()
  await start.promise
  handle.cancel()
  await work
  assert.equal(reads, 6)
  assert.equal(aborted, reads)
  assert.equal(handle.feed.error, null)
})

test('search discards non-matches, releases hits on cancellation and preserves timeline thumbnails', async () => {
  const { handle, hydrate, localSource } = fixture(async ({ params }) =>
    params.start < 12 ? page(['miss' + params.start], params.start + 1) : page(['hit', 'hit-timeline'])
  )
  await hydrate([row('hit-timeline')])
  handle.feed.params.search = 'hit'
  await handle.reload()
  assert.equal(handle.feed.rows.length, 2)
  for (let i = 0; i < 12; i++) assert.equal(localSource('miss' + i, true), undefined)
  assert.match(localSource('hit', true), /hit.penc$/)
  handle.cancel()
  assert.equal(localSource('hit', true), undefined)
  assert.match(localSource('hit-timeline', true), /hit-timeline.penc$/)
})
