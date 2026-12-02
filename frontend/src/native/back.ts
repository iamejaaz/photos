import { App } from '@capacitor/app'

import { closeTopLayer } from '../composables/useBackClose'

export async function watchBackButton() {
  await App.addListener('backButton', ({ canGoBack }) => {
    if (closeTopLayer()) return
    if (canGoBack && (window.location.pathname !== '/' || window.history.state?.photosLayer))
      window.history.back()
    else App.minimizeApp()
  })
}
