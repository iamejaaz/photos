const assert = require('node:assert/strict')
const { readFileSync } = require('node:fs')
const test = require('node:test')
const { chromium, webkit } = require('@playwright/test')
const { rolldown } = require('rolldown')

test('a fresh browser context can recover originals and previews with either secret', async (t) => {
  const bundle = await rolldown({ input: __dirname + '/../../frontend/src/vault/crypto.ts' })
  t.after(() => bundle.close())
  const { output } = await bundle.generate({ format: 'iife', name: 'vault' })
  const browser = await (process.env.WEBKIT ? webkit : chromium).launch({
    executablePath: process.env.WEBKIT || process.env.CHROME,
  })
  t.after(() => browser.close())
  async function device() {
    const page = await browser.newPage()
    await page.route('https://fixture.test/', (r) => r.fulfill({ contentType: 'text/html', body: '<body>' }))
    await page.goto('https://fixture.test/')
    await page.addScriptTag({ content: output[0].code })
    return page
  }

  const source = await device()
  if (process.env.VIDEO) {
    const body = readFileSync(process.env.VIDEO)
    await source.route('**/video.mp4', (r) => r.fulfill({ body, contentType: 'video/mp4' }))
  }
  const fixture = await source.evaluate(async (video) => {
    const pass = crypto.randomUUID()
    const { key, envelope, recovery } = await vault.createVault(pass)
    const canvas = document.createElement('canvas')
    const paint = canvas.getContext('2d')
    paint.fillStyle = 'red'
    paint.fillRect(0, 0, 100, 100)
    const image = await new Promise((resolve) => canvas.toBlob(resolve, 'image/jpeg'))
    const media = video ? await (await fetch('/video.mp4')).blob() : image
    const file = new File([media], video ? 'video.mp4' : 'photo.jpg', { type: media.type })
    const sealed = await vault.encryptMedia(key, file)
    const hash = vault.base64(await crypto.subtle.digest('SHA-256', await file.arrayBuffer()))
    const data = vault.base64(await sealed.arrayBuffer())
    return { pass, envelope, recovery, hash, original: file.name, name: sealed.name, data }
  }, !!process.env.VIDEO)
  await source.close()

  const target = await device()
  for (const recovery of [true, false]) {
    const secret = recovery ? fixture.recovery : fixture.pass
    await assert.rejects(target.evaluate(async ({ envelope, recovery, secret }) => {
      await vault.unlockVault(envelope, 'wrong' + secret, recovery)
    }, { envelope: fixture.envelope, recovery, secret }))
    const opened = await target.evaluate(async ({ f, recovery, secret }) => {
      const key = await vault.unlockVault(f.envelope, secret, recovery)
      const bytes = Uint8Array.from(atob(f.data), (c) => c.charCodeAt(0)).buffer
      const preview = await vault.decryptPreview(key, f.name, bytes.slice(8, 8 + new DataView(bytes).getUint32(4)))
      const image = new Image()
      image.src = 'data:image/jpeg;base64,' + preview.thumb
      await image.decode()
      const canvas = document.createElement('canvas')
      const ctx = canvas.getContext('2d')
      ctx.drawImage(image, 0, 0, 64, 64)
      const pixels = new Uint32Array(ctx.getImageData(0, 0, 64, 64).data.buffer)
      const original = await vault.decryptOriginal(key, f.name, bytes)
      return [preview.name, vault.base64(await crypto.subtle.digest('SHA-256', original)), new Set(pixels).size > 1]
    }, { f: fixture, recovery, secret })
    assert.deepEqual(opened, [fixture.original, fixture.hash, true])
  }
})
