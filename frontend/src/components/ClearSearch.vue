<template>
  <button
    type="button"
    class="rounded-4 p-1 text-ink-gray-5 hover:text-ink-gray-8"
    :aria-label="__('Clear search')"
    @mousedown.prevent
  >
    <LucideX class="size-4" />
  </button>
</template>

<script setup lang="ts">
import LucideX from '~icons/lucide/x'
</script>
