const test = require('node:test')
const assert = require('node:assert/strict')
const load = require('./load-client.cjs')

test('mobile remembers by default, authenticates mode changes and forgets on logout', async () => {
  const site = 'https://photos.example.test'
  const storage = new Map()
  const localStorage = {
    getItem: (name) => storage.get(name),
    setItem: (name, value) => storage.set(name, value),
    removeItem: (name) => storage.delete(name),
  }
  let record
  const plugin = {
    vaultTrustStatus: () => ({ available: false, saved: !!record, biometric: record?.biometric }),
    saveVaultKey: (options) => { record = options },
    unlockVaultKey: () => record,
    forgetVaultKey: ({ scope }) => { if (record?.scope === scope) record = undefined },
  }
  const api = await import('../../frontend/src/vault/crypto.ts')
  const trust = load('vault/trust', {
    './crypto': api,
    '../native/site': { siteOrigin: () => site },
    '../native/shell': { photosShell: () => ({ plugin }) },
    'idb-keyval': { createStore: () => {} },
  }, { localStorage }, true)
  const key = crypto.getRandomValues(new Uint8Array(32))
  const scope = await trust.trustScope(site, 'user', 'envelope')
  storage.set('photos.trust:' + site, 'saving:' + scope)
  assert.equal(trust.hasDeviceKey(site), false)
  await trust.remember(site, scope, key, () => true)
  await trust.remember(site, 'other', key, () => true)
  assert.equal(record.scope, 'other')
  await trust.remember(site, scope, key, () => true)
  assert.equal(record.scope, scope)
  assert.equal(record.biometric, false)
  assert.equal((await trust.trustStatus(scope)).saved, true)
  assert.deepEqual(await trust.restore(site, scope), key)
  await assert.rejects(trust.restore(site, await trust.trustScope(site, 'other', 'envelope')))
  plugin.vaultTrustStatus = () => ({ available: true, saved: true, biometric: record.biometric })
  await trust.changeBiometrics(scope, key, true)
  await trust.lockDevice()
  assert.equal(record.biometric, true)
  const unlock = plugin.unlockVaultKey
  plugin.unlockVaultKey = () => { throw Error('Cancelled') }
  await assert.rejects(trust.changeBiometrics(scope, key, false))
  await assert.rejects(trust.remember(site, scope, key, () => true))
  assert.equal(record.biometric, true)
  plugin.unlockVaultKey = unlock
  await trust.changeBiometrics(scope, key, false)
  assert.equal(record.biometric, false)
  await trust.forgetDevice()
  assert.equal(record, undefined)
  await assert.rejects(trust.restore(site, scope))
})
