import { createApp, watch } from 'vue'
import { createPinia } from 'pinia'

import '@/boot/config'
import { getSessionUser, userResource } from '@/boot/session'
import { translationPlugin } from '@/boot/translation'
import App from './App.vue'
import { offline } from './native/offline'
import { keepPage } from './keptPage'
import { retryFailedImages } from './retryImages'
import { watchKeyboard } from './keyboard'
import { watchProblems } from './data/problems'
import { prepareDevice } from './vault/trust'
import { sodium } from './vault/crypto'
import router from './router'
import { animatePageChanges } from './pageTransitions'

if (!import.meta.env.VITE_NATIVE && import.meta.env.PROD) keepPage()
retryFailedImages()
watchProblems()
watchKeyboard()
if (getSessionUser()) {
  userResource.fetch()
  if (!/^#key=/.test(window.location.hash)) {
    void import('./vault/VaultDialog.vue')
    void import('./pages/Timeline.vue')
    prepareDevice()
    void sodium()
  }
}
watch(offline, (now) => !now && getSessionUser() && userResource.fetch().catch(() => {}))

const app = createApp(App)
app.use(createPinia())
app.use(router)
animatePageChanges(router)
app.use(translationPlugin)

router.isReady().then(() => {
  app.mount('#app')
  if (import.meta.env.VITE_NATIVE) {
    import('./native/splash').then(({ hideSplash }) => hideSplash())
    import('./native/bars').then(({ barsFollowTheme }) => barsFollowTheme())
    import('./native/open').then(({ watchSharedItems }) => watchSharedItems())
  }
})
