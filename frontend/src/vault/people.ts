import { get, set } from 'idb-keyval'
import { peopleRule, ruleConfirmed, wrapMatch } from './albums'
import { decryptPreview } from './crypto'
import { readEncrypted } from './media'
import { currentKey } from './session'
import { privateCall, privateFetch } from './transport'

type Rule = { name: string; key_epoch: string; people_rule: string }
type Media = { name: string; title: string; blob: string }
type Batch = { rules: Rule[]; files: Media[]; revision: string }
const api = 'photos.api.people_albums.'
const digests = {
  face_detector: '8f2383e4dd3cfbb4553ea8718107fc0423210dc964f9f4280604804ed2552fa4',
  face_embedder: 'a7933ea5330113b01c9b60351d8f4c33003f145d8470ac5f0e52ee2effe25c60',
}

async function model(key: keyof typeof digests, signal: AbortSignal) {
  const digest = digests[key]
  const valid = async (data: ArrayBuffer) => {
    const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', data))
    return Array.from(hash, b => b.toString(16).padStart(2, '0')).join('') === digest
  }
  const cached = await get<ArrayBuffer>(digest).catch(() => undefined)
  if (cached && await valid(cached)) return cached
  const response = await privateFetch('/api/method/' + api + 'model?key=' + key, { signal })
  if (!response.ok) throw new Error('Missing model')
  const data = await response.arrayBuffer()
  if (!await valid(data)) throw new Error('Invalid model')
  await set(digest, data).catch(() => {})
  return data
}

export type Face = { vector: Float32Array; box: number[]; clear: boolean }

export function run(worker: Worker, data: unknown, signal: AbortSignal, transfer: Transferable[] = []) {
  return new Promise<Face[]>((resolve, reject) => {
    signal.throwIfAborted()
    const abort = () => reject(signal.reason)
    signal.addEventListener('abort', abort, { once: true })
    worker.onerror = () => {
      signal.removeEventListener('abort', abort)
      reject(new Error('Face worker failed'))
    }
    worker.onmessage = event => {
      signal.removeEventListener('abort', abort)
      if (event.data.error) reject(new Error(event.data.error))
      else resolve(event.data)
    }
    worker.postMessage(data, transfer)
  })
}

export async function faceWorker(signal: AbortSignal) {
  const detector = await model('face_detector', signal)
  const embedder = await model('face_embedder', signal)
  signal.throwIfAborted()
  const worker = new Worker(new URL('./faces.worker.ts', import.meta.url), { type: 'module' })
  try {
    await run(worker, { detector, embedder }, signal, [detector, embedder])
    return worker
  } catch (error) {
    worker.terminate()
    throw error
  }
}

async function scan(signal: AbortSignal) {
  const key = currentKey()
  let after = ''
  let worker: Worker | undefined
  try {
    while (!signal.aborted && !document.hidden && currentKey() === key) {
      const batch = await privateCall<Batch>(api + 'pending', { after })
      if (!batch.files.length || signal.aborted) break
      if (batch.rules.some(rule => !ruleConfirmed(rule.people_rule) || rule.key_epoch.startsWith('m:'))) break
      const rules = await Promise.all(batch.rules.map(async rule => ({
        ...rule, profiles: await peopleRule(key, rule.name, rule.people_rule),
      })))
      if (!worker) {
        worker = await faceWorker(signal)
      }
      for (const file of batch.files) {
        if (signal.aborted || document.hidden || currentKey() !== key) return
        after = file.name
        try {
          await matchFile(file, worker, rules, batch.revision, key, signal)
        } catch (error) {
          if (signal.aborted) throw error
          console.warn('Photos will retry a skipped People album item')
        }
      }
      if (batch.files.length < 24) break
    }
  } finally {
    worker?.terminate()
  }
}

async function matchFile(
  file: Media, worker: Worker, rules: (Rule & { profiles: Awaited<ReturnType<typeof peopleRule>> })[],
  revision: string, key: Uint8Array, signal: AbortSignal
) {
  const response = await readEncrypted('preview', file.name, signal, undefined, 'low')
  const packet = await response.arrayBuffer()
  const preview = await decryptPreview(key, file.title, packet)
  const jpeg = Uint8Array.from(atob(preview.thumb), c => c.charCodeAt(0))
  const faces = await run(worker, new Blob([jpeg], { type: 'image/jpeg' }), signal)
  const matches: Record<string, string> = Object.create(null)
  for (const rule of rules) {
    if (faces.some(({ vector: face }) => rule.profiles.some(profile =>
      profile.vector.reduce((sum, value, i) => sum + face[i] * value, 0) > 0.55
    ))) {
      matches[rule.name] = await wrapMatch(key, rule.key_epoch, file.name, new Uint8Array(packet))
    }
  }
  if (signal.aborted || currentKey() !== key) return
  await privateCall(api + 'complete', { node: file.name, blob: file.blob, matches, revision })
}

export function scheduleMatching(signal: AbortSignal) {
  if (signal.aborted) return
  let running = false
  async function start() {
    if (running || signal.aborted || document.hidden) return
    running = true
    try {
      await scan(signal)
    } catch {
      if (!signal.aborted) console.warn('Photos will retry People albums on the next scan')
    } finally {
      running = false
    }
  }
  const timer = setInterval(start, 60000)
  signal.addEventListener('abort', () => clearInterval(timer), { once: true })
  document.addEventListener('visibilitychange', start, { signal })
  void start()
}
