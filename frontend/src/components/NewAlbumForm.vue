<template>
  <form class="flex gap-2" @submit.prevent="create">
    <TextInput v-model="title" class="flex-1" :placeholder="placeholder || __('Album title')" :autofocus="autofocus" />
    <Button variant="solid" type="submit" :disabled="!title.trim()" :loading="busy">
      {{ __('Create') }}
    </Button>
  </form>
</template>

<script setup lang="ts">
import { Button, TextInput } from 'frappe-ui'

defineProps<{ busy?: boolean; placeholder?: string; autofocus?: boolean }>()
const title = defineModel<string>({ default: '' })
const emit = defineEmits<{ create: [title: string] }>()

function create() {
  if (title.value.trim()) emit('create', title.value.trim())
}
</script>
