<template>
  <div
    v-if="show"
    class="mx-3 mt-3 flex items-center gap-2 rounded-8 border border-outline-gray-2 py-2 pl-3 pr-2 sm:mx-5"
    role="note"
  >
    <div class="min-w-0 flex-1 truncate text-base text-ink-gray-8">{{ __('Your photos are in.') }}</div>
    <Button v-if="native && !backingUp" @click="openSettings('backup')">
      <template #prefix><LucideCloudUpload class="size-4" /></template>
      {{ __('Back up this phone') }}
    </Button>
    <Button v-else @click="pickAlbumFor(fresh, true)">
      <template #prefix><LucidePlus class="size-4" /></template>
      {{ __('New album') }}
    </Button>
    <Button variant="ghost" :aria-label="__('Close')" @click="dismiss">
      <template #icon><LucideX class="size-4" /></template>
    </Button>
  </div>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, ref } from 'vue'
import { Button } from 'frappe-ui'
import LucideCloudUpload from '~icons/lucide/cloud-upload'
import LucidePlus from '~icons/lucide/plus'
import LucideX from '~icons/lucide/x'

import { getSessionUser } from '@/boot/session'
import { readJSON, readString, writeJSON, writeString } from '@/utils/localStorage'
import { albums, albumsLoaded, pickAlbumFor } from '../data/albums'
import { openSettings } from '../data/dialogs'
import type { Feed } from '../data/feed'
import { onUploaded } from '../data/uploads'

const props = defineProps<{ feed: Feed }>()
const KEY = `photos-next-steps-hint:${getSessionUser()}`
const UPLOADED_KEY = `photos-next-steps-uploaded:${getSessionUser()}`
const FILES_KEY = `photos-next-steps-files:${getSessionUser()}`
const NEW_LIBRARY = 50
const native = Boolean(import.meta.env.VITE_NATIVE)
const dismissed = ref(Boolean(readString(KEY, '')))
const uploaded = ref(Boolean(readString(UPLOADED_KEY, '')))
const files = ref<string[]>(storedFiles())
const fresh = computed(() => {
  const names = new Set(files.value)
  return props.feed.rows.filter((row) => names.has(row.name)).map((row) => row.name)
})
onBeforeUnmount(
  onUploaded((isFresh, names) => {
    if (!isFresh) return
    uploaded.value = true
    files.value = names.length < NEW_LIBRARY ? names : []
    writeString(UPLOADED_KEY, '1')
    writeJSON(FILES_KEY, files.value)
  }),
)

function storedFiles() {
  try {
    const names = readJSON(FILES_KEY)
    return Array.isArray(names) ? (names as string[]) : []
  } catch {
    return []
  }
}
const backingUp = ref(false)
let stopBackup: (() => void) | null = null
if (native)
  import('../native/backup').then(async ({ photosBackup }) => {
    const { plugin } = await photosBackup()
    backingUp.value = Boolean((await plugin.getStatus().catch(() => null))?.enabled)
    const handle = await plugin.addListener('status', (status) => (backingUp.value = status.enabled))
    stopBackup = () => handle.remove()
  })
onBeforeUnmount(() => stopBackup?.())
const show = computed(
  () =>
    uploaded.value &&
    !dismissed.value &&
    ((native && !backingUp.value) || (fresh.value.length > 0 && albumsLoaded.value && !albums.value.length)) &&
    props.feed.loaded &&
    !props.feed.hasNext &&
    props.feed.rows.length > 0 &&
    props.feed.rows.length < NEW_LIBRARY,
)

defineExpose({ show })

function dismiss() {
  dismissed.value = true
  writeString(KEY, '1')
}
</script>
