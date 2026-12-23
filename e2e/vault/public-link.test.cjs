const assert = require('node:assert/strict')
const test = require('node:test')
const vue = require('vue')
const load = require('./load-client.cjs')

test('the guest album fragment survives photo routing but never enters login or diagnostics', async () => {
  const fragment = '#key=' + Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString('base64url')
  const path = '/albums/example'
  const location = { hash: fragment, pathname: '/photos' + path }
  const guards = []
  const router = { beforeEach: fn => guards.push(fn), afterEach() {}, onError() {} }
  const { loginUrl } = load('router', {
    'vue-router': { createRouter: () => router, createWebHistory() {} },
    '@/boot/session': { useSessionStore: () => ({ isLoggedIn: false }) },
    './routes': { routes: [] },
    './data/viewer': {},
    './resources/drive': {},
  }, { location })
  const route = { path, fullPath: path + fragment, hash: fragment, query: { photo: 'x' }, meta: { allowGuest: true } }
  assert.equal(guards[0](route), undefined)
  assert.equal(guards[1](route).hash, fragment)
  assert.equal(loginUrl(route.fullPath), '/login?redirect-to=%2Fphotos%2Falbums%2Fexample')
  assert.equal(guards[0]({ ...route, meta: {} }), false)
  assert.equal(location.href, loginUrl(path))

  const errors = load('data/problems', {
    vue,
    'frappe-ui': {},
    '../vault/session': { unlocked: vue.ref(false), visible: vue.ref(false) },
  }, { location })
  errors.recordError('private album error')
  await errors.reportProblem()
  assert.equal(errors.problemReport.screenshot, null)
  location.hash = ''
  errors.recordError(encodeURIComponent(route.fullPath))
  errors.recordError('ordinary diagnostic')
  assert.equal(errors.recentErrors.length, 1)
  assert.match(errors.recentErrors[0], /ordinary diagnostic/)
})
