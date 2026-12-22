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

// One file at a time. Restarting always checks the deterministic name and decrypts
// the stored bytes, including when a previous device lost its finish response.
export async function startLegacyCopy(scope: string) {
  const user = getSessionUser()
  if (!user || !unlocked.value || running) return
  const key = currentKey()
  const controller = (running = new AbortController())
  const signal = controller.signal
  const stop = watch(unlocked, () => controller.abort(), { flush: 'sync' })
  const active = () => !signal.aborted && key === currentKey()
  const cursor = 'photos.copy:' + scope
  let after = ''
  let failed = 0
  try {
    after = localStorage.getItem(cursor) || ''
    do {
      if (!active() || !navigator.onLine || (navigator as any).connection?.saveData) return
      const rows = await privateCall<Source[]>(method + 'pending', { user, after })
      if (!active()) return
      if (!rows.length) {
        localStorage.removeItem(cursor)
        break
      }
      for (const row of rows) {
        after = row.name
        await new Promise((resolve) => setTimeout(resolve, 350))
        if (import.meta.env.VITE_NATIVE) {
          const status = await (await photosBackup()).plugin.getStatus()
          if (status.network !== 'wifi') return
        }
        if (!active() || !navigator.onLine) return
        try {
          const source = { user, node: row.name, blob: row.blob }
          const lastModified = Date.parse(row.taken.replace(' ', 'T'))
          if (!supportedMime(row.mime) || !Number.isFinite(lastModified) || row.size > 64 * 1024 * 1024)
            throw new Error()
          const response = await privateFetch('/api/method/' + method + 'original', {
            method: 'POST',
            signal,
            headers: { 'Content-Type': 'application/json', 'X-Frappe-CSRF-Token': window.csrf_token ?? '' },
            body: JSON.stringify(source),
          })
          if (!response.ok || response.headers.get('content-type') !== 'application/octet-stream') throw new Error()
          const bytes = await response.blob()
          if (!active() || bytes.size !== row.size) throw new Error()
          const file = new File([bytes], row.title, { type: row.mime, lastModified })
          const title = await encryptedName(key, file)
          if (!active()) return
          let copy = await verifyUpload(file, title, signal)
          if (!copy && active()) {
            await uploadFile(file, row.parent_node, () => {}, signal, source)
            copy = await verifyUpload(file, title, signal)
          }
          if (!copy || !active()) throw new Error()
          await privateCall(method + 'verified', { ...source, copy, title })
        } catch {
          if (signal.aborted) return
          if (++failed >= 3) {
            // Avoid starving later files when this browser cannot decode a format.
            localStorage.setItem(cursor, after)
            return
          }
        }
      }
    } while (active())
  } catch {
    failed++
  } finally {
    stop()
    running = undefined
    if (failed && !signal.aborted)
      toast.warning(__('Some encrypted copies are pending. Your originals are unchanged. Photos will retry next time.'))
  }
}
