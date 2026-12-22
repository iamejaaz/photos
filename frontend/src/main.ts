import './index.css'
import { secureOrigin } from './vault/transport'

async function start() {
  if (import.meta.env.VITE_NATIVE) {
    void import('./native/splash').then(({ showSplash }) => showSplash())
    ;(await import('./native/http')).installFetch()
    window.__ = (await import('@/boot/translation')).translate
    const { startNative } = await import('./native/boot')
    if (!(await startNative())) return
  } else if (!secureOrigin(window.location.origin)) {
    document.body.textContent = 'Open Photos over HTTPS to protect your account and media.'
    return
  } else if (import.meta.env.PROD && 'serviceWorker' in navigator) {
    navigator.serviceWorker
      .register('/api/method/photos.api.pwa.service_worker', { scope: '/photos/' })
      .catch(() => {})
  }
  await import('./app')
}

start()
