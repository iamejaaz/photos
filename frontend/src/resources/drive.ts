import { getSessionUser } from '@/boot/session'
import { readEncrypted } from '../vault/media'
import { privateFetch, sendSigned } from '../vault/transport'
import { enrolled, currentKey, vaultCall } from '../vault/session'
import { decryptBlob, encryptedName, encryptMedia } from '../vault/crypto'

const DRIVE = '/api/suite/drive'
const CHUNK_SIZE = 16 * 1024 * 1024
const CHUNK_WAITS = [1000, 3000, 6000]

type UploadSession =
  | { upload_id: string; mode: 'chunked' }
  | { upload_id: string; mode: 'direct'; url: string; fields: Record<string, string> }
interface BatchResult {
  ok: string[]
  failed: { node: string; type: string; message: string }[]
}

async function drive<T>(method: string, path: string, body?: unknown, signal?: AbortSignal): Promise<T> {
  const bytes = body instanceof Blob
  const response = await privateFetch(`${DRIVE}/${path}`, {
    method,
    signal,
    body: body === undefined ? undefined : bytes ? body : JSON.stringify(body),
    headers: {
      'Content-Type': bytes ? 'application/octet-stream' : 'application/json',
      'X-Frappe-CSRF-Token': window.csrf_token ?? '',
    },
  })
  if (!response.ok) throw Object.assign(new Error(await errorMessage(response)), { status: response.status })
  const text = await response.text()
  return (text ? JSON.parse(text).data : undefined) as T
}

const batch = async (path: string, body: unknown) => {
  const result = await drive<BatchResult>('POST', path, body)
  if (result.failed.length) throw new Error(result.failed[0].message)
  return result
}

export const setFavourite = (names: string[], value: boolean) =>
  Promise.all(
    names.map((name) =>
      drive(value ? 'PUT' : 'DELETE', `nodes/${encodeURIComponent(name)}/favourite`, value ? {} : undefined),
    ),
  )
export const trashNodes = (names: string[]) => batch('nodes/batch', { nodes: names, patch: { state: 'Trashed' } })
export const restoreNodes = (names: string[]) => batch('nodes/batch', { nodes: names, patch: { state: 'Active' } })
export async function deleteForever(names: string[]) {
  await drive('POST', 'nodes/batch', { nodes: names, patch: { state: 'Trashed' } })
  return batch('nodes/batch/purge', { nodes: names })
}

async function sendDirect(session: Extract<UploadSession, { mode: 'direct' }>, file: File, signal?: AbortSignal) {
  const form = new FormData()
  for (const [key, value] of Object.entries(session.fields)) {
    if (typeof value !== 'string' || key.toLowerCase() === 'file') throw new Error(__('Invalid storage form'))
    form.append(key, value)
  }
  form.append('file', file)
  const response = await sendSigned(session.url, form, signal)
  if (!response.ok) throw new Error(__('Upload failed. Try again.'))
}

export const pause = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, ms)
    signal?.addEventListener('abort', () => (clearTimeout(timer), resolve()), { once: true })
  })

async function sendChunk(path: string, chunk: Blob, signal?: AbortSignal) {
  const user = getSessionUser()
  for (let attempt = 0; ; attempt++) {
    try {
      return await drive<{ received: number }>('PUT', path, chunk, signal)
    } catch (error) {
      const temporary = error instanceof TypeError || (error as { status?: number }).status! >= 500
      if (!temporary || signal?.aborted || attempt === CHUNK_WAITS.length) throw error
      await pause(CHUNK_WAITS[attempt], signal)
      if (signal?.aborted || getSessionUser() !== user) throw error
    }
  }
}

interface Started {
  parent: string
  id?: string
}

async function received(id: string, file: File, signal?: AbortSignal) {
  try {
    const reply = await sendChunk(`uploads/${encodeURIComponent(id)}/chunk?offset=0`, new Blob(), signal)
    return reply.received <= file.size ? reply.received : undefined
  } catch (error) {
    const status = (error as { status?: number }).status
    if (!status || status >= 500) throw error
  }
}

type Uploaded = { name: string; title: string; parent_node: string; size: number }

async function sendFile(
  file: File,
  parent: string,
  onProgress: (loaded: number) => void,
  signal?: AbortSignal,
  partial: Started = { parent }
) {
  let offset = partial.id && (await received(partial.id, file, signal))
  let session: UploadSession | undefined
  if (offset === undefined || !partial.id) {
    offset = 0
    session = await drive<UploadSession>(
      'POST',
      'uploads',
      { parent_node: parent, filename: file.name, size: file.size, ...(file.type ? { mime: file.type } : {}) },
      signal
    )
    if (!session?.upload_id || !['direct', 'chunked'].includes(session.mode))
      throw new Error(__('Invalid upload session'))
    partial.id = session.mode === 'chunked' ? session.upload_id : undefined
  }
  const id = encodeURIComponent(partial.id ?? session!.upload_id)
  if (session?.mode === 'direct') await sendDirect(session, file, signal)
  else {
    onProgress(offset)
    while (offset < file.size) {
      const chunk = file.slice(offset, offset + CHUNK_SIZE)
      const reply = await sendChunk(`uploads/${id}/chunk?offset=${offset}`, chunk, signal)
      if (reply.received !== offset + chunk.size) throw new Error(__('Upload failed. Try again.'))
      offset = reply.received
      onProgress(Math.min(file.size, offset))
    }
  }
  if (signal?.aborted) throw new DOMException('Cancelled', 'AbortError')
  const node = await drive<Uploaded>('POST', `uploads/${id}/finish`, {
    parent_node: parent,
    title: file.name,
    content_modified: new Date(file.lastModified).toISOString(),
  }, signal)
  if (!node?.name || node.title !== file.name || node.parent_node !== parent || node.size !== file.size)
    throw new Error(__('Could not verify the upload.'))
  onProgress(file.size)
  return node.name
}

export function uploadLegacyFile(
  file: File,
  parent: string,
  onProgress: (loaded: number) => void,
  signal?: AbortSignal
) {
  if (enrolled.value !== false) throw new Error(__('This upload requires an unencrypted library.'))
  return sendFile(file, parent, onProgress, signal)
}

export async function verifyUpload(file: File, title: string, signal?: AbortSignal) {
  const key = currentKey()
  const invalid = new Error(__('Could not verify the stored copy. Keep your original and retry.'))
  if (signal?.aborted || (await encryptedName(key, file)) !== title) throw invalid
  const rows = await vaultCall<{ name: string; title: string }[]>('library', { title })
  if (!Array.isArray(rows) || key !== currentKey() || signal?.aborted) throw invalid
  if (!rows.length) return undefined
  if (rows.length !== 1 || rows[0].title !== title) throw invalid
  const response = await readEncrypted('original', rows[0].name, signal, undefined, 'low')
  const plain = await decryptBlob(key, title, await response.blob()).catch(() => {
    throw invalid
  })
  if (
    plain.size !== file.size ||
    (await encryptedName(key, new File([plain], 'check'))) !== title ||
    key !== currentKey() ||
    signal?.aborted
  )
    throw invalid
  return rows[0].name
}

export let indexed: Promise<void> | undefined

type Kept = Started & { key: ReturnType<typeof currentKey>; encrypted: File }
const kept = new WeakMap<File, Kept>()

export async function uploadFile(
  file: File,
  parent: string,
  onProgress: (loaded: number) => void,
  signal?: AbortSignal
) {
  try {
    const key = currentKey()
    let partial = kept.get(file)
    if (!partial || partial.key !== key || partial.parent !== parent) partial = { key, parent, encrypted: await encryptMedia(key, file) }
    const { encrypted } = partial
    kept.delete(file)
    if (key !== currentKey()) throw new Error(__('Account changed'))
    const progress = (bytes: number) => onProgress(Math.min(bytes, file.size))
    const name = await sendFile(encrypted, parent, progress, signal, partial).catch(async (error) => {
      const { status } = error as { status?: number }
      if (partial.id && (signal?.aborted || error instanceof TypeError || status! >= 500)) kept.set(file, partial)
      if (signal?.aborted || key !== currentKey()) throw error
      // A conflict or lost finish response counts only after a verified readback.
      const verified = await verifyUpload(file, encrypted.name, signal).catch(() => undefined)
      if (!verified) throw error
      kept.delete(file)
      return verified
    })
    if (key !== currentKey()) throw new Error(__('Account changed'))
    void import('../vault/screens').then(({ screenUpload }) => screenUpload(key, name, file, encrypted)).catch(() => {})
    indexed = import('../vault/albums').then(({ indexUpload }) => indexUpload(key, name, file)).catch(() => {})
    return name
  } catch (error) {
    if (error instanceof TypeError) throw new Error(__('Upload failed. Try again.'))
    throw error
  }
}

export async function errorMessage(response: Response) {
  const fallback = response.status === 413 ? __('This file is too large') : __('Upload failed. Try again.')
  try {
    const body = await response.json()
    if (body.errors?.[0]?.message) return body.errors[0].message
    const messages = JSON.parse(body._server_messages || '[]')
    if (messages.length) return JSON.parse(messages[0]).message
    return (response.status < 500 && body.exception) || fallback
  } catch {
    return fallback
  }
}

const OLDER_SITE = /Failed to get method for command|has no attribute|Method not found/

const NETWORK_FAILURE = /^(Failed to fetch|Load failed|NetworkError when attempting to fetch resource\.?)$/
export const CHUNK_FAILURE = /dynamically imported module|Importing a module script failed/

export const errorText = (error: unknown) => {
  const text = (error as { messages?: string[] }).messages?.find(Boolean) || (error as Error)?.message
  if (text && (NETWORK_FAILURE.test(text) || CHUNK_FAILURE.test(text))) return __("You're offline. Connect to the internet and try again.")
  return text && OLDER_SITE.test(text)
    ? __('Your site needs a newer version of Photos for this. Ask your administrator to update it.')
    : text
}
