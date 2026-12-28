import type { Photo } from '../resources/photos'
import { open, seal, sodium } from '../vault/crypto'
import { savedValue, saveValue } from '../vault/packets'
import { currentKey, unlocked } from '../vault/session'

const KEPT = 36

export function keepRows(rows: Photo[]) {
  if (!unlocked.value) return
  const data = new TextEncoder().encode(JSON.stringify(rows.slice(0, KEPT)))
  const key = currentKey()
  void sodium().then((s) => currentKey() === key && saveValue('timeline', seal(s, key, data, 'timeline'))).catch(() => {})
}

export async function keptRows(): Promise<Photo[]> {
  if (!unlocked.value) return []
  try {
    const key = currentKey()
    const packet = await savedValue('timeline')
    if (!packet) return []
    return JSON.parse(new TextDecoder().decode(open(await sodium(), key, packet, 'timeline')))
  } catch {
    return []
  }
}
