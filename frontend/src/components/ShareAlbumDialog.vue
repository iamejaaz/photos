<script setup lang="ts">
import { watch } from 'vue'

import { useDriveDialogs } from '@/apps/drive'
import { type Album } from '../resources/albums'

const props = defineProps<{ album: Album }>()
const open = defineModel<boolean>({ default: false })
const emit = defineEmits<{ changed: [] }>()
const dialogs = useDriveDialogs()

watch(
  open,
  async (value) => {
    if (!value || !props.album.node) return
    const changed = await dialogs.share(props.album.node)
    open.value = false
    if (changed) emit('changed')
  },
  { immediate: true },
)
</script>
