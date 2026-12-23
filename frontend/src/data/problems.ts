import { unlocked, visible as vaultVisible } from '../vault/session'
import { reactive } from 'vue'
import { toast } from 'frappe-ui'

const KEEP_ERRORS = 15
const SCREENSHOT_SIDE = 1280
const DIALOG_OPEN_MS = 250

export const recentErrors: string[] = []
export const problemReport = reactive({
  open: false,
  page: '',
  screenshot: null as string | null,
  capturing: false,
})

export function recordError(text: unknown) {
  if (!text || unlocked.value || vaultVisible.value || window.location.hash) return
  // A late error may still contain the previous album URL after navigation.
  if (/(?:key(?:=|%3d)|[A-Za-z0-9_-]{43})/i.test(String(text))) return
  recentErrors.push(`${new Date().toISOString()} ${window.location.pathname} ${String(text).slice(0, 500)}`)
  if (recentErrors.length > KEEP_ERRORS) recentErrors.shift()
}

export async function reportProblem() {
  if (vaultVisible.value) return
  problemReport.page = window.location.pathname
  problemReport.screenshot = null
  if (unlocked.value || window.location.hash) {
    problemReport.open = true
    return
  }
  if (import.meta.env.VITE_NATIVE) {
    problemReport.screenshot = await captureNative().catch(screenshotFailed)
    problemReport.open = true
    return
  }
  const onScreen = new Set(document.body.children)
  problemReport.capturing = true
  problemReport.open = true
  await new Promise((painted) => setTimeout(painted, DIALOG_OPEN_MS))
  if (!unlocked.value && !vaultVisible.value && !window.location.hash)
    problemReport.screenshot = await capturePage(onScreen).catch(screenshotFailed)
  problemReport.capturing = false
}

function screenshotFailed(error: unknown) {
  recordError(
    `Screenshot failed: ${error instanceof Error ? `${error.name}: ${error.message}` : String(error)}`,
  )
  return null
}

async function captureNative() {
  const { photosShell } = await import('../native/shell')
  const { plugin } = await photosShell()
  return (await plugin.captureScreen()).dataUrl
}

async function capturePage(onScreen: Set<Element>) {
  const { toJpeg } = await import('html-to-image')
  const scale = Math.min(1, SCREENSHOT_SIDE / Math.max(window.innerWidth, window.innerHeight))
  return toJpeg(document.body, {
    quality: 0.75,
    pixelRatio: scale,
    width: window.innerWidth,
    height: window.innerHeight,
    backgroundColor: getComputedStyle(document.body).backgroundColor,
    filter: (node) =>
      !(node instanceof HTMLElement && node.parentElement === document.body) ||
      (onScreen.has(node) && !node.querySelector('[data-problem-report]')),
  })
}

export function shrinkImage(file: File) {
  return new Promise<string>((resolve, reject) => {
    const image = new Image()
    image.onload = () => {
      const scale = Math.min(1, SCREENSHOT_SIDE / Math.max(image.width, image.height))
      const canvas = document.createElement('canvas')
      canvas.width = Math.round(image.width * scale)
      canvas.height = Math.round(image.height * scale)
      canvas.getContext('2d')!.drawImage(image, 0, 0, canvas.width, canvas.height)
      URL.revokeObjectURL(image.src)
      resolve(canvas.toDataURL('image/jpeg', 0.8))
    }
    image.onerror = reject
    image.src = URL.createObjectURL(file)
  })
}

export function watchProblems() {
  window.addEventListener('error', (event) => recordError(event.message))
  window.addEventListener('unhandledrejection', (event) =>
    recordError((event.reason as Error)?.message ?? event.reason),
  )
  const showError = toast.error
  toast.error = (message, data) => {
    recordError(typeof message === 'string' ? message : '')
    return showError(message, {
      action: { label: __('Report'), onClick: () => reportProblem() },
      ...data,
    })
  }
}
