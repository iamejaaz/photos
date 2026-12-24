<template>
  <button v-if="(!unlocked && !settling) || backupFailed" class="m-3 flex items-center justify-center gap-2 rounded-8 bg-surface-gray-2 p-3 text-base" @click="unlockBackup()">
    <LucideLock class="size-4 text-ink-gray-6" />
    {{ backupFailed ? __('Reconnect encrypted backup') : enrolled === false ? __('Set up encryption to add photos') : __('Unlock photos') }}
  </button>
</template>

<script setup lang="ts">
import LucideLock from '~icons/lucide/lock'

import { backupFailed, enrolled, settling, unlockBackup, unlocked } from './session'
</script>
