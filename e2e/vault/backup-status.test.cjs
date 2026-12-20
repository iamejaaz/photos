const assert = require('node:assert/strict')
const test = require('node:test')
const load = require('./load-client.cjs')

test('only a finished backup has an empty status label', () => {
  const { backupLabel } = load('native/backup', { './platform': { nativePlugin: () => null } })
  const active = { enabled: true, permission: 'granted', network: 'wifi', total: 10, done: 9 }
  assert.match(backupLabel(active), /items waiting/)
  assert.equal(backupLabel({ ...active, lastError: 'Interrupted' }), 'Backup paused')
  assert.match(backupLabel({ ...active, running: true }), /Backing up/)
  assert.equal(backupLabel({ ...active, done: 10 }), '')
})
