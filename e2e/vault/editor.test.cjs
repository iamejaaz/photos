const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const test = require('node:test')
const { chromium } = require('@playwright/test')

test('desktop drag accepts video and an edited legacy still opens its encrypted personal copy', async (t) => {
  const dir = process.env.PHOTOS_BUILD || path.join(__dirname, '../../photos')
  const browser = await chromium.launch({ executablePath: process.env.CHROME })
  t.after(() => browser.close())
  const page = await browser.newPage({ viewport: { width: 1270, height: 760 }, serviceWorkers: 'block' })
  page.setDefaultTimeout(5000)
  const site = 'https://example.com',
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
  const jpeg = await page.evaluate(() => {
    const canvas = document.createElement('canvas')
    canvas.width = 512
    canvas.height = 384
    canvas.getContext('2d').fillRect(0, 0, 100, 240)
    return canvas.toDataURL('image/jpeg').split(',')[1]
  })
  let envelope = null,
    packet,
    uploaded = false,
    refreshed = false
  await page.context().addCookies([{ url: site, name: 'user_id', value: user }])
  await page.route(/^https?:/, async (route) => {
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
    if (p.endsWith('vault.status')) return msg({ user, envelope })
    if (p.endsWith('vault.create')) {
      envelope = req.postDataJSON().envelope
      return msg(user)
    }
    if (p.endsWith('get_upload_folder')) return msg('photos')
    if (p.endsWith('/uploads')) {
      copy.file_name = req.postDataJSON().filename
      return drive({ upload_id: 'abc', mode: 'chunked' })
    }
    if (p.endsWith('/chunk')) {
      packet = req.postDataBuffer()
      return drive({ received: packet.length })
    }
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
  })
  await page.goto(site + '/photos/')
  const dialog = page.locator('dialog[open]')
  const pw = crypto.randomUUID()
  for (const index of [0, 1]) await dialog.locator('input').nth(index).fill(pw)
  await dialog.getByText('Continue', { exact: true }).click()
  await dialog.getByRole('checkbox').check()
  await dialog.getByText('Finish setup').click()
  await dialog.waitFor({ state: 'detached' })
  await page.evaluate(() => {
    const transfer = new DataTransfer()
    transfer.items.add(new File(['test'], 'example.mp4', { type: 'video/mp4' }))
    window.dispatchEvent(new DragEvent('dragover', { bubbles: true, dataTransfer: transfer }))
  })
  await page.getByText('Drop to add photos and videos').waitFor()
  await page.getByText('Drop to add photos and videos').locator('../..').dispatchEvent('dragleave')
  await page.getByAltText('Legacy.jpg').first().click()
  await page.locator('[aria-label="Edit"]:visible').first().click()
  await page.getByLabel('Rotate', { exact: true }).click()
  await page.getByText('Save copy', { exact: true }).click()
  const photo = page.locator('img[alt="Legacy-edited.jpg"][src^="blob:"]')
  await photo.waitFor()
  assert.ok(refreshed)
  assert.equal(packet.subarray(0, 4).toString(), 'PHE2')
  assert.match(copy.file_name, /^[a-f0-9]{64}\.penc$/)
  assert.equal(await photo.evaluate((i) => i.naturalWidth), 384)
  await page.keyboard.press('Escape')
  await photo.waitFor({ state: 'detached' })
  await page.getByAltText('Legacy-edited.jpg').first().waitFor()
})
