<template>
  <div class="flex flex-col items-center justify-center gap-3 px-6 py-24 text-center">
    <div class="flex size-14 items-center justify-center rounded-full bg-surface-gray-2">
      <LucideLock class="size-6 text-ink-gray-6" />
    </div>
    <div class="text-lg font-medium text-ink-gray-8">{{ __('Your photos are locked on this device') }}</div>
    <Button class="mt-2" variant="solid" size="md" @click="requestUnlock()">
      {{ __('Unlock photos') }}
    </Button>
  </div>
</template>

<script setup lang="ts">
import { Button } from 'frappe-ui'
import LucideLock from '~icons/lucide/lock'

import { requestUnlock } from '../vault/session'
</script>
