<template>
  <Dialog :open="true" :title="__('Free up space')" size="sm" @update:open="!$event && close()">
    <div class="flex flex-col gap-4">
      <template v-if="step === 'checking'">
        <div class="text-p-base text-ink-gray-7" role="status">
          {{ __('Checking that each photo is safely stored. Keep Photos open.') }}
        </div>
        <Progress :value="total ? Math.round((done / total) * 100) : 0" size="lg" hint />
      </template>
      <template v-else-if="step === 'ready'">
        <div class="text-p-base text-ink-gray-7">
          {{
            free.length === 1
              ? __('1 item is backed up and uses {0} on this phone.', [formatBytes(bytes)])
              : __('{0} items are backed up and use {1} on this phone.', [free.length, formatBytes(bytes)])
          }}
          {{ note }}
        </div>
        <Button variant="solid" theme="red" :loading="removing" @click="remove">
          {{ __('Remove from this phone') }}
        </Button>
      </template>
      <div v-else class="text-p-base text-ink-gray-7" role="status">{{ message }}</div>
      <ErrorMessage v-if="error" :message="error" />
    </div>
  </Dialog>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, shallowRef } from 'vue'
import { Button, Dialog, ErrorMessage, Progress } from 'frappe-ui'

import { formatBytes } from '../../format'
import { type PhoneCopy, photosBackup } from '../../native/backup'
import { findFreeable, removeCopies } from '../../native/freeSpace'
import { nativePlatform } from '../../native/platform'

const emit = defineEmits<{ close: [] }>()
const step = ref<'checking' | 'ready' | 'done'>('checking')
const done = ref(0)
const total = ref(0)
const free = shallowRef<PhoneCopy[]>([])
const bytes = computed(() => free.value.reduce((sum, { size }) => sum + size, 0))
const message = ref('')
const error = ref('')
const removing = ref(false)
const stop = new AbortController()

const note =
  nativePlatform() === 'ios'
    ? __(
        'They stay in Frappe Photos. If this iPhone uses iCloud Photos, they are removed from iCloud and your other Apple devices too. The space is free after you empty Recently Deleted.',
      )
    : __('They stay in Frappe Photos. You can download them again at any time.')

onMounted(async () => {
  try {
    const found = await findFreeable(stop.signal, (at, of) => {
      done.value = at
      total.value = of
    })
    free.value = found.free
    step.value = found.free.length ? 'ready' : 'done'
    message.value = __('There is nothing to remove. Photos that are not safely stored stay on this phone.')
  } catch (reason) {
    if (stop.signal.aborted) return
    step.value = 'done'
    error.value =
      (reason as { code?: string }).code === 'LOCATION'
        ? __('Allow photo locations when your phone asks. Without that, Photos cannot compare the full file.')
        : __('Could not check this phone. Try again.')
  }
})

async function remove() {
  removing.value = true
  error.value = ''
  let count = 0
  let freed = 0
  try {
    await removeCopies(free.value, (items) => {
      count += items.length
      freed += items.reduce((sum, { size }) => sum + size, 0)
    })
  } catch {
    error.value = __('Some items could not be removed. Check again and try once more.')
  }
  removing.value = false
  if (!count) return
  step.value = 'done'
  message.value =
    count === 1
      ? __('Removed 1 item ({0}) from this phone.', [formatBytes(freed)])
      : __('Removed {0} items ({1}) from this phone.', [count, formatBytes(freed)])
}

function close() {
  emit('close')
}

onBeforeUnmount(async () => {
  stop.abort()
  const { plugin } = await photosBackup()
  await plugin.stopFinding()
})
</script>
