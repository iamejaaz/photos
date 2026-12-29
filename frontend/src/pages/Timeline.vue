<template>
  <PhotosHeader
    account
    :title="__('Photos')"
    searchable
    :hide-upload="handle.feed.loaded && !handle.feed.rows.length"
    :hide-unlock="locked && !handle.feed.rows.length && !handle.feed.error"
  >
    <template v-if="native" #title>
      <BackupChip v-if="backup" :status="backup" class="sm:hidden" />
      <h1 class="truncate text-lg font-semibold text-ink-gray-9 max-sm:hidden">{{ __('Photos') }}</h1>
    </template>
    <template #actions>
      <Button v-if="unlocked" variant="ghost" :disabled="upload.active" :aria-label="__('Lock photos')" @click="lockPhotos">
        <template #icon><LucideLock class="size-4" /></template>
      </Button>
    </template>
  </PhotosHeader>
  <div v-if="enrolled && readable" class="mx-5 my-2 flex items-center gap-2 text-sm text-ink-gray-6">
    {{ readable === 1 ? __('1 older file is not encrypted.') : __('{0} older files are not encrypted.', [readable]) }}
    <Button size="sm" @click="openSettings('data')">{{ __('Download or delete') }}</Button>
  </div>
  <div class="flex">
    <div class="min-w-0 flex-1">
      <NextStepsHint ref="nextSteps" :feed="handle.feed" />
      <InstallHint v-if="!hinted" :feed="handle.feed" />
      <Memories />
      <PhotoGrid
        :handle="handle"
        month-headers
        :empty-icon="adding ? LucideUpload : locked ? LucideLock : LucideImages"
        :empty-title="adding ? addingTitle : native ? __('Welcome to Frappe Photos') : __('Welcome to Photos')"
        :empty-text="
          adding
            ? __('They show up here as each one finishes.')
            : __(
                'Your device encrypts photos and videos before uploading them.',
              )
        "
      >
        <template v-if="!adding && !locked" #empty-action>
          <div class="mt-2 flex flex-col items-center gap-3">
            <div
              :class="
                native
                  ? 'flex w-80 max-w-full flex-col gap-2'
                  : 'flex flex-wrap justify-center gap-2 max-sm:w-80 max-sm:max-w-full max-sm:flex-col'
              "
            >
              <template v-if="backup?.enabled">
                <Progress v-if="backup.running && backup.total" :value="backupPercent" size="lg" hint />
                <div class="text-base text-ink-gray-7">{{ backupLine }}</div>
                <Button size="md" @click="openSettings('backup')">{{ __('See backup') }}</Button>
              </template>
              <template v-else-if="native">
                <Button variant="solid" size="md" @click="backUpPhone">
                  <template #prefix><LucideCloudUpload class="size-4" /></template>
                  {{ __('Back up this phone') }}
                </Button>
                <div v-if="backup?.permission === 'prompt'" class="text-sm text-ink-gray-5">
                  {{ __('Allow all photos when your phone asks.') }}
                </div>
              </template>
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
      <div v-if="unlocked && handle.feed.loaded && handle.feed.hasNext" class="flex justify-center py-4">
        <Button :loading="handle.feed.loading" @click="handle.loadMore()">{{ __('Load more photos') }}</Button>
      </div>
    </div>
    <DateScrubber :key="Number(unlocked)" />
  </div>
</template>

<script setup lang="ts">
import { lockDevice, maySignOut } from '../vault/trust'
import { computed, onActivated, onDeactivated, onBeforeUnmount, ref, useTemplateRef, watch } from 'vue'
import { useDebounceFn, useEventListener, useIntervalFn, useThrottleFn } from '@vueuse/core'
import { Button, Progress, usePageMeta } from 'frappe-ui'
import LucideCloudUpload from '~icons/lucide/cloud-upload'
import LucideHardDriveDownload from '~icons/lucide/hard-drive-download'
import LucideLock from '~icons/lucide/lock'
import { enrolled, mayBeLocked, unlockBackup, unlocked, lock } from '../vault/session'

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
import { getStorage } from '../resources/account'
import { onUploaded, pickAndUpload, upload } from '../data/uploads'
import { openSettings } from '../data/dialogs'
import { subscribe } from '../realtime'
import { offline } from '../native/offline'
import { isUnread } from '../utils'
import { type BackupStatus, startBackup, useBackupStatus, backupLabel, leftToBackUp } from '../native/backup'

const locked = computed(() => mayBeLocked.value && !unlocked.value)

const native = Boolean(import.meta.env.VITE_NATIVE)
const BackupChip = native ? defineAsyncComponent(() => import('../components/BackupChip.vue')) : null
async function lockPhotos() {
  if (!(await maySignOut())) return
  lock()
  await lockDevice()
  window.location.reload()
}
const handle = createFeed('timeline')
const readable = ref(0)
watch(
  () => Boolean(enrolled.value && handle.feed.rows.some((row) => !row.encrypted)),
  async (some) => {
    readable.value = 0
    const usage = some && (await getStorage().catch(() => null))
    if (usage) readable.value = usage.photos + usage.videos
  },
)
const nextSteps = useTemplateRef('nextSteps')
const hinted = ref(false)
watch(
  () => nextSteps.value?.show,
  (show) => show && (hinted.value = true),
)
const addingTitle = computed(() =>
  upload.items.length === 1 ? __('Adding 1 item') : __('Adding {0} items', [upload.items.length]),
)
const adding = ref(upload.active)
watch(
  () => upload.active,
  (active) => active && (adding.value = true),
)
onBeforeUnmount(
  onUploaded(async () => {
    await handle.refresh()
    adding.value = upload.active
  }),
)
const refreshSoon = useDebounceFn(() => handle.refresh(), 1000, { maxWait: 5000 })
const headSoon = useThrottleFn(() => handle.refresh(true), 10_000, true)
onBeforeUnmount(subscribe('photos-metadata-ready', () => (backup.value?.running ? headSoon() : refreshSoon())))
const catchUp = useThrottleFn(() => document.visibilityState === 'visible' && !upload.active && handle.refresh(), 30_000, true)
const catchUpHead = useThrottleFn(() => document.visibilityState === 'visible' && !upload.active && handle.refresh(true), 30_000, true)
onBeforeUnmount(subscribe('photos-added', catchUpHead))
useEventListener(document, 'visibilitychange', catchUp)
useEventListener(window, 'online', catchUp)
watch(offline, (now) => now || catchUp())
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

const backup = native ? useBackupStatus() : ref<BackupStatus | null>(null)
const backupPercent = computed(() =>
  backup.value?.total ? Math.round((backup.value.done / backup.value.total) * 100) : 0,
)
const backupLine = computed(() =>
  backup.value &&
  (backup.value.running && leftToBackUp(backup.value)
    ? __('Backing up {0} of {1}', [backup.value.done, backup.value.total])
    : backupLabel(backup.value) || __('Backup is on. Backups appear here.')))
watch(
  () => backup.value?.done,
  (done, before) => before !== undefined && done! > before && headSoon(),
)

async function backUpPhone() {
  if (!(await unlockBackup())) return
  await startBackup()
  openSettings('backup')
}

const leaving = new AbortController()
onBeforeUnmount(() => leaving.abort())
const freeNetwork = () => {
  if (native) return backup.value?.network === 'wifi'
  const { connection } = navigator as { connection?: { saveData?: boolean; type?: string } }
  return !connection?.saveData && connection?.type !== 'cellular'
}
let straightening = false
const straighten = useDebounceFn(async () => {
  if (straightening || !unlocked.value || document.hidden || !freeNetwork()) return
  straightening = true
  const { rows } = handle.feed
  const { straightenVideos } = await import('../vault/media')
  const found = await straightenVideos(rows, leaving.signal).finally(() => (straightening = false))
  if (rows.length !== handle.feed.rows.length) void straighten()
  else if (found) void handle.refresh()
}, 4000)
watch(() => [handle.feed.rows.length, unlocked.value, backup.value?.network], straighten)

usePageMeta(() => appPageMeta(undefined, 'Photos'))
onDeactivated(handle.pause)
onBeforeUnmount(handle.cancel)
onActivated(() => {
  handle.resume()
  const title = appPageMeta(undefined, 'Photos').title
  if (title) document.title = title
})
</script>
