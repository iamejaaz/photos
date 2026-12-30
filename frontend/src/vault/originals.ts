import { clear, createStore, get, promisifyRequest, update } from 'idb-keyval'

const SIZES = '~sizes'
const KEEP_BYTES = 600 * 1024 * 1024
type Sizes = Map<string, number>

let files: ReturnType<typeof createStore> | undefined
const originals = () => (files ??= createStore('photos-originals', 'files'))

export const clearFiles = () => clear(originals())

export async function keptFile(key: string, stamp: string) {
  try {
    const kept = await get<{ stamp: string; file: ArrayBuffer }>(key, originals())
    if (kept?.stamp !== stamp) return
    void update<Sizes>(SIZES, (sizes = new Map()) => {
      if (sizes.delete(key)) sizes.set(key, kept.file.byteLength)
      return sizes
    }, originals()).catch(() => {})
    return kept.file
  } catch {
    return undefined
  }
}

export async function keepFile(key: string, stamp: string, file: ArrayBuffer) {
  try {
    await originals()('readwrite', (saved) => {
      const request: IDBRequest<Sizes | undefined> = saved.get(SIZES)
      request.onsuccess = () => {
        const sizes = request.result ?? new Map()
        sizes.delete(key)
        sizes.set(key, file.byteLength)
        let total = [...sizes.values()].reduce((sum, size) => sum + size, 0)
        for (const [oldest, size] of sizes) {
          if (total <= KEEP_BYTES) break
          saved.delete(oldest)
          sizes.delete(oldest)
          total -= size
        }
        saved.put({ stamp, file }, key)
        saved.put(sizes, SIZES)
      }
      return promisifyRequest(saved.transaction)
    })
  } catch (error) {
    if ((error as Error)?.name === 'QuotaExceededError') await clearFiles().catch(() => {})
  }
}
