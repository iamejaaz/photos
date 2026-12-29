import { media } from '../native/media'
import { nativePlatform } from '../native/platform'
import { base64, isHeic } from './crypto'

const LIMIT = 16 * 1024 * 1024

export async function decodeHeic(file: Blob) {
  if (nativePlatform() !== 'android' || !isHeic(file.type) || file.size > LIMIT) throw new Error('Unsupported media')
  const { plugin } = await media()
  const { data, width, height } = await plugin.decodePhoto({ data: base64(await file.arrayBuffer()) })
  return { width, height, blob: new Blob([Uint8Array.from(atob(data), (c) => c.charCodeAt(0))], { type: 'image/jpeg' }) }
}
