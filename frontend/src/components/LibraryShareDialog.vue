<script setup lang="ts">
import { watch } from 'vue'

import { useDriveDialogs } from '@/apps/drive'
import { getLibraryFolder } from '../resources/photos'
import { libraryShare } from '../data/dialogs'

const dialogs = useDriveDialogs()

watch(
  () => libraryShare.open,
  async (open) => {
    if (!open) return
    const library = await getLibraryFolder()
    await dialogs.share(String(library.name))
    libraryShare.open = false
  },
)
</script>
