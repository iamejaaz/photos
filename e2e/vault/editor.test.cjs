const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const test = require('node:test')
const { chromium, webkit } = require('@playwright/test')

test('edit a legacy photo and recover the encrypted copy in fresh sessions', async (t) => {
  const dir = process.env.PHOTOS_BUILD || path.join(__dirname, '../../photos')
  const engine = process.env.WEBKIT ? webkit : chromium
  const browser = await engine.launch({ executablePath: process.env.WEBKIT || process.env.CHROME })
  t.after(() => browser.close())
  // WebKit can omit Blob bodies from intercepted requests. Read the actual upload.
  const server = require('node:http').createServer((req, res) => {
    // WebKit may finish other API requests as a context closes.
    if (!req.url.split('?')[0].endsWith('/chunk')) return res.writeHead(404).end()
    const chunks = []
    req.on('data', (chunk) => chunks.push(chunk))
    req.on('end', () => {
      packet = Buffer.concat(chunks)
      res.setHeader('Content-Type', 'application/json')
      res.end(JSON.stringify({ data: { received: packet.length } }))
    })
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  t.after(() => server.close())
  const site = `http://127.0.0.1:${server.address().port}`,
    user = 'test@example.com'
  const source = {
    name: 'legacy',
    file_name: 'Legacy.jpg',
    folder: 'photos',
    album: 'old-album',
    mime_type: 'image/jpeg',
    metadata: 'legacy',
    width: 512,
    height: 384,
    write: 1,
    owner: user,
    taken: '2025-03-05 09:00:00',
  }
  const copy = {
    name: 'copy',
    folder: 'photos',
    mime_type: 'application/octet-stream',
    encrypted: 1,
    write: 1,
    owner: user,
  }
  const page = await device()
  const jpeg = await page.evaluate(() => {
    const canvas = document.createElement('canvas')
    canvas.width = 512
    canvas.height = 384
    canvas.getContext('2d').fillRect(0, 0, 100, 240)
    return canvas.toDataURL('image/jpeg').split(',')[1]
  })
  const links = new Map()
  let envelope = null,
    packet,
    uploaded = false,
    refreshed = false
  async function device() {
    const page = await browser.newPage({ viewport: { width: 1270, height: 760 }, serviceWorkers: 'block' })
    page.setDefaultTimeout(20000)
    await page.context().addCookies([{ url: site, name: 'user_id', value: user }])
    await page.route(/^https?:/, serve)
    return page
  }
  async function serve(route) {
    const req = route.request(),
      url = new URL(req.url()),
      p = url.pathname
    if (url.origin !== site) return route.abort()
    if (p === '/photos/')
      return route.fulfill({
        contentType: 'text/html',
        body:
          fs.readFileSync(path.join(dir, 'www/photos.html'), 'utf8').split('{% for key')[0] +
          '</script></body></html>',
      })
    if (p.startsWith('/assets/photos/frontend/'))
      return route.fulfill({ path: path.join(dir, 'public/frontend', p.split('/frontend/')[1]) })
    const msg = (message) => route.fulfill({ json: { message } })
    const drive = (data) => route.fulfill({ json: { data } })
    const binary = (body) => route.fulfill({ contentType: 'application/octet-stream', body })
    if (p.endsWith('get_logged_in_user'))
      return msg({ name: user, email: user, full_name: 'Demo', roles: [] })
    if (p.endsWith('device_link.offer')) {
      const { link_id, packet } = req.postDataJSON()
      links.set(link_id, packet)
      return msg(true)
    }
    if (p.endsWith('device_link.claim')) {
      const { link_id } = req.postDataJSON()
      const packet = links.get(link_id)
      links.delete(link_id)
      return msg(packet ?? null)
    }
    if (p.endsWith('vault.status')) return msg({ user, envelope, password: Boolean(envelope), second_way: Boolean(envelope) })
    if (p.endsWith('album_keys.register')) return msg(req.postDataJSON())
    if (p.endsWith('vault.rewrap')) {
      assert.equal(req.postDataJSON().previous, envelope)
      envelope = req.postDataJSON().envelope
      return msg(true)
    }
    if (p.endsWith('vault.create')) {
      envelope = req.postDataJSON().envelope
      return msg(user)
    }
    if (p.endsWith('get_upload_folder')) return msg('photos')
    if (p.endsWith('/uploads')) {
      copy.file_name = req.postDataJSON().filename
      return drive({ upload_id: 'abc', mode: 'chunked' })
    }
    if (p.endsWith('/chunk')) return route.continue()
    if (p.endsWith('/finish')) {
      uploaded = true
      return drive({ name: copy.name, title: copy.file_name, parent_node: copy.folder, size: packet.length })
    }
    if (p.endsWith('vault.preview')) return binary(packet.subarray(8, 8 + packet.readUInt32BE(4)))
    if (p.endsWith('vault.original')) return binary(packet)
    if (p.endsWith('photo_row')) return msg(copy)
    if (p.endsWith('media.thumbnail') || p.endsWith('media.content'))
      return route.fulfill({ contentType: 'image/jpeg', body: Buffer.from(jpeg, 'base64') })
    if (p.endsWith('get_details')) return msg({ ...source, metadata: {}, albums: [] })
    if (p.endsWith('timeline')) {
      if (uploaded) refreshed = true
      return msg({ rows: uploaded ? [copy, source] : [source], has_next: false })
    }
    return msg([])
  }
  await page.goto(site + '/photos/')
  const dialog = page.locator('.vault')
  const password = crypto.randomUUID()
  const typed = dialog.getByText('Use a password instead', {exact:true})
  await dialog.locator('form').waitFor()
  if (await typed.count()) await typed.click()
  await dialog.locator('input[type=password]').nth(0).fill(password)
  await dialog.locator('input[type=password]').nth(1).fill(password)
  await dialog.getByText('Save password', {exact:true}).click()
  await page.getByLabel('Lock photos', { exact: true }).waitFor()
  await page.evaluate(() => { history.pushState(history.state, '', '/photos/settings/security'); dispatchEvent(new PopStateEvent('popstate', { state: history.state })) })
  await page.getByLabel('Show recovery code', { exact: true }).click()
  const code = await page.locator('code').innerText()
  assert.equal(code.length, 43)
  assert.ok(envelope && !envelope.includes(code))
  await page.getByRole('button', { name: 'Link', exact: true }).click()
  const temporary = await page.locator('code').innerText()
  assert.match(temporary, /^link-/)
  const linked = await device()
  await linked.goto(site + '/photos/')
  await linked.locator('.vault input[type=password]').fill(temporary)
  await linked.getByText('Unlock', { exact: true }).click()
  await linked.getByLabel('Lock photos', { exact: true }).waitFor()
  assert.equal(links.size, 0)
  await linked.reload()
  await linked.getByLabel('Lock photos', { exact: true }).waitFor()
  await linked.close()
  await page.goto(site + '/photos/')
  const lock = page.getByLabel('Lock photos', { exact: true })
  await lock.waitFor()
  const savedEnvelope = envelope
  envelope = (await (await import('../../frontend/src/vault/crypto.ts')).createVault()).envelope
  await page.reload()
  await dialog.locator('input[type=password]').waitFor()
  envelope = savedEnvelope
  await page.reload()
  await lock.click()
  await page.getByRole('dialog').getByRole('button', { name: 'Lock', exact: true }).click()
  await dialog.locator('input[type=password]').fill(password)
  await dialog.getByText('Unlock', { exact: true }).click()
  await dialog.waitFor({ state: 'detached' })
  await page.getByAltText('Legacy.jpg').first().click()
  await page.locator('[aria-label="Edit"]:visible').first().click()
  await page.getByLabel('Rotate', { exact: true }).click()
  await page.getByText('Save copy', { exact: true }).click()
  const photo = page.locator('img.object-contain[alt="Legacy-edited.jpg"][src^="blob:"]')
  await photo.waitFor()
  assert.ok(refreshed)
  assert.equal(packet.subarray(0, 4).toString(), 'PHS1')
  assert.match(copy.file_name, /^[a-f0-9]{64}\.penc$/)
  const original = async (image) => image.evaluate(async (i) => {
    while (i.naturalWidth !== 384) await new Promise((done) => setTimeout(done, 50))
    const bytes = await (await fetch(i.src)).arrayBuffer()
    return Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)))
  })
  const digest = await original(photo)
  await page.keyboard.press('Escape')
  await photo.waitFor({ state: 'detached' })
  await page.getByAltText('Legacy-edited.jpg').first().waitFor()
  const other = await device()
  await other.goto(site + '/photos/')
  const unlock = other.locator('.vault')
  await unlock.getByText('Use recovery code', {exact:true}).click()
  for (const attempt of [temporary, crypto.randomUUID().replaceAll('-', '') + 'abcdefghijk', code]) {
    await unlock.locator('input[type=password]').fill(attempt)
    await unlock.getByText('Unlock', { exact: true }).click()
    if (attempt !== code) await unlock.getByRole('alert').waitFor()
  }
  const renewed = crypto.randomUUID()
  await unlock.locator('input[type=password]').nth(0).fill(renewed)
  await unlock.locator('input[type=password]').nth(1).fill(renewed)
  await unlock.getByText('Save password', {exact:true}).click()
  await other.getByAltText('Legacy-edited.jpg').first().click()
  assert.deepEqual(await original(other.locator('img.object-contain[alt="Legacy-edited.jpg"][src^="blob:"]')), digest)
  await other.close()
  // Existing accounts still use their original Photos passphrase.
  const pw = crypto.randomUUID()
  envelope = (await (await import('../../frontend/src/vault/crypto.ts')).createVault(pw)).envelope
  await page.reload()
  await dialog.locator('input[type=password]').fill(pw)
  await dialog.getByText('Unlock', { exact: true }).click()
  await page.getByLabel('Lock photos', { exact: true }).waitFor()
})
