<template>
  <SettingsHeader
    :title="__('Export')"
    :description="enrolled === null ? '' : !enrolled ? __('A zip of your photos in original quality, in a folder per year.') : native ? '' : __('Zip files of about 1 GB each. Hidden photos are included while Hidden is open.')"
  />
  <SettingsBody>
    <div v-if="enrolled === null">
      <div v-if="checking" class="flex justify-center py-8"><LoadingIndicator class="size-5 text-ink-gray-5" /></div>
      <LoadFailed v-else :retrying="checking" @retry="check" />
    </div>
    <div v-else class="flex flex-col gap-4 pt-2">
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
      <div>
        <Button :variant="enrolled ? 'subtle' : 'solid'" @click="startExport(exportLibrary)">
          <template #prefix><LucideFileArchive class="size-4" /></template>
          {{ enrolled ? __('Download unencrypted photos') : __('Download all photos') }}
        </Button>
      </div>
    </div>
  </SettingsBody>
</template>

<script setup lang="ts">
import { ref, onBeforeUnmount } from 'vue'
import { Button, LoadingIndicator, SettingsBody, SettingsHeader, toast } from 'frappe-ui'
import LucideDownload from '~icons/lucide/download'
import LucideFileArchive from '~icons/lucide/file-archive'

import LoadFailed from '../LoadFailed.vue'
import { exportLibrary } from '../../resources/export'
import { startExport } from '../../data/imports'
import { checkEnrollment, enrolled, unlocked } from '../../vault/session'
import { downloadLibrary } from '../../data/actions'

const native = Boolean(import.meta.env.VITE_NATIVE)
const running = ref(false)
const done = ref(0)
const total = ref(0)
let job: AbortController | undefined

const checking = ref(false)
async function check() {
  checking.value = true
  await checkEnrollment()
  checking.value = false
}
if (enrolled.value === null) check()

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
