import { ref } from 'vue'
import { getSessionUser } from '@/boot/session'
import { readString, remove, writeString } from '@/utils/localStorage'

const SHARED_KEY = 'photos-recent-searches'
const RECENT_KEY = `${SHARED_KEY}:${getSessionUser() ?? ''}`
remove(SHARED_KEY)
const readRecent = () => {
  try {
    return JSON.parse(readString(RECENT_KEY, '[]')) as string[]
  } catch {
    return []
  }
}
export const recentSearches = ref<string[]>(readRecent())
export function rememberSearch(term: string) {
  const value = term.trim()
  if (!value) return
  recentSearches.value = [
    value,
    ...recentSearches.value.filter((item) => !value.toLowerCase().startsWith(item.toLowerCase())),
  ].slice(0, 8)
  writeString(RECENT_KEY, JSON.stringify(recentSearches.value))
}
export function clearRecentSearches() {
  recentSearches.value = []
  remove(RECENT_KEY)
}
