import { toast } from 'frappe-ui'
import { base64 } from '../vault/crypto'

import { photosBackup } from './backup'
import { accessToken } from './session'
import { APP_HEADERS, bearer, downloadUrl } from './site'

export const savingText = (index: number, total: number, percent: number) => {
  const label = total > 1 ? __('Saving {0} of {1} to your phone', [index, total]) : __('Saving to your phone')
  return percent >= 0 ? `${label} · ${percent}%` : label
}

export async function saveFiles(files: { url: string; name?: string }[]) {
  const { plugin } = await photosBackup()
  const total = files.length
  const progress = toast.loading(savingText(1, total, -1), {
    duration: Infinity,
  })
  const listener = await plugin.addListener('saveProgress', ({ index, percent }) => {
    toast.loading(savingText(index, total, percent), {
      id: progress,
      duration: Infinity,
    })
  })
  let saved = 0
  let failure = ''
  try {
    for (const [index, file] of files.entries()) {
      try {
        await plugin.saveToDevice({
          url: downloadUrl(file.url),
          name: file.name,
          headers: { ...APP_HEADERS, Authorization: bearer(accessToken()) },
          index: index + 1,
          total,
        })
        saved++
      } catch (error) {
        failure ||= (error as Error).message
      }
    }
  } finally {
    listener.remove()
    toast.dismiss(progress)
  }
  const failed = total - saved
  if (failed)
    toast.error(
      failed === 1
        ? __('1 item could not be saved: {0}', [failure])
        : __('{0} items could not be saved: {1}', [failed, failure]),
    )
  if (saved)
    toast.success(saved === 1 ? __('Saved to your phone') : __('{0} items saved to your phone', [saved]))
}

const preparingText = (index: number, total: number, percent = -1) => {
  const label = total > 1 ? __('Preparing {0} of {1} to share', [index, total]) : __('Preparing to share')
  return percent >= 0 ? `${label} · ${percent}%` : label
}

const PIECE = 3 * 1024 * 1024

export async function stage(slot: number, name: string, file: Blob) {
  const { plugin } = await photosBackup()
  await plugin.stageFile({ slot, name })
  for (let at = 0; at < file.size; at += PIECE)
    await plugin.stageFile({ slot, name, data: base64(await file.slice(at, at + PIECE).arrayBuffer()) })
}

export async function shareFiles(files: { url: string; name: string; open?: () => Promise<File> }[]) {
  const { plugin } = await photosBackup()
  const total = files.length
  const progress = toast.loading(preparingText(1, total), { duration: Infinity })
  const listener = await plugin.addListener('shareProgress', ({ index, percent }) => {
    toast.loading(preparingText(index, total, percent), { id: progress, duration: Infinity })
  })
  try {
    const ready = []
    for (const [index, { url, name, open }] of files.entries()) {
      if (!open) {
        ready.push({ url: downloadUrl(url), name })
        continue
      }
      toast.loading(preparingText(index + 1, total), { id: progress, duration: Infinity })
      const file = await open()
      await stage(index, file.name, file)
      ready.push({ name: file.name, mime: file.type })
    }
    await plugin.shareFiles({
      files: ready,
      headers: { ...APP_HEADERS, Authorization: bearer(accessToken()) },
    })
  } finally {
    listener.remove()
    toast.dismiss(progress)
  }
}
