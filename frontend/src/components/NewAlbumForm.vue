<template>
  <form class="flex flex-col gap-2" @submit.prevent="create">
    <div class="flex gap-2">
      <TextInput v-model="title" class="flex-1" :placeholder="placeholder || __('Album title')" :autofocus="autofocus" />
      <Button :variant="existing ? 'subtle' : 'solid'" type="submit" :disabled="!title.trim()" :loading="busy">
        {{ existing ? __('Create anyway') : __('Create') }}
      </Button>
    </div>
    <div v-if="existing" class="flex items-center justify-between gap-2 text-base text-ink-gray-6">
      <span class="min-w-0">{{ __('You already have an album called {0}.', [existing.title]) }}</span>
      <Button variant="solid" class="shrink-0" :disabled="busy" @click="emit('existing', existing)">
        {{ existingLabel || __('Open it') }}
      </Button>
    </div>
  </form>
</template>

<script setup lang="ts">
import { computed } from 'vue'
import { Button, TextInput } from 'frappe-ui'

import { type Album } from '../resources/albums'
import { albums } from '../data/albums'

defineProps<{ busy?: boolean; placeholder?: string; autofocus?: boolean; existingLabel?: string }>()
const title = defineModel<string>({ default: '' })
const emit = defineEmits<{ create: [title: string]; existing: [album: Album] }>()

const same = (text: string) => text.trim().toLowerCase()
const existing = computed(() =>
  title.value.trim() ? albums.value.find((album) => same(album.title) === same(title.value)) : undefined,
)

function create() {
  if (title.value.trim()) emit('create', title.value.trim())
}
</script>
