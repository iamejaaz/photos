export function watchKeyboard() {
  const view = window.visualViewport
  if (!view) return
  const root = document.documentElement
  const place = () => {
    const height = root.clientHeight
    const open = view.scale < 1.01 && height - view.height > 100
    root.toggleAttribute('data-keyboard', open)
    root.style.setProperty('--photos-view-top', `${view.offsetTop}px`)
    root.style.setProperty('--photos-view-bottom', `${Math.max(0, height - view.offsetTop - view.height)}px`)
  }
  view.addEventListener('resize', place)
  view.addEventListener('scroll', place)
}
