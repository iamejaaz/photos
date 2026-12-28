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
          <Button v-if="!libraryDownload.running" variant="solid" :disabled="!unlocked" @click="startLibraryDownload">
            <template #prefix><LucideDownload class="size-4" /></template>
            {{ native ? __('Save encrypted photos to phone') : __('Download encrypted photos') }}
          </Button>
          <Button v-else @click="stopLibraryDownload">{{ __('Stop') }}</Button>
        </div>
        <div v-if="libraryDownload.running" class="text-base text-ink-gray-7" role="status">
          {{ libraryDownload.total ? (native ? __('Saved {0} of {1}. Keep Photos open.', [libraryDownload.done, libraryDownload.total]) : __('Saved {0} of {1}. Keep this tab open.', [libraryDownload.done, libraryDownload.total])) : __('Getting the list of your photos') }}
        </div>
        <div v-else-if="!unlocked" class="text-base text-ink-gray-5">{{ __('Unlock Photos to download them.') }}</div>
      </div>
      <div v-if="!enrolled || plain">
        <Button :variant="enrolled ? 'subtle' : 'solid'" @click="startExport(exportLibrary)">
          <template #prefix><LucideFileArchive class="size-4" /></template>
          {{ enrolled ? __('Download unencrypted photos') : __('Download all photos') }}
        </Button>
      </div>
    </div>
  </SettingsBody>
</template>

<script setup lang="ts">
import { ref } from 'vue'
import { Button, LoadingIndicator, SettingsBody, SettingsHeader } from 'frappe-ui'
import LucideDownload from '~icons/lucide/download'
import LucideFileArchive from '~icons/lucide/file-archive'

import LoadFailed from '../LoadFailed.vue'
import { getStorage } from '../../resources/account'
import { exportLibrary } from '../../resources/export'
import { startExport } from '../../data/imports'
import { checkEnrollment, enrolled, unlocked } from '../../vault/session'
import { libraryDownload, startLibraryDownload, stopLibraryDownload } from '../../data/actions'

const native = Boolean(import.meta.env.VITE_NATIVE)

const plain = ref(false)
getStorage()
  .then(({ photos, videos }) => (plain.value = photos + videos > 0))
  .catch(() => {})
const checking = ref(false)
async function check() {
  checking.value = true
  await checkEnrollment()
  checking.value = false
}
if (enrolled.value === null) check()
</script>
