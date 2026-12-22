import { watch } from 'vue'
import { toast } from 'frappe-ui'
import { getSessionUser } from '@/boot/session'
import { photosBackup } from '../native/backup'
import { uploadFile, verifyUpload } from '../resources/drive'
import { encryptedName, supportedMime } from './crypto'
import { currentKey, unlocked } from './session'
import { privateCall, privateFetch } from './transport'

type Source = {
  name: string
  blob: string
  size: number
  mime: string
  title: string
  taken: string
  parent_node: string
}

let running: AbortController | undefined
const method = 'photos.api.legacy.'

// Bound memory during decoding and verification. Never overlap a video or
// large original with another file.
function smallPhoto(row: Source) {
  return row.mime.startsWith('image/') && row.size <= 6 * 1024 * 1024
}

export async function startLegacyCopy(scope: string) {
  const user = getSessionUser()
  if (!user || !unlocked.value || (running && !running.signal.aborted)) return
  const key = currentKey()
  const controller = (running = new AbortController())
  const signal = controller.signal
  const stop = watch(unlocked, () => controller.abort(), { flush: 'sync' })
  const active = () => !signal.aborted && unlocked.value && key === currentKey()
  const cursor = 'photos.copy:' + scope
  let failed = 0

  // Also verify when a previous device lost its finish response.
  const copyOne = async (row: Source) => {
    const source = { user, node: row.name, blob: row.blob }
    const lastModified = Date.parse(row.taken.replace(' ', 'T'))
    if (!supportedMime(row.mime) || !Number.isFinite(lastModified) || row.size > 64 * 1024 * 1024)
      throw new Error()
    const response = await privateFetch('/api/method/' + method + 'original', {
      method: 'POST',
      priority: 'low',
      signal,
      headers: { 'Content-Type': 'application/json', 'X-Frappe-CSRF-Token': window.csrf_token ?? '' },
      body: JSON.stringify(source),
    })
    if (!response.ok || response.headers.get('content-type') !== 'application/octet-stream') throw new Error()
    const bytes = await response.blob()
    if (!active() || bytes.size !== row.size) throw new Error()
    const file = new File([bytes], row.title, { type: row.mime, lastModified })
    const title = await encryptedName(key, file)
    if (!active()) throw new Error()
    let copy = await verifyUpload(file, title, signal)
    if (!copy && active()) {
      await uploadFile(file, row.parent_node, () => {}, signal, source)
      if (!active()) throw new Error()
      copy = await verifyUpload(file, title, signal)
    }
    if (!copy || !active()) throw new Error()
    await privateCall(method + 'verified', { ...source, copy, title })
  }

  async function copyAll() {
    const memory = (navigator as Navigator & { deviceMemory?: number }).deviceMemory
    const parallel = memory && memory <= 2 ? 1 : memory && memory >= 8 ? 4 : 3
    const allowed = () => active() && navigator.onLine && !(navigator as any).connection?.saveData
    async function nativeFallback() {
      const status = await (await photosBackup()).plugin.getStatus()
      return !status.legacyWorker && status.network === 'wifi' && allowed()
    }
    let after = localStorage.getItem(cursor) || ''
    let wrap = !!after
    let retried = false
    let consecutive = 0
    while (allowed()) {
      if (import.meta.env.VITE_NATIVE && !(await nativeFallback())) return
      const rows = await privateCall<Source[]>(method + 'pending', { user, after })
      if (!active()) return
      if (!rows.length) {
        localStorage.removeItem(cursor)
        // Revisit the skipped prefix and retry unverified files once. The
        // server excludes verified source versions from subsequent pages.
        if (!wrap && (!failed || retried)) break
        if (failed) {
          retried = true
          await new Promise((resolve) => setTimeout(resolve, 1000))
        }
        wrap = false
        failed = consecutive = 0
        after = ''
        continue
      }
      for (let i = 0; i < rows.length;) {
        if (i && import.meta.env.VITE_NATIVE && !(await nativeFallback())) return
        if (!allowed()) return
        let end = i + 1
        if (!import.meta.env.VITE_NATIVE && smallPhoto(rows[i])) {
          while (end < rows.length && end < i + parallel && smallPhoto(rows[end])) end++
        }
        const results = await Promise.allSettled(rows.slice(i, end).map(copyOne))
        if (!active()) return
        for (const result of results) {
          if (result.status === 'fulfilled') consecutive = 0
          else {
            failed++
            consecutive++
          }
        }
        i = end
        after = rows[i - 1].name
        // Don't hammer an unavailable server. Advance only after the entire
        // group settles, so a lock or interrupted request cannot skip a file.
        if (consecutive >= 6) {
          localStorage.setItem(cursor, after)
          return
        }
      }
    }
  }

  try {
    if (navigator.locks) await navigator.locks.request(cursor, { signal }, copyAll)
    else await copyAll()
  } catch {
    failed++
  } finally {
    stop()
    if (running === controller) running = undefined
    if (failed && !signal.aborted)
      toast.warning(__('Some encrypted copies are pending. Your originals are unchanged. Photos will retry next time.'))
  }
}
