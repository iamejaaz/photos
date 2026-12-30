import { onBeforeUnmount, ref } from 'vue'

import { listenNative, nativePlugin } from './platform'

export type BackupStatus = {
  storageUnavailable?: boolean
  enabled: boolean
  wifiOnly: boolean
  network: 'wifi' | 'mobile' | 'none'
  includeVideos: boolean
  skippedFolders: string[]
  permission: 'granted' | 'partial' | 'denied' | 'prompt'
  asksNotifications?: boolean
  running: boolean
  total: number
  done: number
  backedUp: number
  lastRun: number | null
  lastError: string | null
  canFree?: boolean
  attention?: number
  attentionReason?: string
  signedIn: boolean
  site: string
  user: string
}

export type BackupFolder = { id: string; name?: string; count?: number }

export type PhoneCopy = { id: string; size: number; taken: number; stored: boolean; node?: string }

export type PhotosBackupPlugin = {
  setVaultKey(options: { key: string; site: string; user: string }): Promise<void>
  stageFile(options: { slot: number; name: string; data?: string; video?: string }): Promise<void>
  saveVaultPhoto(options: { slot: number; name: string; mime: string }): Promise<void>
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
    skippedFolders?: string[]
  }): Promise<BackupStatus>
  getFolders(): Promise<{ folders: BackupFolder[] }>
  requestPermission(): Promise<BackupStatus>
  openSettings(): Promise<void>
  runNow(options?: { anyNetwork: boolean }): Promise<void>
  findCopies(): Promise<{ items: PhoneCopy[] }>
  stopFinding(): Promise<void>
  matchCopy(options: { id: string; key: string; header: string; macs: string }): Promise<{ match: boolean }>
  removeCopies(options: { ids: string[] }): Promise<{ removed: boolean }>
  signOut(options?: { site: string }): Promise<void>
  saveToDevice(options: {
    url: string
    name?: string
    headers: Record<string, string>
    index?: number
    total?: number
  }): Promise<void>
  shareFiles(options: {
    files: { url?: string; name: string; mime?: string }[]
    headers: Record<string, string>
  }): Promise<void>
  addListener(event: 'status', listener: (status: BackupStatus) => void): Promise<{ remove(): Promise<void> }>
  addListener(event: 'freeProgress', listener: (progress: { done: number; total: number }) => void): Promise<{ remove(): Promise<void> }>
  addListener(
    event: 'saveProgress' | 'shareProgress',
    listener: (progress: { index: number; total: number; percent: number }) => void,
  ): Promise<{ remove(): Promise<void> }>
}

export const photosBackup = nativePlugin<PhotosBackupPlugin>('PhotosBackup')

export async function stopSiteBackup(site: string) {
  const { plugin } = await photosBackup()
  const status = await plugin.getStatus().catch(() => null)
  if (status?.storageUnavailable || (status?.signedIn && status.site === site))
    await plugin.signOut({ site })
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

export const leftToBackUp = (status: BackupStatus) => Math.max(0, status.total - status.done - (status.attention ?? 0))

export function backupLabel(value: BackupStatus, opening = false) {
  if (value.storageUnavailable) return __('Backup paused')
  if (!value.enabled) return __('Backup is off')
  if (!canBackUp(value)) return __('Allow photo access')
  const left = leftToBackUp(value)
  if (value.running && left) return __('{0} of {1}', [value.done, value.total])
  if (waitingFor(value) === 'wifi') return __('Waiting for Wi-Fi')
  if (waitingFor(value) === 'internet') return __("You're offline")
  if (value.lastError && !value.running) return __('Backup paused')
  if (left) return opening ? __('Starting…') : __('{0} items waiting', [left])
  if (!value.lastRun || (value.running && !value.total)) return __('Starting…')
  if (value.attention) return __('{0} not backed up', [value.attention])
  if (value.permission === 'partial') return __('Some backed up')
  return ''
}

export function useBackupStatus() {
  const status = ref<BackupStatus | null>(null)
  onBeforeUnmount(
    listenNative(async () => {
      const { plugin } = await photosBackup()
      status.value = await plugin.getStatus().catch(() => null)
      return plugin.addListener('status', (next) => (status.value = next))
    }),
  )
  return status
}
