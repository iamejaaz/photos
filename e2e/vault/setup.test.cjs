const test = require('node:test')
const assert = require('node:assert/strict')
const load = require('./load-client.cjs')

test('enrolment verifies local storage first and retries a lost response without replacing the key', async () => {
  const api = await import('../../frontend/src/vault/crypto.ts')
  const storage = new Map()
  const localStorage = {
    getItem: (name) => storage.get(name),
    setItem: (name, value) => storage.set(name, value),
    removeItem: (name) => storage.delete(name),
  }
  const site = 'https://photos.example.test'
  const user = 'test@example.com'
  let device, envelope = null, writes = 0, broken = true
  const trust = {
    hasDeviceKey: () => !!device,
    trustScope: async (_site, _user, wrapped) => wrapped,
    remember: async (_site, scope, key) => { device = { scope, key: key.slice() } },
    restore: async (_site, scope) => {
      assert.equal(device.scope, scope)
      return broken ? new Uint8Array(32) : device.key.slice()
    },
  }
  const session = {
    vaultStatus: async () => ({ user, envelope }),
    vaultCall: async (method, payload) => {
      assert.equal(method, 'create')
      assert.deepEqual(Object.keys(payload).sort(), ['envelope', 'user'])
      assert.equal(payload.envelope, device.scope)
      if (++writes === 2) envelope = payload.envelope
      throw new Error('interrupted')
    },
  }
  const { enroll } = load('vault/setup', {
    './crypto': api, './trust': trust, './session': session,
  }, { localStorage })
  const setup = () => enroll(site, user, () => true)
  await assert.rejects(setup())
  assert.equal(writes, 0)
  const first = device
  broken = false
  await assert.rejects(setup(), /interrupted/)
  await assert.rejects(setup(), /interrupted/)
  assert.equal((await setup()).envelope, first.scope)
  assert.equal(first, device)
  assert.equal(writes, 2)
  const recovery = await api.recoveryCode(device.key, envelope)
  assert.deepEqual(await api.unlockVault(envelope, recovery, true), device.key)
  await assert.rejects(api.recoveryCode(crypto.getRandomValues(new Uint8Array(32)), envelope))
})

test('a link cannot be moved to another account or modified by the relay', async () => {
  const { createLink, openLink } = await import('../../frontend/src/vault/crypto.ts')
  const key = crypto.getRandomValues(new Uint8Array(32))
  const { code, id, packet } = await createLink(key, 'owner')
  const claim = async (slot) => {
    assert.equal(slot, id)
    return packet
  }
  assert.deepEqual(await openLink('owner', code, claim), key)
  await assert.rejects(openLink('other', code, async () => packet))
  const corrupt = Buffer.from(packet, 'base64')
  corrupt[31] ^= 1
  await assert.rejects(openLink('owner', code, async () => corrupt.toString('base64')))
})
