import { createRouter, createWebHistory } from 'vue-router'

import { useSessionStore } from '@/boot/session'
import { addressedPhoto } from './data/viewer'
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

router.beforeEach((to) => {
  if (!import.meta.env.VITE_NATIVE && !useSessionStore().isLoggedIn && !to.meta.allowGuest) {
    window.location.href = `/login?redirect-to=${encodeURIComponent(`/photos${to.fullPath}`)}`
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

router.onError((error, to, from) => {
  if (
    from.matched.length &&
    /dynamically imported module|Importing a module script failed/.test(String(error?.message))
  ) {
    window.location.assign(import.meta.env.VITE_NATIVE ? to.fullPath : `/photos${to.fullPath}`)
  }
})

export default router
