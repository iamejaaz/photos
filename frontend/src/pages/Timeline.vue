<template>
  <PhotosHeader account :title="__('Photos')" searchable>
    <template v-if="native" #title>
      <BackupChip class="sm:hidden" />
      <h1 class="truncate text-lg font-semibold text-ink-gray-9 max-sm:hidden">{{ __('Photos') }}</h1>
    </template>
  </PhotosHeader>
  <div class="flex">
    <div class="min-w-0 flex-1">
      <NextStepsHint ref="nextSteps" :feed="handle.feed" />
      <InstallHint v-if="!nextSteps?.show" :feed="handle.feed" />
      <Memories />
      <PhotoGrid
        :handle="handle"
        month-headers
        :empty-icon="upload.active ? LucideUpload : LucideImages"
        :empty-title="upload.active ? addingTitle : __('Welcome to Photos')"
        :empty-text="
          upload.active
            ? __('They show up here as each one finishes.')
            : __(
                'Bring your photos and videos here. They stay private to you until you share them, and people, places and things are found for you.',
              )
        "
      >
        <template v-if="!upload.active" #empty-action>
          <div class="mt-2 flex flex-col items-center gap-3">
            <div class="flex flex-wrap justify-center gap-2">
              <Button v-if="native" variant="solid" size="md" @click="backUpPhone">
                <template #prefix><LucideCloudUpload class="size-4" /></template>
                {{ __('Back up this phone') }}
              </Button>
              <Button :variant="native ? 'subtle' : 'solid'" size="md" @click="pickAndUpload()">
                <template #prefix><LucideUpload class="size-4" /></template>
                {{ __('Upload photos') }}
              </Button>
              <Button variant="subtle" size="md" @click="openSettings('import')">
                <template #prefix><LucideHardDriveDownload class="size-4" /></template>
                {{ __('Import from Google Photos') }}
              </Button>
            </div>
            <div v-if="!native" class="text-sm text-ink-gray-5 max-sm:hidden">
              {{ __('You can also drop photos anywhere on this page.') }}
            </div>
          </div>
        </template>
      </PhotoGrid>
    </div>
    <DateScrubber />
  </div>
</template>

<script setup lang="ts">
import { computed, onActivated, onBeforeUnmount, useTemplateRef, watch } from 'vue'
import { useDebounceFn, useIntervalFn } from '@vueuse/core'
import { Button, usePageMeta } from 'frappe-ui'
import LucideCloudUpload from '~icons/lucide/cloud-upload'
import LucideHardDriveDownload from '~icons/lucide/hard-drive-download'
import LucideUpload from '~icons/lucide/upload'
import LucideImages from '~icons/lucide/images'

import { appPageMeta } from '@/platform/page-meta'
import { defineAsyncComponent } from 'vue'
import DateScrubber from '../components/DateScrubber.vue'
import InstallHint from '../components/InstallHint.vue'
import Memories from '../components/Memories.vue'
import NextStepsHint from '../components/NextStepsHint.vue'
import PhotoGrid from '../components/PhotoGrid.vue'
import PhotosHeader from '../components/PhotosHeader.vue'
import { createFeed } from '../data/feed'
import { onUploaded, pickAndUpload, upload } from '../data/uploads'
import { openSettings } from '../data/dialogs'
import { subscribe } from '../realtime'
import { isUnread } from '../utils'

const native = Boolean(import.meta.env.VITE_NATIVE)
const BackupChip = native ? defineAsyncComponent(() => import('../components/BackupChip.vue')) : null
const handle = createFeed('timeline')
const nextSteps = useTemplateRef('nextSteps')
const addingTitle = computed(() =>
  upload.items.length === 1 ? __('Adding 1 item') : __('Adding {0} items', [upload.items.length]),
)
onBeforeUnmount(onUploaded(() => handle.refresh()))
const refreshSoon = useDebounceFn(() => handle.refresh(), 1000, { maxWait: 5000 })
onBeforeUnmount(subscribe('photos-metadata-ready', refreshSoon))
const RECHECK_MS = 3000
const MAX_RECHECKS = 20
const unread = computed(() => handle.feed.rows.filter(isUnread).length)
let rechecks = 0
const recheck = useIntervalFn(
  () => (++rechecks > MAX_RECHECKS ? recheck.pause() : handle.refresh()),
  RECHECK_MS,
  { immediate: false },
)
watch(unread, (count, before) => {
  if (!count) return recheck.pause()
  if (count > before) rechecks = 0
  recheck.resume()
})

async function backUpPhone() {
  const { startBackup } = await import('../native/backup')
  await startBackup()
  openSettings('backup')
}

usePageMeta(() => appPageMeta(undefined, 'Photos'))
onActivated(() => {
  const title = appPageMeta(undefined, 'Photos').title
  if (title) document.title = title
})
</script>
