<template>
  <div
    v-if="show"
    class="mx-3 mt-3 flex items-start gap-3 rounded-2xl border border-outline-gray-2 p-3 sm:mx-5"
    role="note"
  >
    <div class="min-w-0 flex-1">
      <div class="text-base font-medium text-ink-gray-9">{{ __('Your photos are in') }}</div>
      <div class="mt-0.5 text-sm text-ink-gray-6">
        {{ __('Next, group them into an album or bring in the rest of your photos.') }}
      </div>
      <div class="mt-3 flex flex-wrap gap-2">
        <Button :route="{ name: 'photos-albums', query: { new: 1 } }">
          <template #prefix><LucidePlus class="size-4" /></template>
          {{ __('New album') }}
        </Button>
        <Button v-if="native" @click="openSettings('backup')">
          <template #prefix><LucideCloudUpload class="size-4" /></template>
          {{ __('Back up this phone') }}
        </Button>
        <Button @click="openSettings('import')">
          <template #prefix><LucideHardDriveDownload class="size-4" /></template>
          {{ __('Import from Google Photos') }}
        </Button>
      </div>
    </div>
    <Button variant="ghost" :aria-label="__('Close')" @click="dismiss">
      <template #icon><LucideX class="size-4" /></template>
    </Button>
  </div>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, ref } from 'vue'
import { Button } from 'frappe-ui'
import LucideCloudUpload from '~icons/lucide/cloud-upload'
import LucideHardDriveDownload from '~icons/lucide/hard-drive-download'
import LucidePlus from '~icons/lucide/plus'
import LucideX from '~icons/lucide/x'

import { getSessionUser } from '@/boot/session'
import { readString, writeString } from '@/utils/localStorage'
import { openSettings } from '../data/dialogs'
import type { Feed } from '../data/feed'
import { onUploaded } from '../data/uploads'

const props = defineProps<{ feed: Feed }>()
const KEY = `photos-next-steps-hint:${getSessionUser()}`
const NEW_LIBRARY = 50
const native = Boolean(import.meta.env.VITE_NATIVE)
const dismissed = ref(Boolean(readString(KEY, '')))
const uploaded = ref(false)
onBeforeUnmount(onUploaded(() => (uploaded.value = true)))
const show = computed(
  () =>
    uploaded.value &&
    !dismissed.value &&
    props.feed.loaded &&
    !props.feed.hasNext &&
    props.feed.rows.length > 0 &&
    props.feed.rows.length < NEW_LIBRARY,
)

function dismiss() {
  dismissed.value = true
  writeString(KEY, '1')
}
</script>
