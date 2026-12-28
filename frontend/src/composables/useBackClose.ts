import { nextTick, onBeforeUnmount, ref, watch } from 'vue'

const stack: (() => void)[] = []
const openOverlay = () =>
  document.querySelector(
    '[role="dialog"][data-state="open"], [role="alertdialog"][data-state="open"], [role="menu"][data-state="open"]',
  )

export const overlayOpen = () => Boolean(openOverlay())
export const closeOverlay = () => {
  const overlay = openOverlay()
  overlay?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
  return Boolean(overlay)
}

export const closeTopLayer = () => {
  if (closeOverlay()) return true
  const close = stack[stack.length - 1]
  close?.()
  return Boolean(close)
}

export const backEntry = ref(0)
const held = () => Boolean(history.state?.photosLayer)
let leaving = 0

export async function released() {
  for (let i = 0; i < 100 && (stack.length || held()); i++) await new Promise((resolve) => setTimeout(resolve, 20))
}

function hold() {
  if (stack.length && !held()) {
    const position = (history.state?.position ?? 0) + 1
    history.pushState({ ...history.state, position, photosLayer: true }, '')
    backEntry.value++
  } else if (!stack.length && held()) {
    leaving++
    history.back()
  }
}

window.addEventListener('popstate', () => {
  if (leaving) leaving--
  else if (stack.length && !held()) closeTopLayer()
  nextTick(hold)
})

export function useBackClose(isOpen: () => boolean, close: () => void) {
  const remove = () => {
    const index = stack.indexOf(close)
    if (index < 0) return
    stack.splice(index, 1)
    hold()
  }
  watch(isOpen, (open) => (open ? (stack.push(close), hold()) : remove()), { immediate: true })
  onBeforeUnmount(remove)
}
