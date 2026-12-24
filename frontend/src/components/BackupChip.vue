<template>
  <button
    v-if="!label"
    class="flex items-center gap-2"
    :aria-label="__('Backed up')"
    @click="openSettings('backup')"
  >
    <span class="text-lg font-semibold text-ink-gray-9">{{ __('Photos') }}</span>
    <span class="flex items-center gap-1 text-sm text-ink-gray-5">
      <LucideCloudCheck class="size-4" />
      {{ __('Backed up') }}
    </span>
  </button>
  <button
    v-else
    class="flex min-w-0 items-center gap-2 whitespace-nowrap rounded-full bg-surface-gray-2 px-3.5 py-2 text-base font-medium text-ink-gray-8"
    @click="openSettings('backup')"
  >
    <component :is="icon" class="size-4 shrink-0" />
    <span class="truncate">{{ label }}</span>
  </button>
</template>

<script lang="ts">
const opening = ref(true)
setTimeout(() => (opening.value = false), 8000)
</script>

<script setup lang="ts">
import { computed, ref } from 'vue'
import LucideCloudAlert from '~icons/lucide/cloud-alert'
import LucideCloudCheck from '~icons/lucide/cloud-check'
import LucideCloudOff from '~icons/lucide/cloud-off'
import LucideCloudUpload from '~icons/lucide/cloud-upload'
import LucideWifiOff from '~icons/lucide/wifi-off'

import { type BackupStatus, backupLabel, waitingFor } from '../native/backup'
import { openSettings } from '../data/dialogs'

const props = defineProps<{ status: BackupStatus }>()
const label = computed(() => backupLabel(props.status, opening.value))
const icon = computed(() => {
  const value = props.status
  if (label.value === __('Starting…')) return LucideCloudUpload
  if (value.running && value.done < value.total) return LucideCloudUpload
  if (waitingFor(value)) return LucideWifiOff
  if (value.enabled && (value.done < value.total || value.lastError || value.permission === 'partial')) return LucideCloudAlert
  return LucideCloudOff
})
</script>
