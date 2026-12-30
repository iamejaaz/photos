import { call } from 'frappe-ui'
import { watch } from 'vue'
import { lightbox, memoryStory } from '../data/viewer'
import type { Page } from '../resources/photos'
import { fillScreen, hydrate } from './media'
import { savedValue, saveValue } from './packets'
import { LARGE, wantsScreen } from './screens'
import { currentKey } from './session'

const viewing = () => lightbox.open || memoryStory.open

async function idle(signal: AbortSignal) {
  do await new Promise((resolve) => setTimeout(resolve, 2500))
  while (!signal.aborted && (document.hidden || viewing()))
}

async function fill(signal: AbortSignal) {
  const { connection } = navigator as { connection?: { saveData?: boolean; type?: string } }
  if (connection?.saveData || connection?.type === 'cellular') return
  await idle(signal)
  const key = currentKey()
  const stopped = () => signal.aborted || currentKey() !== key
  const saved = await savedValue('no-screen')
  const skip = new Set<string>(saved ? JSON.parse(new TextDecoder().decode(saved)) : [])
  const version = (row: Page['rows'][number]) => `${row.name}:${row.file_size}`
  for (let start = 0, more = true; more && !stopped(); ) {
    const page = (await call('photos.api.photos.timeline', { start, limit: 500, encrypted: 1 })) as Page
    const rows = page.rows.filter((row) => row.encrypted && row.own && !row.screen && row.file_size > LARGE && !skip.has(version(row)))
    for (let at = 0; at < rows.length && !stopped(); at += 24) {
      const chunk = rows.slice(at, at + 24)
      const scope = new AbortController()
      try {
        await hydrate(chunk, scope.signal, () => true)
        for (const row of chunk) {
          if (stopped()) return
          if (row.metadata !== 'encrypted' || !wantsScreen(row.mime_type, row.file_size)) continue
          let made: boolean, paused: AbortController
          do {
            await idle(signal)
            if (stopped()) return
            paused = new AbortController()
            const { signal: pause } = paused
            const stop = watch(viewing, (open) => open && paused.abort(), { flush: 'sync' })
            made = await fillScreen(row.name, AbortSignal.any([signal, pause])).catch(() => true)
            stop()
          } while (paused.signal.aborted && !stopped())
          if (made || stopped()) continue
          skip.add(version(row))
          saveValue('no-screen', new TextEncoder().encode(JSON.stringify([...skip])))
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
