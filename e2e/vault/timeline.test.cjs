const assert = require('node:assert/strict')
const test = require('node:test')
const vue = require('vue')
const load = require('./load-client.cjs')
const utils = load('utils', { dayjs: { default: require('dayjs') } })

function timeline(pages) {
  const offsets = []
  const { createFeed } = load('data/feed', {
    vue,
    '../utils': utils,
    '../resources/drive': { errorText: String },
    '../vault/media': { hydrate: async (rows) => rows },
    '../vault/session': { settled: async () => {}, unlocked: vue.ref(true) },
    './kept': { keepRows() {}, keptRows: async () => [] },
    '../resources/photos': {
      async fetchPage(_, { start }) {
        offsets.push(start)
        return pages.shift()
      },
    },
  })
  return { ...createFeed('timeline'), offsets }
}

// Hydrated previews carry UTC dates. Legacy rows carry server wall time.
const capture = (name, day, hour) => ({
  name, encrypted: 1, taken: new Date(2025, 0, day, hour).toISOString(),
})
const old = capture('old', 1, 8)
const recent = capture('recent', 2, 9)
const latest = capture('latest', 2, 10)
const legacy = { name: 'legacy', taken: '2024-12-31 14:00:00' }

test('mixed timeline groups local capture days across server pages and refreshes', async () => {
  const { feed, loadMore, offsets, refresh, remove } = timeline([
    { rows: [old, recent], next_start: 2, has_next: true },
    { rows: [legacy, old, latest], next_start: 5, has_next: false },
    { rows: [old, recent, legacy, latest], next_start: 4, has_next: false },
  ])
  await loadMore()
  await loadMore()
  assert.deepEqual(feed.rows.map(r => r.name), ['latest', 'recent', 'old', 'legacy'])
  assert.equal(feed.nextStart, 5)
  assert.deepEqual(utils.dayGroups(feed.rows).map(g => g.key), ['2025-01-02', '2025-01-01', '2024-12-31'])
  assert.deepEqual(utils.timelineMonths(feed.rows), [
    { year: 2025, month: 1, count: 3 },
    { year: 2024, month: 12, count: 1 },
  ])
  remove(['legacy'])
  assert.equal(utils.timelineMonths(feed.rows).length, 1)
  await refresh()
  assert.deepEqual(offsets, [0, 2, 0])
  assert.deepEqual(feed.rows.map(r => r.name), ['latest', 'recent', 'old', 'legacy'])
})

test('a hidden timeline cancels previews and coalesces migration refreshes until resumed', async () => {
  const blocked = Promise.withResolvers()
  const handle = timeline([
    blocked.promise,
    { rows: [recent], next_start: 1, has_next: false },
    { rows: [latest, recent], next_start: 2, has_next: false },
  ])
  const first = handle.loadMore()
  await new Promise(setImmediate)
  handle.pause()
  await handle.loadMore()
  await handle.refresh()
  await handle.refresh()
  assert.deepEqual(handle.offsets, [0])
  await handle.resume()
  blocked.resolve({ rows: [old], next_start: 1, has_next: false })
  await first
  assert.deepEqual(handle.feed.rows.map(r => r.name), ['recent'])
  handle.pause()
  await handle.resume()
  assert.deepEqual(handle.offsets, [0, 0])
  await handle.refresh()
  assert.deepEqual(handle.feed.rows.map(r => r.name), ['latest', 'recent'])
})
