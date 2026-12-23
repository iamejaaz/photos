import { toast } from 'frappe-ui'
import { createRouter, createWebHistory } from 'vue-router'

import { useSessionStore } from '@/boot/session'
import { addressedPhoto } from './data/viewer'
import { CHUNK_FAILURE, errorText } from './resources/drive'
import { routes } from './routes'

declare module 'vue-router' {
  interface RouteMeta {
    allowGuest?: boolean
  }
}

const router = createRouter({
  history: createWebHistory(import.meta.env.VITE_NATIVE ? '/' : '/photos'),
  routes,
})

// Album keys belong only in the fragment. Encoding a full route into a
// redirect query would send that fragment to the login server.
export const loginUrl = (path: string) =>
  '/login?redirect-to=' + encodeURIComponent('/photos' + path.split('#', 1)[0])

router.beforeEach((to) => {
  if (!import.meta.env.VITE_NATIVE && !useSessionStore().isLoggedIn && !to.meta.allowGuest) {
    window.location.href = loginUrl(to.fullPath)
    return false
  }
})

let addressed: string | null = null
router.beforeEach((to) => {
  if (typeof to.query.photo !== 'string') return
  const query = { ...to.query }
  delete query.photo
  addressed = to.query.photo
  return { path: to.path, query, hash: to.hash, replace: true }
})
router.afterEach(() => {
  if (addressed) addressedPhoto.value = addressed
  addressed = null
})

router.onError(async (error, to, from) => {
  if (!from.matched.length || !CHUNK_FAILURE.test(String(error?.message))) return
  const target = import.meta.env.VITE_NATIVE ? to.fullPath : `/photos${to.fullPath}`
  try {
    await fetch(target.split('#', 1)[0], { method: 'HEAD', cache: 'no-store' })
  } catch {
    toast.error(errorText(error))
    return
  }
  window.location.assign(target)
})

export default router
