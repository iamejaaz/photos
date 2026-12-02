import { readString, writeString } from '@/utils/localStorage'

const KEY = 'photos-theme'

export const rememberTheme = (mode: string) => writeString(KEY, mode)

export function applyRememberedTheme() {
  const mode = readString(KEY, '')
  if (mode !== 'light' && mode !== 'dark') return
  const root = document.documentElement
  root.dataset.themeMode = mode
  root.dataset.theme = mode
}
