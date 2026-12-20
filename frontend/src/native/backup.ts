import { onBeforeUnmount, ref } from 'vue'

import { listenNative, nativePlugin } from './platform'

export type BackupStatus = {
  enabled: boolean
  wifiOnly: boolean
  network: 'wifi' | 'mobile' | 'none'
  includeVideos: boolean
  permission: 'granted' | 'partial' | 'denied' | 'prompt'
  asksNotifications?: boolean
  running: boolean
  total: number
  done: number
  backedUp: number
  lastRun: number | null
  lastError: string | null
  signedIn: boolean
  site: string
  user: string
}

export type PhotosBackupPlugin = {
  setVaultKey(options: { key: string; site: string; user: string }): Promise<void>
  saveVaultPhoto(options: { data: string; name: string; mime: string }): Promise<void>
  configure(options: {
    site: string
    user: string
    clientId: string
    accessToken: string
    refreshToken: string
    expiresIn: number
  }): Promise<void>
  getStatus(): Promise<BackupStatus>
  setOptions(options: {
    enabled?: boolean
    wifiOnly?: boolean
    includeVideos?: boolean
  }): Promise<BackupStatus>
  requestPermission(): Promise<BackupStatus>
  openSettings(): Promise<void>
  runNow(): Promise<void>
  signOut(): Promise<void>
  findFreeable(): Promise<{ count: number; bytes: number }>
  freeUpSpace(): Promise<{ count: number; bytes: number }>
  saveToDevice(options: {
    url: string
    name?: string
    headers: Record<string, string>
    index?: number
    total?: number
  }): Promise<void>
  shareFiles(options: {
    files: { url: string; name: string }[]
    headers: Record<string, string>
  }): Promise<void>
  addListener(event: 'status', listener: (status: BackupStatus) => void): Promise<{ remove(): Promise<void> }>
  addListener(
    event: 'saveProgress' | 'shareProgress',
    listener: (progress: { index: number; total: number; percent: number }) => void,
  ): Promise<{ remove(): Promise<void> }>
}

export const photosBackup = nativePlugin<PhotosBackupPlugin>('PhotosBackup')

export async function stopSiteBackup(site: string) {
  const { plugin } = await photosBackup()
  const status = await plugin.getStatus().catch(() => null)
  if (status?.signedIn && status.site === site) await plugin.signOut()
}

export const canBackUp = (status: BackupStatus) =>
  status.permission === 'granted' || status.permission === 'partial'

export async function startBackup(): Promise<BackupStatus> {
  const { plugin } = await photosBackup()
  const status = await plugin.requestPermission()
  if (!canBackUp(status)) return status
  return plugin.setOptions({ enabled: true })
}

export function waitingFor(status: BackupStatus): 'wifi' | 'internet' | null {
  if (!status.enabled || status.running) return null
  if (status.network === 'none') return 'internet'
  if (status.wifiOnly && status.network === 'mobile') return 'wifi'
  return null
}

export function useBackupStatus() {
  const status = ref<BackupStatus | null>(null)
  onBeforeUnmount(
    listenNative(async () => {
      const { plugin } = await photosBackup()
      status.value = await plugin.getStatus()
      return plugin.addListener('status', (next) => (status.value = next))
    }),
  )
  return status
}
