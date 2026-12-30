<template>
  <FrappeUIProvider>
    <div v-if="!loggedIn" :inert="lightbox.open" class="flex h-full flex-col bg-surface-base">
      <header class="flex items-center justify-between border-b px-3 py-2 sm:px-5">
        <div class="flex items-center gap-2">
          <img :src="photosLogo" class="size-7" alt="" />
          <span class="text-base font-semibold text-ink-gray-9">{{ __('Photos') }}</span>
        </div>
        <Button variant="subtle" @click="signIn">
          {{ __('Sign in') }}
        </Button>
      </header>
      <div class="min-h-0 flex-1 overflow-y-auto">
        <router-view :key="$route.fullPath" />
      </div>
    </div>
    <DesktopShell v-else-if="isDesktop" :inert="lightbox.open" class="isolate">
      <template #sidebar><PhotosSidebar /></template>
      <div class="relative flex min-h-full flex-col bg-surface-base">
        <router-view v-slot="{ Component, route: current }">
          <KeepAlive :key="Number(unlocked)" :include="KEEP_ALIVE">
            <component :is="Component" :key="current.name === 'photos-search' ? current.path : current.fullPath" />
          </KeepAlive>
        </router-view>
      </div>
    </DesktopShell>
    <MobileShell v-else :inert="lightbox.open" class="isolate">
      <div class="relative flex min-h-full flex-col bg-surface-base pb-[calc(5rem+var(--inset-bottom,0px))]">
        <PullToRefresh />
        <router-view v-slot="{ Component, route: current }">
          <KeepAlive :key="Number(unlocked)" :include="KEEP_ALIVE">
            <component :is="Component" :key="current.name === 'photos-search' ? current.path : current.fullPath" />
          </KeepAlive>
        </router-view>
      </div>
      <template #nav>
        <nav
          ref="mobileNavBar"
          class="pointer-events-none absolute inset-x-0 bottom-0 z-20 flex justify-center px-3 pb-[calc(0.75rem+var(--inset-bottom,0px))] transition-transform duration-200 ease-out will-change-transform [view-transition-name:photos-nav]"
          :class="{ 'translate-y-[150%]': hideMobileNav }"
        >
          <div
            class="pointer-events-auto flex items-center gap-1 rounded-full p-1.5 shadow-xl ring-1 ring-black/5"
            :class="native ? 'bg-surface-base' : 'bg-surface-base/90 backdrop-blur-md'"
          >
            <router-link
              v-for="item in mobileNav"
              :key="item.label"
              :to="item.to"
              :aria-label="item.label"
              @click="route.name === item.to.name && shellScrollContainer?.scrollTo({ top: 0, behavior: 'smooth' })"
              class="relative flex flex-col items-center gap-0.5 rounded-full px-4 py-1.5 text-xs transition-colors"
              :class="
                activeTab === item.to.name
                  ? 'bg-surface-gray-3 font-semibold text-ink-gray-9'
                  : 'text-ink-gray-6'
              "
            >
              <component :is="item.icon" class="size-5" />
              <span
                v-if="item.to.name === 'photos-sharing' && hasNewShares"
                class="absolute right-4 top-1.5 size-2 rounded-full bg-surface-gray-7"
                :aria-label="__('New')"
              />
              <span>{{ item.label }}</span>
            </router-link>
          </div>
        </nav>
      </template>
    </MobileShell>
    <div
      v-if="dragging"
      class="fixed inset-0 z-40 flex items-center justify-center bg-surface-base/80 backdrop-blur-sm"
      @dragleave.self="dragging = false"
    >
      <div
        class="pointer-events-none flex flex-col items-center gap-3 rounded-8 border-2 border-dashed border-outline-gray-3 px-16 py-12"
      >
        <LucideUpload class="size-8 text-ink-gray-6" />
        <div class="text-lg font-medium text-ink-gray-8">
          {{ __('Drop to add photos and videos') }}
        </div>
        <div class="text-base text-ink-gray-5">
          {{ albumDrop && enrolled === false ? __('Album uploads are unencrypted.') : __('Your device encrypts photos and videos before uploading them.') }}
        </div>
      </div>
    </div>
    <VaultDialog v-if="loggedIn && vaultVisible" />
    <ApproveDevice v-if="loggedIn && unlocked" />
    <UploadPanel v-if="loggedIn" ref="uploadPanel" />
    <MovieProgress v-if="loggedIn" :upload-panel="uploadPanel" />
    <Lightbox />
    <MemoryStory />
    <AlbumPicker />
    <MovieDialog />
    <LibraryShareDialog />
    <KeyboardShortcutsDialog v-model:open="shortcutsHelp.open" />
    <CollageDialog />
    <PhotosSettings />
    <AccountSheet v-if="loggedIn && !isDesktop" />
    <OpenInApp v-if="!isDesktop" />
    <UpdateBanner v-if="loggedIn && native" />
    <OfflineNotice v-if="loggedIn && native" />
    <SharePhotosDialog />
    <ReportProblemDialog v-if="loggedIn" />
    <EditDateDialog />
    <EditLocationDialog />
  </FrappeUIProvider>
</template>

<script setup lang="ts">
import { computed, defineAsyncComponent, onBeforeUnmount, ref, watch } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { needsDecoding } from '../vault/crypto'
import { loginUrl } from '../router'
import { useActiveElement, useEventListener, useMediaQuery, useWindowSize } from '@vueuse/core'
import {
  Button,
  DesktopShell,
  FrappeUIProvider,
  KeyboardShortcutsDialog,
  MobileShell,
  toast,
  useKeyboardShortcut,
  shellScrollContainer,
} from 'frappe-ui'
import LucideLibrary from '~icons/lucide/library'
import LucideImages from '~icons/lucide/images'
import LucideCompass from '~icons/lucide/compass'
import LucideUsers from '~icons/lucide/users'
import LucideUpload from '~icons/lucide/upload'

import { enrolled, settling, unlocked, visible as vaultVisible } from '../vault/session'
import { warmLocalGroups, faceHints, peopleChanged } from '../resources/photos'
const VaultDialog = defineAsyncComponent(() => import('../vault/VaultDialog.vue'))
const ApproveDevice = defineAsyncComponent(() => import('../vault/ApproveDevice.vue'))
const native = Boolean(import.meta.env.VITE_NATIVE)
const UpdateBanner = defineAsyncComponent(() => import('../components/UpdateBanner.vue'))
const OfflineNotice = defineAsyncComponent(() => import('../components/OfflineNotice.vue'))
const KEEP_ALIVE = ['Timeline', 'Explore']

import { subscribe } from '../realtime'
import photosLogo from '../assets/photos.svg'
import { useSessionStore } from '@/boot/session'
import { setupTheme } from '@/utils/setupTheme'
import AlbumPicker from '../components/AlbumPicker.vue'
import CollageDialog from '../components/CollageDialog.vue'
import LibraryShareDialog from '../components/LibraryShareDialog.vue'
import MovieDialog from '../components/MovieDialog.vue'
import MovieProgress from '../components/MovieProgress.vue'
import PhotosSettings from '../components/settings/PhotosSettings.vue'
import AccountSheet from '../components/AccountSheet.vue'
import ReportProblemDialog from '../components/ReportProblemDialog.vue'
import { useBottomBar } from '../data/bottomBar'
import OpenInApp from '../components/OpenInApp.vue'
import SharePhotosDialog from '../components/SharePhotosDialog.vue'
import EditDateDialog from '../components/EditDateDialog.vue'
import EditLocationDialog from '../components/EditLocationDialog.vue'
import Lightbox from '../components/Lightbox.vue'
import UploadPanel from '../components/UploadPanel.vue'
import MemoryStory from '../components/MemoryStory.vue'
import PullToRefresh from '../components/PullToRefresh.vue'
import PhotosSidebar from '../components/PhotosSidebar.vue'
import { closeOverlay, overlayOpen, useBackClose } from '../composables/useBackClose'
import { changeZoom, hasNewShares } from '../data/prefs'
import { clearSelection, selection } from '../data/selection'
import { isComputer, menuOpen } from '../utils'
import {
  exportFailed,
  exportProgress,
  exportReady,
  googleImport,
  resumeExports,
  loadImport,
} from '../data/imports'
import { activeFeed } from '../data/feed'
import { lightbox } from '../data/viewer'
import { openSettings, loadSettings, shortcutsHelp } from '../data/dialogs'
import { albums, loadAlbumsFirst, sharedAlbums } from '../data/albums'
import { notifyUploaded, uploadPhotos, uploadToAlbum } from '../data/uploads'
import { updateMovie } from '../data/movies'

setupTheme()
watch(unlocked, (ready, _, cleanup) => {
  if (!ready) return
  const controller = new AbortController()
  const warm = setTimeout(warmLocalGroups, 1500)
  cleanup(() => {
    controller.abort()
    clearTimeout(warm)
  })
  void import('../vault/people').then(({ scheduleMatching }) => scheduleMatching(controller.signal))
}, { flush: 'sync', immediate: true })

watch(unlocked, () => {
  clearSelection()
  lightbox.open = false
  lightbox.placeholder = null
  activeFeed.value = null
}, {flush:'sync'})
useBackClose(() => selection.size > 0, clearSelection)
const overlay = ref(false)
const moving = ref(false)
const router = useRouter()
const checkOverlay = () => (overlay.value = !isDesktop.value && overlayOpen())
const overlays = new MutationObserver(checkOverlay)
overlays.observe(document.body, { childList: true })
const stopMoving = [
  router.beforeEach(() => void (moving.value = true)),
  router.afterEach(() => (moving.value = false)),
  router.onError(() => (moving.value = false)),
]
onBeforeUnmount(() => {
  overlays.disconnect()
  stopMoving.forEach((stop) => stop())
})
const layered = computed<boolean>((before) => overlay.value || Boolean(before && moving.value))
useBackClose(() => layered.value, closeOverlay)
const route = useRoute()
const loggedIn = computed(() => useSessionStore().isLoggedIn)
const publicLink = computed(() => route.name === 'photos-album' && /^#key=[A-Za-z0-9_-]{43}$/.test(route.hash))
if (loggedIn.value) {
  // A recipient can open a keyed album independently of their personal vault.
  watch(publicLink, (shared) => {
    if (!shared && !unlocked.value) settling.value = vaultVisible.value = true
  }, { immediate: true })
  subscribe('photos-import-update', async (data: { name: string }) => {
    const job = await loadImport(data.name)
    if (job?.status === 'Done') toast.success(__('Google Photos import finished'))
  })
  subscribe('photos-export-ready', (data: { id: string; url: string; title: string; skipped?: number }) =>
    exportReady(data.id, data.url, data.title, data.skipped),
  )
  subscribe('photos-export-failed', (data: { id: string }) => exportFailed(data.id))
  subscribe('photos-export-progress', (data: { id: string; done: number; total: number }) =>
    exportProgress(data.id, data.done, data.total),
  )
  resumeExports()
  subscribe('photos-setup-status', (data: { status: string }) => {
    loadSettings()
    if (data.status === 'Ready') toast.success(__('People, places and things are ready'))
    if (data.status === 'Failed') toast.error(__('Photos setup failed. Open Settings to see why.'))
  })
  subscribe(
    'photos-google-import',
    (data: {
      finished: boolean
      done?: number
      total?: number
      imported?: number
      skipped?: number
      failed?: number
    }) => {
      if (!data.finished) {
        Object.assign(googleImport, { running: true, done: data.done ?? 0, total: data.total ?? 0 })
        return
      }
      googleImport.running = false
      const imported = data.imported ?? 0
      notifyUploaded(imported > 0)
      toast.success(
        imported === 1
          ? __('Imported 1 item from Google Photos')
          : __('Imported {0} items from Google Photos', [imported]),
      )
      if (data.failed) toast.error(__('{0} items could not be imported', [data.failed]))
    },
  )
  subscribe('photos-trim-ready', () => {
    notifyUploaded()
    toast.success(__('The trimmed video is ready in Photos'))
  })
  subscribe('photos-trim-failed', () => toast.error(__('Could not trim this video')))
  subscribe(
    'photos-movie-progress',
    (data: { id: string; title: string; done: number; total: number; left: number | null }) =>
      updateMovie(data.id, data),
  )
  subscribe('photos-movie-ready', (data: { id: string; name: string; title: string }) => {
    notifyUploaded()
    updateMovie(data.id, { ...data, state: 'ready' })
  })
  subscribe('photos-movie-failed', (data: { id: string; title: string }) =>
    updateMovie(data.id, { ...data, state: 'failed' }),
  )
  void loadAlbumsFirst().catch(() => {})
  loadSettings()
  if (!publicLink.value) {
    googleConnected()
  }
}

function googleConnected() {
  if (new URLSearchParams(window.location.search).get('google') !== 'connected') return
  window.history.replaceState(history.state, '', window.location.pathname + window.location.hash)
  toast.success(__('Google account connected'))
  openSettings('import')
}

const signIn = () => window.location.assign(loginUrl(route.fullPath))
const wide = useMediaQuery('(min-width: 768px)')
const isDesktop = ref(wide.value)
if (!import.meta.env.VITE_NATIVE)
  watch(() => unlocked.value && isDesktop.value && isComputer(), (ready, _, cleanup) => {
    if (!ready) return
    const controller = new AbortController()
    cleanup(() => controller.abort())
    void import('../vault/screenFill').then(({ fillScreens }) => fillScreens(controller.signal)).catch(() => {})
    void import('../vault/faces').then(({ scheduleFaces }) => scheduleFaces(controller.signal, peopleChanged, faceHints)).catch(() => {})
  }, { immediate: true })
watch([wide, () => route.name], () => {
  if (route.name !== 'photos-settings') isDesktop.value = wide.value
})
const mobileNavBar = ref<HTMLElement>()
const uploadPanel = ref<InstanceType<typeof UploadPanel> | null>(null)
const focused = useActiveElement()
const { height: viewportHeight } = useWindowSize({ type: 'visual' })
const typingField = 'input:not([type=checkbox],[type=radio],[type=range]), textarea, [contenteditable]'
const keyboardOpen = computed(
  () => !!focused.value?.matches(typingField) && viewportHeight.value < window.screen.height * 0.75,
)
const hideMobileNav = computed(
  () => selection.size > 0 || route.name === 'photos-settings' || keyboardOpen.value,
)
useBottomBar(mobileNavBar, () => !hideMobileNav.value)
const dragging = ref(false)

const mobileNav = [
  { label: __('Photos'), icon: LucideImages, to: { name: 'photos-home' } },
  { label: __('Explore'), icon: LucideCompass, to: { name: 'photos-explore' } },
  { label: __('Sharing'), icon: LucideUsers, to: { name: 'photos-sharing' } },
  { label: __('Library'), icon: LucideLibrary, to: { name: 'photos-library' } },
]
const EXPLORE_PAGES = ['photos-people', 'photos-person', 'photos-search']
const activeTab = ref('')
watch(
  () => String(route.name),
  (name) => {
    if (mobileNav.some((item) => item.to.name === name)) activeTab.value = name
    else if (!activeTab.value)
      activeTab.value = EXPLORE_PAGES.includes(name) ? 'photos-explore' : 'photos-library'
  },
  { immediate: true },
)

const albumDrop = computed(() => route.name === 'photos-album')
const dropAlbum = () => {
  const name = String(route.params.album)
  const album = albums.value.find((row) => row.name === name) ?? sharedAlbums.value.find((row) => row.name === name)
  return album?.encrypted && (album.access?.upload || album.access?.owner || albums.value.includes(album)) ? album : undefined
}
const allowDrop = () =>
  loggedIn.value && isDesktop.value && (!albumDrop.value || enrolled.value === false || Boolean(dropAlbum()))
const carriesFiles = (event: DragEvent) => !!event.dataTransfer?.types.includes('Files')

useEventListener(window, 'dragover', (event: DragEvent) => {
  if (!carriesFiles(event)) return
  event.preventDefault()
  if (allowDrop()) dragging.value = true
})

useEventListener(window, 'drop', (event: DragEvent) => {
  if (!carriesFiles(event)) return
  event.preventDefault()
  if (allowDrop()) onDrop(event)
})

async function filesIn(folder: FileSystemDirectoryEntry): Promise<File[]> {
  const reader = folder.createReader()
  const entries: FileSystemEntry[] = []
  for (;;) {
    const part = await new Promise<FileSystemEntry[]>((resolve, reject) => reader.readEntries(resolve, reject))
    if (!part.length) break
    entries.push(...part)
  }
  const found: File[] = []
  for (const entry of entries) {
    if (entry.isDirectory) found.push(...(await filesIn(entry as FileSystemDirectoryEntry)))
    else {
      const file = await new Promise<File>((resolve, reject) => (entry as FileSystemFileEntry).file(resolve, reject))
      if (/^(image|video)\//.test(file.type) || needsDecoding(file.name)) found.push(file)
    }
  }
  return found
}

async function onDrop(event: DragEvent) {
  dragging.value = false
  const album = route.name === 'photos-album' ? String(route.params.album) : undefined
  const dropped = [...(event.dataTransfer?.items ?? [])].filter((item) => item.kind === 'file')
  const picked = dropped.map((item) => ({ file: item.getAsFile(), entry: item.webkitGetAsEntry?.() }))
  const folders = picked.flatMap(({ entry }) => (entry?.isDirectory ? [entry as FileSystemDirectoryEntry] : []))
  const files = picked.flatMap(({ file, entry }) => (file && !entry?.isDirectory ? [file] : []))
  try {
    for (const folder of folders) files.push(...(await filesIn(folder)))
  } catch {
    toast.error(__('Could not read this folder. Try again.'))
  }
  if (folders.length && !files.length) toast.warning(__('No photos or videos in this folder.'))
  if (!files.length) return
  if (album && enrolled.value !== false) return void uploadToAlbum(files, album)
  uploadPhotos(files, album)
}

watch(
  () => route.fullPath,
  () => {
    clearSelection()
    lightbox.open = false
  },
)

const browsing = () => !vaultVisible.value && loggedIn.value && !lightbox.open
useKeyboardShortcut([
  {
    combo: 'Shift+Slash',
    description: __('Keyboard shortcuts'),
    group: __('General'),
    enabled: () => loggedIn.value,
    allowInDialog: true,
    handler: () => (shortcutsHelp.open = !shortcutsHelp.open),
  },
  {
    combo: 'Slash',
    description: __('Search'),
    group: __('General'),
    enabled: browsing,
    handler: () => document.querySelector<HTMLInputElement>('[data-photos-search] input')?.focus(),
  },
  {
    combo: 'Equal',
    description: __('Bigger photos'),
    group: __('Grid'),
    enabled: browsing,
    handler: () => changeZoom(0.1),
  },
  {
    combo: 'Minus',
    description: __('Smaller photos'),
    group: __('Grid'),
    enabled: browsing,
    handler: () => changeZoom(-0.1),
  },
  {
    combo: 'Escape',
    description: __('Clear selection'),
    group: __('Grid'),
    enabled: () => browsing() && selection.size > 0 && !menuOpen(),
    handler: clearSelection,
  },
])

onBeforeUnmount(() => {
  clearSelection()
  lightbox.open = false
})
</script>
