<template>
  <div class="flex items-center gap-2">
    <TextInput
      :model-value="link"
      readonly
      class="min-w-0 flex-1"
      :aria-label="__('Link')"
      @focus="($event.target as HTMLInputElement).select()"
    />
    <Button variant="solid" @click="copy">{{ copied ? __('Copied') : __('Copy') }}</Button>
  </div>
</template>

<script setup lang="ts">
import { watch } from 'vue'
import { Button, TextInput, toast } from 'frappe-ui'

const props = defineProps<{ link: string }>()
const copied = defineModel<boolean>('copied', { default: false })

watch(
  () => props.link,
  () => (copied.value = false),
)

async function copy() {
  try {
    await navigator.clipboard.writeText(props.link)
    copied.value = true
  } catch {
    toast.warning(__('Could not copy. Select the link and copy it.'))
  }
}
</script>
