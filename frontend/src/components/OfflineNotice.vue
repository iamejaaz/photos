<template>
  <Transition
    enter-from-class="translate-y-4 opacity-0"
    leave-to-class="translate-y-4 opacity-0"
    enter-active-class="transition duration-200"
    leave-active-class="transition duration-200"
  >
    <div
      v-if="(offline || slowSite) && !(offline === 'network' && upload.offline && upload.open && upload.items.length)"
      class="pointer-events-none fixed inset-x-0 z-30 flex justify-center px-3"
      :style="{ bottom: 'calc(var(--photos-bottom-bar, 0px) + 1rem)' }"
      role="status"
    >
      <div
        class="flex items-center gap-2 rounded-full bg-surface-gray-7 px-3.5 py-2 text-sm text-ink-white shadow-lg"
      >
        <LucideCloudOff class="size-4 shrink-0" />
        {{ offline === 'network' ? __("You're offline") : __('Cannot reach your Photos site') }}
      </div>
    </div>
  </Transition>
</template>

<script setup lang="ts">
import { onBeforeUnmount, watch } from 'vue'
import LucideCloudOff from '~icons/lucide/cloud-off'

import { lateRead, offline, slowSite } from '../native/offline'
import { loadAlbums } from '../data/albums'
import { localVersion } from '../resources/photos'
import { notifyUploaded, upload } from '../data/uploads'
import { memoriesVersion } from '../data/viewer'
import { retryAllImages } from '../retryImages'

const RETRY_MS = 15_000
let timer: ReturnType<typeof setInterval> | undefined

const check = () => fetch('/api/method/photos.api.native.boot', { signal: AbortSignal.timeout?.(10_000) }).catch(() => null)

watch(
  () => Boolean(offline.value || slowSite.value),
  (now) => {
    clearInterval(timer)
    if (now) timer = setInterval(check, RETRY_MS)
  },
  { immediate: true },
)
watch(
  offline,
  (now, before) => {
    if (!now && before) {
      retryAllImages()
      notifyUploaded()
      memoriesVersion.value++
    }
  },
  { immediate: true },
)
watch(lateRead, (read) => {
  const name = read?.method.split('.').pop() ?? ''
  if (name === 'memories') memoriesVersion.value++
  else if (/^(explore|places|people|merge_suggestions)$/.test(name)) localVersion.value++
  else if (/^(albums|shared_albums|shared_libraries)$/.test(name)) loadAlbums().catch(() => {})
})

window.addEventListener('online', check)
onBeforeUnmount(() => {
  clearInterval(timer)
  window.removeEventListener('online', check)
})
</script>
