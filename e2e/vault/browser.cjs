const { chromium, webkit } = require('@playwright/test')
const ts = require('typescript')
const fs = require('node:fs')
const source = fs.readFileSync(__dirname + '/../../frontend/src/vault/crypto.ts', 'utf8')
const js = ts.transpileModule(source, {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
}).outputText
async function test() {
  const browser = await (process.env.WEBKIT ? webkit : chromium).launch({
    executablePath: process.env.WEBKIT || process.env.CHROME,
  })
  try {
    async function device() {
      const page = await browser.newPage()
      await page.route('**/*', (route) => route.fulfill({ contentType: 'text/html', body: '<body></body>' }))
      await page.goto('https://example.com/')
      await page.addScriptTag({ content: 'window.exports={};' + js })
      return page
    }
    const a = await device()
    const pkg = await a.evaluate(async () => {
      const api = window.exports
      const pass = crypto.randomUUID()
      const { key, envelope, recovery } = await api.createVault(pass)
      const canvas = document.createElement('canvas')
      canvas.width = 4032
      canvas.height = 3024
      const ctx = canvas.getContext('2d')
      const pixels = ctx.createImageData(canvas.width, canvas.height)
      for (let i = 0; i < pixels.data.length; i += 4) {
        pixels.data[i] = pixels.data[i + 1] = pixels.data[i + 2] = Math.random() * 64 + 90
        pixels.data[i + 3] = 255
      }
      ctx.putImageData(pixels, 0, 0)
      const jpeg = await new Promise((resolve) => canvas.toBlob(resolve, 'image/jpeg', 0.85))
      const file = new File([jpeg], 'test.jpg', { type: jpeg.type })
      const digest = async (data) => api.base64(await crypto.subtle.digest('SHA-256', data))
      const decode = async (blob) => {
        const bmp = await createImageBitmap(blob)
        bmp.close()
      }
      const timings = {}
      const run = async (name, fn, i) => {
        const t = performance.now()
        const result = await fn()
        if (i > 0) (timings[name] ??= []).push(Math.round((performance.now() - t) * 10) / 10)
        return result
      }
      let enc, prev
      for (let i = 0; i < 8; i++) {
        const copy = new File([file], file.name, { type: file.type })
        await run('uploadBefore', async () => crypto.subtle.digest('SHA-1', await file.arrayBuffer()), i)
        enc = await run(
          'uploadAfter',
          async () => {
            await api.encryptedName(key, copy)
            return api.encryptPhoto(key, copy)
          },
          i
        )
        const packet = await enc.arrayBuffer()
        prev = packet.slice(8, 8 + new DataView(packet).getUint32(4))
        const p = await api.decryptPreview(key, enc.name, prev)
        const thumb = new Blob([Uint8Array.from(atob(p.thumb), (s) => s.charCodeAt(0))], { type: 'image/jpeg' })
        await run('viewBefore', () => decode(file), i)
        await run(
          'viewAfter',
          async () => decode(new Blob([await api.decryptOriginal(key, enc.name, packet)], { type: file.type })),
          i
        )
        await run('thumbnailBefore', () => decode(thumb), i)
        await run(
          'thumbnailAfter',
          async () => {
            const p = await api.decryptPreview(key, enc.name, prev)
            const blob = new Blob([Uint8Array.from(atob(p.thumb), (s) => s.charCodeAt(0))], { type: 'image/jpeg' })
            await decode(blob)
          },
          i
        )
      }
      const data = await enc.arrayBuffer()
      return {
        pass,
        envelope,
        recovery,
        bytes: file.size,
        encrypted: enc.size,
        name: enc.name,
        data: api.base64(data),
        sha: await digest(await file.arrayBuffer()),
        timings,
      }
    })
    await a.close()
    const b = await device()
    const result = await b.evaluate(async (p) => {
      const api = window.exports
      const buf = Uint8Array.from(atob(p.data), (s) => s.charCodeAt(0))
      const prev = buf.slice(8, 8 + new DataView(buf.buffer).getUint32(4))
      const fails = async (fn) => {
        try {
          await fn()
        } catch {
          return
        }
        throw Error('accepted invalid input')
      }
      const unlock = []
      for (const recovery of [true, false]) {
        const now = performance.now()
        const key = await api.unlockVault(p.envelope, recovery ? p.recovery : p.pass, recovery)
        unlock.push(Math.round(performance.now() - now))
        const meta = await api.decryptPreview(key, p.name, prev.buffer)
        const content = await api.decryptOriginal(key, p.name, buf.buffer)
        if (
          meta.name !== 'test.jpg' ||
          meta.size !== p.bytes ||
          api.base64(await crypto.subtle.digest('SHA-256', content)) !== p.sha
        )
          throw Error('wrong contents')
        const copy = new File([content], meta.name, { type: meta.mime })
        if ((await api.encryptedName(key, copy)) !== p.name) throw Error('wrong dedup')
        await fails(() => api.decryptOriginal(key, 'other.penc', buf.buffer))
        await fails(() => api.decryptOriginal(key, p.name, buf.buffer.slice(0, -1)))
        await fails(() => api.decryptPreview(key, 'other.penc', prev.buffer))
        await fails(() => api.encryptPhoto(key, new File(['test'], 'test.mp4', { type: 'video/mp4' })))
        const bad = buf.slice()
        bad[bad.length - 1] ^= 1
        await fails(() => api.decryptOriginal(key, p.name, bad.buffer))
        const badThumb = prev.slice()
        badThumb[17] ^= 1
        await fails(() => api.decryptPreview(key, p.name, badThumb.buffer))
      }
      await fails(() => api.unlockVault(p.envelope, p.pass + 'x'))
      await fails(() => api.unlockVault(p.envelope, (p.recovery[0] === 'x' ? 'z' : 'x') + p.recovery.slice(1), true))
      return {
        recoveryAndPassUnlockMs: unlock,
        crossContext: 'passed',
        tampering: 'passed',
        wrongSecrets: 'passed',
        videoRejected: true,
      }
    }, pkg)
    console.log(
      JSON.stringify(
        {
          browser: browser.browserType().name() + ' ' + browser.version(),
          test: 'synthetic 4032x3024 JPEG, two isolated browser contexts, local processing only',
          bytes: pkg.bytes,
          encrypted: pkg.encrypted,
          ms: pkg.timings,
          ...result,
        },
        null,
        2
      )
    )
  } finally {
    await browser.close()
  }
}
test().catch((e) => {
  console.error(e.message.slice(0, 500))
  process.exitCode = 1
})
