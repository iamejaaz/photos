import { siteOrigin } from './site'
import { nativePlugin } from './platform'

type PhotosMediaPlugin = {
  setSession(options: { origin: string; token: string }): Promise<void>
  trim(options: { budgetBytes: number }): Promise<void>
  openVideo(options: {
    path: string
    mime: string
    key: string
    header: string
    macs: string
    start: number
    size: number
    chunk: number
    kept?: { key: string; stamp: string; fresh: boolean }
  }): Promise<{ id: string; url: string }>
  readVideo(options: { id: string; from: number; to: number }): Promise<{ data: string }>
  wakeVideo(options: { id: string }): Promise<void>
  closeVideo(options: { id: string }): Promise<void>
  closeVideos(): Promise<void>
  decodePhoto(options: { data: string }): Promise<{ data: string; width: number; height: number }>
}
export const media = nativePlugin<PhotosMediaPlugin>('PhotosMedia')

export const setMediaSession = async (token: string) => {
  const { plugin } = await media()
  await plugin.setSession({ origin: token ? siteOrigin() : '', token }).catch(() => {})
}

const BUDGET_BYTES = 500 * 1024 * 1024

export const trimMediaCache = async (budgetBytes = BUDGET_BYTES) => {
  const { plugin } = await media()
  await plugin.trim({ budgetBytes }).catch(() => {})
}
