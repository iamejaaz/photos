const DRIVE = '/api/suite/drive'
const CHUNK_SIZE = 16 * 1024 * 1024

type UploadSession =
  | { upload_id: string; mode: 'chunked' }
  | { upload_id: string; mode: 'direct'; url: string; fields: Record<string, string> }
interface BatchResult {
  ok: string[]
  failed: { node: string; type: string; message: string }[]
}

export class DriveRequestError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly type?: string,
    readonly freeTitle?: string,
  ) {
    super(message)
  }
}

async function drive<T>(method: string, path: string, body?: unknown, signal?: AbortSignal): Promise<T> {
  const bytes = body instanceof Blob
  const response = await fetch(`${DRIVE}/${path}`, {
    method,
    signal,
    body: body === undefined ? undefined : bytes ? body : JSON.stringify(body),
    headers: {
      'Content-Type': bytes ? 'application/octet-stream' : 'application/json',
      'X-Frappe-CSRF-Token': window.csrf_token ?? '',
    },
  })
  if (!response.ok) {
    const { message, first } = await readError(response)
    throw new DriveRequestError(message, response.status, first?.type, first?.free_title)
  }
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

async function withFreeTitle<T>(title: string, send: (title: string) => Promise<T>) {
  try {
    return await send(title)
  } catch (error) {
    if (!(error instanceof DriveRequestError) || error.type !== 'DriveConflict' || !error.freeTitle) throw error
    return send(error.freeTitle)
  }
}

const MEDIA = /^(image|video)\//
const RAW = /\.(cr2|cr3|nef|arw|dng|raf|orf|rw2|pef|srw)$/i

async function sendDirect(session: Extract<UploadSession, { mode: 'direct' }>, file: File, signal?: AbortSignal) {
  const form = new FormData()
  for (const [key, value] of Object.entries(session.fields)) form.append(key, value)
  form.append('file', file)
  const response = await fetch(session.url, { method: 'POST', body: form, signal })
  if (!response.ok) throw new Error(__('Upload failed. Try again.'))
}

async function sendFile(file: File, parent: string, onProgress: (loaded: number) => void, signal?: AbortSignal) {
  let title = file.name
  const session = await withFreeTitle(title, (filename) => {
    title = filename
    return drive<UploadSession>(
      'POST',
      'uploads',
      { parent_node: parent, filename, size: file.size, ...(file.type ? { mime: file.type } : {}) },
      signal,
    )
  })
  const id = encodeURIComponent(session.upload_id)
  if (session.mode === 'direct') await sendDirect(session, file, signal)
  else {
    let offset = 0
    while (offset < file.size) {
      const chunk = file.slice(offset, offset + CHUNK_SIZE)
      const reply = await drive<{ received: number }>('PUT', `uploads/${id}/chunk?offset=${offset}`, chunk, signal)
      if (reply.received <= offset) throw new Error(__('Upload failed. Try again.'))
      offset = reply.received
      onProgress(Math.min(file.size, offset))
    }
  }
  const node = await withFreeTitle(title, (name) =>
    drive<{ name: string; mime?: string | null }>('POST', `uploads/${id}/finish`, {
      parent_node: parent,
      title: name,
      ...(file.lastModified ? { content_modified: new Date(file.lastModified).toISOString() } : {}),
    }),
  )
  if (node?.mime && !MEDIA.test(node.mime) && !RAW.test(file.name)) {
    await deleteForever([node.name]).catch(() => {})
    throw new Error(__('This file is damaged and could not be read'))
  }
  onProgress(file.size)
  return node?.name ?? null
}

export async function uploadFile(
  file: File,
  parent: string,
  onProgress: (loaded: number) => void,
  signal?: AbortSignal,
) {
  try {
    return await sendFile(file, parent, onProgress, signal)
  } catch (error) {
    if (error instanceof TypeError) throw new Error(__('Upload failed. Try again.'))
    throw error
  }
}

async function readError(response: Response) {
  const fallback = response.status === 413 ? __('This file is too large') : __('Upload failed. Try again.')
  try {
    const body = await response.json()
    const first = Array.isArray(body.errors) ? body.errors[0] : undefined
    if (first?.message) return { message: first.message as string, first }
    const messages = JSON.parse(body._server_messages || '[]')
    if (messages.length) return { message: JSON.parse(messages[0]).message as string, first }
    return { message: (response.status < 500 && body.exception) || fallback, first }
  } catch {
    return { message: fallback, first: undefined }
  }
}
export const errorMessage = async (response: Response) => (await readError(response)).message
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
