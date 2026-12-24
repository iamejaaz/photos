const assert = require('node:assert/strict')
const test = require('node:test')
const load = require('./load-client.cjs')

test('only a finished backup has an empty status label', () => {
  const { backupLabel } = load('native/backup', { './platform': { nativePlugin: () => null } })
  assert.equal(backupLabel({ storageUnavailable: true }), 'Backup paused')
  const active = { enabled: true, permission: 'granted', network: 'wifi', total: 10, done: 9, lastRun: 1 }
  assert.match(backupLabel(active), /items waiting/)
  assert.equal(backupLabel({ ...active, lastError: 'Interrupted' }), 'Backup paused')
  assert.match(backupLabel({ ...active, running: true }), /\{0\} of \{1\}/)
  assert.equal(backupLabel({ ...active, done: 10 }), '')
})

test('logout requests a site-scoped stop even when secure storage cannot identify the account', async () => {
  const stopped = []
  const plugin = {
    getStatus: async () => ({ storageUnavailable: true }),
    signOut: async ({ site }) => stopped.push(site),
  }
  const { stopSiteBackup } = load('native/backup', {
    './platform': { nativePlugin: () => async () => ({ plugin }) },
  })
  await stopSiteBackup('https://fixture.invalid')
  assert.deepEqual(stopped, ['https://fixture.invalid'])
})
