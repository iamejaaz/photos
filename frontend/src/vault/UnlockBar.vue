<template>
  <button v-if="!unlocked || backupFailed" class="m-3 rounded-8 bg-surface-gray-2 p-3 text-base" @click="unlockBackup()">
    {{ backupFailed ? __('Reconnect encrypted backup') : enrolled === false ? __('Set up encryption to add photos') : hint ? __('Unlock photos to see album names and covers') : __('Unlock photos') }}
  </button>
</template>

<script setup lang="ts">
import { backupFailed, enrolled, unlockBackup, unlocked } from './session'

defineProps<{ hint?: boolean }>()
</script>
