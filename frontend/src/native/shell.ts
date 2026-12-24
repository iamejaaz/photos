import { nativePlugin } from './platform'
import type { MovieProgress } from './movie'

export type PhotosShellPlugin = {
  passkey(options: { create: boolean; host: string; name: string; challenge: string; salt: string; id: string; request: string }): Promise<{ id: string; output?: string }>
  vaultTrustStatus(options: { scope: string }): Promise<{ available: boolean; saved: boolean; biometric: boolean }>
  saveVaultKey(options: { scope: string; key: string; biometric: boolean }): Promise<void>
  unlockVaultKey(options: { scope: string; title: string }): Promise<{ key: string }>
  forgetVaultKey(options: { scope: string }): Promise<void>
  authorize(options: {
    url: string
    scheme: string
    redirect: string
  }): Promise<{ url?: string; cancelled?: boolean }>
  openExternal(options: { url: string; returns?: boolean }): Promise<void>
  shareText(options: { text: string }): Promise<void>
  screenLockAvailable(): Promise<{ available: boolean }>
  confirmScreenLock(options: { title: string }): Promise<{ confirmed: boolean }>
  appLock(): Promise<{ delay: number; available: boolean; blocksScreenshots: boolean }>
  setAppLock(options: { delay: number; title: string }): Promise<{ confirmed: boolean }>
  captureScreen(): Promise<{ dataUrl: string }>
  setLandscape(options: { landscape: boolean }): Promise<void>
  setDarkWindow(options: { dark: boolean }): Promise<void>
  setTheme(options: { mode: 'light' | 'dark' | 'automatic' }): Promise<void>
  canInstallUpdates(): Promise<{ allowed: boolean }>
  installUpdate(options: { url: string }): Promise<{ needsPermission?: boolean }>
  movieProgress(options: MovieProgress): Promise<void>
  addListener(
    event: 'shared',
    listener: (shared: { count: number }) => void,
  ): Promise<{ remove(): Promise<void> }>
  addListener(
    event: 'updateProgress',
    listener: (progress: { percent: number }) => void,
  ): Promise<{ remove(): Promise<void> }>
}

export const photosShell = nativePlugin<PhotosShellPlugin>('PhotosShell')
