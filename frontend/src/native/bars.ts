import { StatusBar, Style } from '@capacitor/status-bar'

import { nativePlatform } from './platform'
import { photosShell } from './shell'

export async function viewerBars(open: boolean, chrome: boolean) {
  if (nativePlatform() === 'android') {
    await photosShell()
      .then(({ plugin }) => plugin.setDarkWindow({ dark: open }))
      .catch(() => {})
  }
  await StatusBar.setStyle({ style: open ? Style.Dark : Style.Default }).catch(() => {})
  await (open && !chrome ? StatusBar.hide() : StatusBar.show()).catch(() => {})
}
