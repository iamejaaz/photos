<template>
  <div class="flex flex-col gap-2">
    <div class="flex items-center gap-2">
      <TextInput
        :model-value="link"
        readonly
        class="min-w-0 flex-1"
        :aria-label="__('Link')"
        @focus="($event.target as HTMLInputElement).select()"
      />
      <Button :variant="canShare ? 'subtle' : 'solid'" @click="copy">
        {{ copied ? __('Copied') : __('Copy') }}
      </Button>
    </div>
    <Button v-if="canShare" variant="solid" class="w-full" @click="share">
      <template #prefix><LucideShare2 class="size-4" /></template>
      {{ __('Share link') }}
    </Button>
  </div>
</template>

<script setup lang="ts">
import { watch } from 'vue'
import { Button, TextInput, toast } from 'frappe-ui'
import LucideShare2 from '~icons/lucide/share-2'

const props = defineProps<{ link: string }>()
const copied = defineModel<boolean>('copied', { default: false })
const native = Boolean(import.meta.env.VITE_NATIVE)
const canShare = native || typeof navigator.share === 'function'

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

async function share() {
  try {
    if (native) {
      const { photosShell } = await import('../native/shell')
      const { plugin } = await photosShell()
      await plugin.shareText({ text: props.link })
    } else await navigator.share({ url: props.link })
  } catch (error) {
    if ((error as Error).name !== 'AbortError') toast.error(__('Could not share the link'))
  }
}
</script>
