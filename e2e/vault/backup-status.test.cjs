const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const test = require('node:test')
const { parse } = require('vue/compiler-sfc')
const { compile } = require('@vue/compiler-dom')
const { renderToString } = require('vue/server-renderer')
const vue = require('vue')
const load = require('./load-client.cjs')

test('an idle interrupted backup with pending files never reports completion', async () => {
  const source = fs.readFileSync(path.join(__dirname, '../../frontend/src/components/BackupChip.vue'), 'utf8')
  const { descriptor } = parse(source)
  const native = load('native/backup', {
    vue,
    './platform': { nativePlugin: () => () => new Promise(() => {}) },
  })
  const state = load.script(descriptor.scriptSetup.content + '\nexport { status, label, icon }', {
    vue: { ...vue, onBeforeUnmount() {} },
    '../native/backup': native,
  })
  const render = new Function('Vue', compile(descriptor.template.content, { prefixIdentifiers: true }).code)(vue)
  for (const [done, running, lastError, expected] of [
    [9, false, null, 'items waiting'],
    [9, false, 'Interrupted', 'Backup paused'],
    [9, true, null, 'Backing up'],
    [10, false, null, 'Backed up'],
  ]) {
    state.status.value = { enabled: true, permission: 'granted', network: 'wifi', total: 10, done, running, lastError }
    const app = vue.createSSRApp({ setup: () => ({ ...state }), render })
    app.config.globalProperties.__ = (text) => text
    app.component('LucideCloudCheck', { render: () => vue.h('i') })
    const html = await renderToString(app)
    assert.ok(html.includes(expected), html)
    assert.equal(html.includes('Backup complete'), done === 10)
  }
})
