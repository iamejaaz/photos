<template>
  <ShareAlbumDialog v-if="library" v-model="libraryShare.open" :album="library" library />
</template>

<script setup lang="ts">
import { nextTick, ref, watch } from 'vue'
import { toast } from 'frappe-ui'

import { errorText } from '../resources/drive'
import { getLibraryFolder } from '../resources/photos'
import { libraryShare } from '../data/dialogs'
import ShareAlbumDialog from './ShareAlbumDialog.vue'

const library = ref<{ node: string; name: string; title: string } | null>(null)

watch(
  () => libraryShare.open,
  async (open) => {
    if (!open || library.value) return
    libraryShare.open = false
    try {
      const folder = String((await getLibraryFolder()).name)
      library.value = { node: folder, name: folder, title: '' }
      await nextTick()
      libraryShare.open = true
    } catch (error) {
      toast.error(errorText(error) || __('Could not open sharing. Try again.'))
    }
  },
)
</script>
