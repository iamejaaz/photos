import { call } from 'frappe-ui'
import { lightbox } from '../data/viewer'
import type { Page } from '../resources/photos'
import { fillScreen, hydrate } from './media'
import { LARGE, wantsScreen } from './screens'
import { currentKey } from './session'

async function idle(signal: AbortSignal) {
  do await new Promise((resolve) => setTimeout(resolve, 2500))
  while (!signal.aborted && (document.hidden || lightbox.open))
}

async function fill(signal: AbortSignal) {
  const { connection } = navigator as { connection?: { saveData?: boolean; type?: string } }
  if (connection?.saveData || connection?.type === 'cellular') return
  await idle(signal)
  const key = currentKey()
  const stopped = () => signal.aborted || currentKey() !== key
  for (let start = 0, more = true; more && !stopped(); ) {
    const page = (await call('photos.api.photos.timeline', { start, limit: 500, encrypted: 1 })) as Page
    const rows = page.rows.filter((row) => row.encrypted && row.own && !row.screen && row.file_size > LARGE)
    for (let at = 0; at < rows.length && !stopped(); at += 24) {
      const chunk = rows.slice(at, at + 24)
      const scope = new AbortController()
      try {
        await hydrate(chunk, scope.signal, () => true)
        for (const row of chunk) {
          if (stopped()) return
          if (row.metadata !== 'encrypted' || !wantsScreen(row.mime_type, row.file_size)) continue
          await idle(signal)
          if (stopped()) return
          await fillScreen(row.name, signal).catch(() => {})
        }
      } finally {
        scope.abort()
      }
    }
    more = page.has_next
    start = page.next_start
  }
}

export const fillScreens = (signal: AbortSignal) =>
  navigator.locks?.request('photos-screens', { ifAvailable: true }, (lock) => (lock ? fill(signal) : undefined))
