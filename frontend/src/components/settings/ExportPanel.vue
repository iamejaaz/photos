<template>
  <SettingsHeader
    :title="__('Export')"
    :description="enrolled ? native ? __('Encrypted photos are opened on this phone and saved to its gallery. Photos that are not encrypted come as a separate export.') : __('Encrypted photos are opened on this device and saved as zip files of about 1 GB each. Hidden photos are included while Hidden is open. Photos that are not encrypted come as a separate export.') : __('Get one zip file with all your photos and videos.')"
  />
  <SettingsBody>
    <div class="flex flex-col gap-4 pt-2">
      <div v-if="enrolled" class="flex flex-col gap-2">
        <div>
          <Button v-if="!running" variant="solid" :disabled="!unlocked" @click="start">
            <template #prefix><LucideDownload class="size-4" /></template>
            {{ native ? __('Save encrypted photos to phone') : __('Download encrypted photos') }}
          </Button>
          <Button v-else @click="stop">{{ __('Stop') }}</Button>
        </div>
        <div v-if="running" class="text-base text-ink-gray-7" role="status">
          {{ total ? (native ? __('Saved {0} of {1}. Keep Photos open.', [done, total]) : __('Saved {0} of {1}. Keep this tab open.', [done, total])) : __('Getting the list of your photos') }}
        </div>
        <div v-else-if="!unlocked" class="text-base text-ink-gray-5">{{ __('Unlock Photos to download them.') }}</div>
      </div>
      <div v-if="enrolled" class="pt-2 text-base font-medium text-ink-gray-8">{{ __('Photos that are not encrypted') }}</div>
      <ul class="flex list-disc flex-col gap-2 pl-5 text-base text-ink-gray-7">
        <li>{{ __('Original quality, sorted into a folder per year.') }}</li>
        <li>{{ __('Dates and places are written into each photo, so other apps show them right.') }}</li>
        <li>{{ __('An albums.json file lists which photos are in which album.') }}</li>
      </ul>
      <div class="text-base text-ink-gray-5">
        {{ exportHint() }}
      </div>
      <div>
        <Button :variant="enrolled ? 'subtle' : 'solid'" @click="startExport(exportLibrary)">
          <template #prefix><LucideFileArchive class="size-4" /></template>
          {{ enrolled ? __('Export unencrypted photos') : __('Export library') }}
        </Button>
      </div>
    </div>
  </SettingsBody>
</template>

<script setup lang="ts">
import { ref, onBeforeUnmount } from 'vue'
import { Button, SettingsBody, SettingsHeader, toast } from 'frappe-ui'
import LucideDownload from '~icons/lucide/download'
import LucideFileArchive from '~icons/lucide/file-archive'

import { exportLibrary } from '../../resources/export'
import { exportHint, startExport } from '../../data/imports'
import { enrolled, unlocked } from '../../vault/session'
import { downloadLibrary } from '../../data/actions'

const native = Boolean(import.meta.env.VITE_NATIVE)
const running = ref(false)
const done = ref(0)
const total = ref(0)
let job: AbortController | undefined

async function start() {
  job = new AbortController()
  running.value = true
  done.value = total.value = 0
  try {
    await downloadLibrary((saved, all) => ((done.value = saved), (total.value = all)), job.signal)
  } catch (error) {
    if ((error as Error)?.name !== 'AbortError') toast.error(__('Could not finish the download. Try again.'))
  } finally {
    running.value = false
  }
}
const stop = () => job?.abort()
onBeforeUnmount(stop)
</script>
