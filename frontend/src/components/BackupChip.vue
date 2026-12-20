<template>
  <button
    v-if="status && !label"
    class="flex items-center gap-2"
    :aria-label="__('Backup complete')"
    @click="openSettings('backup')"
  >
    <span class="text-lg font-semibold text-ink-gray-9">{{ __('Photos') }}</span>
    <span class="flex items-center gap-1 text-sm text-ink-gray-5">
      <LucideCloudCheck class="size-4" />
      {{ __('Backed up') }}
    </span>
  </button>
  <button
    v-else-if="status"
    class="flex items-center gap-2 rounded-full bg-surface-gray-2 px-3.5 py-2 text-base font-medium text-ink-gray-8"
    @click="openSettings('backup')"
  >
    <component :is="icon" class="size-4" />
    {{ label }}
  </button>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, ref } from 'vue'
import LucideCloudAlert from '~icons/lucide/cloud-alert'
import LucideCloudCheck from '~icons/lucide/cloud-check'
import LucideCloudOff from '~icons/lucide/cloud-off'
import LucideCloudUpload from '~icons/lucide/cloud-upload'
import LucideWifiOff from '~icons/lucide/wifi-off'

import { type BackupStatus, canBackUp, photosBackup, waitingFor } from '../native/backup'
import { openSettings } from '../data/dialogs'

const status = ref<BackupStatus | null>(null)
let stop: (() => void) | null = null

photosBackup().then(async ({ plugin }) => {
  status.value = await plugin.getStatus().catch(() => null)
  const handle = await plugin.addListener('status', (value) => (status.value = value))
  stop = () => handle.remove()
})
onBeforeUnmount(() => stop?.())

const label = computed(() => {
  const value = status.value!
  if (!value.enabled) return __('Backup is off')
  if (!canBackUp(value)) return __('Allow photo access')
  if (value.running && value.total) return __('Backing up {0} of {1}', [value.done, value.total])
  if (value.running) return __('Backing up')
  if (waitingFor(value) === 'wifi') return __('Waiting for Wi-Fi')
  if (waitingFor(value) === 'internet') return __('No internet')
  if (value.lastError) return __('Backup paused')
  if (value.done < value.total) return __('{0} items waiting', [value.total - value.done])
  if (value.permission === 'partial') return __('Some photos backed up')
  return ''
})
const icon = computed(() => {
  const value = status.value!
  if (value.running) return LucideCloudUpload
  if (waitingFor(value)) return LucideWifiOff
  if (value.enabled && (value.done < value.total || value.lastError || value.permission === 'partial')) return LucideCloudAlert
  return LucideCloudOff
})
</script>
