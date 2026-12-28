<template>
  <div
    v-if="upload.open && upload.items.length"
    ref="panel"
    class="fixed right-4 z-30 w-[calc(100%-2rem)] overflow-hidden rounded-7 border bg-surface-base shadow-xl sm:right-14 sm:w-80"
    :style="{ bottom: 'calc(var(--photos-bottom-bar, 0px) + 1rem)' }"
    role="status"
    aria-live="polite"
  >
    <div class="flex items-center gap-2 py-2.5 pl-4 pr-2">
      <LucideWifiOff v-if="upload.offline" class="size-4 shrink-0 text-ink-gray-6" />
      <LoadingIndicator v-else-if="upload.active" class="size-4 shrink-0 text-ink-gray-6" />
      <LucideCircleCheck v-else-if="!failed" class="size-4 shrink-0 text-ink-green-3" />
      <LucideCircleAlert v-else class="size-4 shrink-0 text-ink-red-3" />
      <span class="min-w-0 flex-1 text-base font-medium text-ink-gray-9">{{ title }}</span>
      <Button
        v-if="!upload.active && (retryable || count('cancelled'))"
        variant="ghost"
        :label="retryable ? __('Retry') : __('Resume')"
        @click="retryUploads"
      />
      <Button v-if="upload.active" variant="ghost" :label="__('Cancel')" @click="cancelUpload" />
      <Button variant="ghost" :aria-label="expanded ? __('Hide details') : __('Show details')" @click="expanded = !expanded">
        <template #icon>
          <LucideChevronDown class="size-4 transition-transform" :class="{ 'rotate-180': !expanded }" />
        </template>
      </Button>
      <Button v-if="!upload.active" variant="ghost" :aria-label="__('Close')" @click="upload.open = false">
        <template #icon><LucideX class="size-4" /></template>
      </Button>
    </div>
    <div v-if="upload.active" class="px-4 pb-3">
      <div class="h-1 overflow-hidden rounded-full bg-surface-gray-2">
        <div class="h-full rounded-full bg-surface-gray-7 transition-all" :style="{ width: `${percent}%` }" />
      </div>
      <div class="mt-1.5 flex justify-between text-p-xs text-ink-gray-5">
        <span>{{ progressText }}</span>
        <span v-if="!upload.preparing && !upload.offline">{{ percent }}%</span>
      </div>
    </div>
    <ul v-if="expanded" class="max-h-60 overflow-y-auto border-t py-1">
      <li v-for="(item, index) in upload.items" :key="index" class="flex items-center gap-2.5 px-4 py-1.5">
        <span class="min-w-0 flex-1">
          <span class="block truncate text-p-sm text-ink-gray-8">{{ item.name }}</span>
          <span v-if="NOTES[item.status]" class="block truncate text-p-xs text-ink-gray-5">
            {{ item.error || NOTES[item.status] }}
          </span>
        </span>
        <LoadingIndicator v-if="item.status === 'uploading'" class="size-4 shrink-0 text-ink-gray-6" />
        <LucideCircleCheck v-else-if="item.status === 'done'" class="size-4 shrink-0 text-ink-green-3" />
        <LucideCircleAlert v-else-if="item.status === 'failed'" class="size-4 shrink-0 text-ink-red-3" />
        <LucideCircleMinus
          v-else-if="['skipped', 'cancelled', 'unsupported'].includes(item.status)"
          class="size-4 shrink-0 text-ink-gray-4"
        />
        <LucideClock v-else class="size-4 shrink-0 text-ink-gray-4" />
      </li>
    </ul>
  </div>
</template>

<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { useElementSize } from '@vueuse/core'
import { Button, LoadingIndicator } from 'frappe-ui'
import LucideChevronDown from '~icons/lucide/chevron-down'
import LucideCircleAlert from '~icons/lucide/circle-alert'
import LucideCircleCheck from '~icons/lucide/circle-check'
import LucideCircleMinus from '~icons/lucide/circle-minus'
import LucideClock from '~icons/lucide/clock'
import LucideWifiOff from '~icons/lucide/wifi-off'
import LucideX from '~icons/lucide/x'

import { type UploadStatus, cancelUpload, retryUploads, upload } from '../data/uploads'

const expanded = ref(false)
const panel = ref<HTMLElement>()
const { height } = useElementSize(panel, undefined, { box: 'border-box' })
watch([panel, height], () =>
  document.documentElement.style.setProperty('--photos-upload-panel', `${panel.value ? height.value + 8 : 0}px`),
)
const NOTES: Partial<Record<UploadStatus, string>> = {
  failed: __('Could not upload'),
  skipped: __('Already in Photos'),
  cancelled: __('Cancelled'),
  unsupported: __('Not a photo or video'),
}
const count = (status: string) => upload.items.filter((item) => item.status === status).length
const failed = computed(() => count('failed'))
const retryable = computed(() => upload.items.some((item) => item.status === 'failed' && !item.final))
const CLOSE_MS = 5000
let closing: ReturnType<typeof setTimeout> | undefined
watch(
  () => upload.active,
  (active) => {
    clearTimeout(closing)
    if (active || failed.value || count('cancelled')) return
    closing = setTimeout(() => {
      if (!upload.active && !expanded.value) upload.open = false
    }, CLOSE_MS)
  },
)
const percent = computed(() => Math.min(100, Math.round((upload.bytes / Math.max(upload.totalBytes, 1)) * 100)))

const progressText = computed(() => {
  if (upload.offline) return __('Uploads continue when you are back online.')
  if (upload.preparing) return __('Getting ready…')
  return `${size(upload.bytes)} / ${size(upload.totalBytes)}`
})

const title = computed(() => {
  const cancelled = count('cancelled')
  const unsupported = count('unsupported')
  const skipped = count('skipped')
  const queued = upload.items.length - skipped - cancelled - unsupported
  if (upload.offline) return __("You're offline")
  if (upload.active)
    return upload.preparing
      ? upload.items.length - unsupported === 1
        ? __('Preparing 1 item')
        : __('Preparing {0} items', [upload.items.length - unsupported])
      : __('Uploading {0} of {1}', [Math.min(upload.done + 1, queued), queued])
  const done = count('done')
  const others = [
    failed.value && __('{0} failed', [failed.value]),
    cancelled && __('{0} cancelled', [cancelled]),
    skipped && __('{0} already in Photos', [skipped]),
    unsupported && __('{0} not supported', [unsupported]),
  ].filter(Boolean)
  if (cancelled && !done && others.length === 1) return __('Upload cancelled')
  if (skipped && !done && others.length === 1) return __('Already in Photos')
  if (others.length) return [__('{0} uploaded', [done]), ...others].join(', ')
  return done === 1 ? __('1 item uploaded') : __('{0} items uploaded', [done])
})

function size(bytes: number) {
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)} MB`
  return `${(bytes / 1024 / 1024 / 1024).toFixed(2)} GB`
}
</script>
