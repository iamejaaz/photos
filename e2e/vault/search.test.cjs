const assert = require('node:assert/strict')
const test = require('node:test')
const vue = require('vue')
const load = require('./load-client.cjs')

function fixture(request, read, unlocked = true, enrolled = true) {
  const key = {}
  const session = { unlocked: vue.ref(unlocked), checkEnrollment: async () => enrolled, currentKey: () => key, settled: async () => {} }
  const kept = { keepRows() {}, keptRows: async () => [] }
  const media = load('vault/media', {
    vue,
    './session': session,
    './packets': { savedPacket: async () => undefined, savedPackets: async () => new Map(), savePacket() {} },
    './transport': {
      privateFetch: async (url, options) =>
        url.endsWith('.previews')
          ? new Response(null, { status: 404 })
          : read
            ? read(url, options)
            : new Response(url.split('=')[1], {
                headers: { 'Content-Type': 'application/octet-stream' },
              }),
    },
    './crypto': {
      base64: (b) => Buffer.from(b).toString('base64'),
      decryptPreview: async (_, title, bytes) => ({
        name: new TextDecoder().decode(bytes),
        thumb: btoa(title),
        date: Date.UTC(2025, 9, 3),
        mime: title.startsWith('video') ? 'video/mp4' : 'image/jpeg',
      }),
    },
  })
  const photos = load('resources/photos', {
    vue,
    '../data/kept': kept,
    '../vault/session': session,
    '../vault/media': media,
    'frappe-ui': { call: (url, params) => request({ params }), frappeRequest: request },
  })
  const { createFeed } = load('data/feed', {
    vue,
    '../resources/photos': photos,
    '../vault/media': media,
    '../vault/session': session,
    './kept': kept,
    '../utils': load('utils', { dayjs: { default: require('dayjs') } }),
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
  const still = async (name) => (await fetch(localSource(name, true))).text()
  assert.equal(await still('hit'), 'hit.penc')
  handle.cancel()
  assert.equal(localSource('hit', true), undefined)
  assert.equal(await still('hit-timeline'), 'hit-timeline.penc')
})

test('only confirmed legacy accounts use full server search', async () => {
  for (const enrolled of [true, null, false]) {
    const requests = []
    const { handle } = fixture(async ({ params }) => {
      if (!('limit' in params || 'search' in params)) return []
      requests.push(params)
      return { rows: [], has_next: false }
    }, undefined, false, enrolled)
    handle.feed.params.search = 'Ada in Paris October 2025'
    await handle.reload()
    assert.equal(requests.length, 1)
    assert.equal(requests[0].search, enrolled === false ? handle.feed.params.search : undefined)
    assert.equal(requests[0].local_search, enrolled === false ? undefined : 1)
    assert.equal(requests[0].encrypted, undefined)
  }
})

test('private search combines media type, year, month and dates with local and legacy fields', async () => {
  const requests = []
  const { handle } = fixture(async ({ params }) => {
    requests.push(params)
    const result = page(['video-sunset', 'photo-sunset'])
    result.search_ranges = { 'last year': ['2025-01-01', '2025-12-31'] }
    result.rows.push({
      name: 'legacy', file_name: 'trip.mp4', mime_type: 'video/mp4', taken: '2025-10-08',
      place: 'Paris', search_terms: ['Ada Lovelace', 'sunset', 'Eiffel Tower', 'receipt'],
    })
    return result
  })
  for (const [search, expected] of [
    ['videos 2025', ['legacy', 'video-sunset']],
    ['sunset oct last year', ['legacy', 'video-sunset', 'photo-sunset']],
    ['Ada Lovelace in Paris receipt', ['legacy']],
    ['videos 2024', []],
  ]) {
    handle.feed.params.search = search
    await handle.reload()
    assert.deepEqual(handle.feed.rows.map((r) => r.name), expected)
    assert.ok(handle.feed.rows.every((r) => !r.search_terms))
    assert.equal(requests.at(-1).search, undefined)
    assert.equal(requests.at(-1).encrypted, 1)
  }
})

test('an empty private search pauses after 120 rows and resumes at the next page', async () => {
  const starts = []
  const { handle } = fixture(async ({ params }) => {
    starts.push(params.start)
    return params.start ? page(['later']) : page(Array.from({ length: 120 }, (_, i) => 'miss' + i), 120)
  })
  handle.feed.params.search = 'later'
  await handle.reload()
  assert.ok(handle.feed.searchPaused)
  await handle.loadMore()
  assert.deepEqual(starts, [0])
  await handle.retryMore()
  assert.deepEqual(starts, [0, 120])
  assert.equal(handle.feed.rows[0].name, 'later')
  assert.ok(!handle.feed.searchPaused)
})

test('native offline storage skips search URLs and bodies but retains ordinary timeline pages', async (t) => {
  const { setOfflineUser, readThrough } = load('native/offline', { vue })
  setOfflineUser('fixture@example.com')
  const previous = global.caches
  t.after(() => {
    if (previous === undefined) delete global.caches
    else global.caches = previous
  })
  let opened = 0
  global.caches = { open: async () => {
    opened++
    return { put() {} }
  } }
  const timeline = 'https://fixture.invalid/api/method/photos.api.photos.timeline'
  const send = async () => new Response('{}')
  await readThrough(timeline.replace('timeline', 'get_details'), '{"album":"shared"}', send)
  await readThrough(timeline, '{"local_search":1}', send)
  await readThrough(timeline, '{"search":"Ada"}', send)
  await readThrough(timeline + '?search=Ada', '', send)
  await readThrough(timeline + '?local_search=1', '', send)
  assert.equal(opened, 0)
  await readThrough(timeline, '{"start":0}', send)
  assert.equal(opened, 1)
  await readThrough(timeline.replace('photos.timeline', 'albums.album_photos'), '{"album":"shared"}', send)
  assert.equal(opened, 2)
})
