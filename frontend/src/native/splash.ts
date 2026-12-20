import { SplashScreen } from '@capacitor/splash-screen'

import logo from '../assets/photos.svg?raw'
import './splash.css'

let launch: HTMLElement | undefined
let timeout: number
let ready = false

export function showSplash() {
  if (ready) return
  launch = document.createElement('div')
  launch.className = 'photos-launch'
  launch.setAttribute('aria-hidden', 'true')
  launch.innerHTML = logo
  document.body.append(launch)
  // Hand off the static OS screen as soon as the local artwork is in place.
  void SplashScreen.hide({ fadeOutDuration: 0 }).catch(() => {})
  timeout = window.setTimeout(hideSplash, 8000)
}

export function hideSplash() {
  if (ready) return
  ready = true
  clearTimeout(timeout)
  const overlay = launch
  launch = undefined
  if (!overlay) return SplashScreen.hide({ fadeOutDuration: 0 }).catch(() => {})
  if (matchMedia('(prefers-reduced-motion: reduce)').matches) return overlay.remove()
  // Neither startup nor interaction waits for the animation to finish.
  overlay.animate([{ opacity: 1 }, { opacity: 0 }], 150).finished.finally(() => overlay.remove())
}
