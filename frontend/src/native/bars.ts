import { watch } from 'vue'
import { StatusBar, Style } from '@capacitor/status-bar'

import { resolvedTheme, setupTheme, themeMode } from '@/utils/setupTheme'

import { nativePlatform } from './platform'
import { photosShell } from './shell'
import { rememberTheme } from './theme'

export async function viewerBars(open: boolean, chrome: boolean) {
  if (nativePlatform() === 'android') {
    await photosShell()
      .then(({ plugin }) => plugin.setDarkWindow({ dark: open }))
      .catch(() => {})
  }
  const dark = open || resolvedTheme.value === 'dark'
  await StatusBar.setStyle({ style: dark ? Style.Dark : Style.Light }).catch(() => {})
  await (open && !chrome ? StatusBar.hide() : StatusBar.show()).catch(() => {})
}

export async function barsFollowTheme() {
  await setupTheme()
  const { plugin } = await photosShell()
  watch(
    themeMode,
    (mode) => {
      rememberTheme(mode)
      plugin.setTheme({ mode }).catch(() => {})
    },
    { immediate: true },
  )
}
