<template>
  <PhotosHeader hide-upload :offer-unlock="!library && handle.feed.rows.length > 0">
    <template #title>
      <router-link
        v-if="known"
        :to="{ name: library ? 'photos-sharing' : 'photos-folders' }"
        class="text-lg font-semibold text-ink-gray-5 hover:text-ink-gray-8"
        :class="{ 'max-sm:hidden': library }"
      >
        {{ library ? __('Sharing') : __('Folders') }}
      </router-link>
      <LucideChevronRight v-if="known" class="size-4 shrink-0 text-ink-gray-4" :class="{ 'max-sm:hidden': library }" />
      <h1 class="truncate text-lg font-semibold text-ink-gray-9">{{ heading }}</h1>
      <span v-if="folder && !library" class="hidden truncate text-sm text-ink-gray-5 sm:inline">{{
        folder.owner_name
      }}</span>
    </template>
    <template v-if="library?.can_leave" #actions>
      <Button variant="ghost" :aria-label="__('Leave library')" @click="leaving = true">
        <template #[iconSlot]><LucideLogOut class="size-4" /></template>
        <template v-if="!phone">{{ __('Leave library') }}</template>
      </Button>
    </template>
  </PhotosHeader>
  <label
    v-if="library"
    class="flex items-center justify-between gap-3 px-4 pt-3 text-base text-ink-gray-8 sm:justify-end sm:gap-2 sm:px-5"
  >
    {{ __('Show in my timeline') }}
    <Switch :model-value="library.in_timeline" :disabled="saving" @update:model-value="setInTimeline" />
  </label>
  <PhotoGrid
    :handle="handle"
    :empty-icon="LucideFolder"
    :empty-title="library ? __('Nothing to show here') : __('No photos in this folder')"
    :empty-text="
      library
        ? __('Encrypted photos are not part of a shared library. Ask the owner to share an album with you.')
        : __('Add photos to this folder in Drive and they show up here.')
    "
  />
  <Dialog
    v-model:open="leaving"
    :title="__('Leave this library?')"
    size="sm"
    :actions="[
      { label: __('Cancel'), onClick: () => (leaving = false) },
      { label: __('Leave'), variant: 'solid', theme: 'red', onClick: leave },
    ]"
  >
    <div class="text-base text-ink-gray-6">
      {{
        __('You will no longer see the photos of {0}. Only they can share the library with you again.', [
          library?.owner_name,
        ])
      }}
    </div>
  </Dialog>
</template>

<script setup lang="ts">
import { computed, ref } from 'vue'
import { useRouter } from 'vue-router'
import { useMediaQuery } from '@vueuse/core'
import { Button, Dialog, Switch, toast, usePageMeta } from 'frappe-ui'
import LucideChevronRight from '~icons/lucide/chevron-right'
import LucideFolder from '~icons/lucide/folder'
import LucideLogOut from '~icons/lucide/log-out'

import { appPageMeta } from '@/platform/page-meta'
import { type Folder, getFolders, leaveLibrary, showLibraryInTimeline } from '../resources/photos'
import { errorText } from '../resources/drive'
import PhotoGrid from '../components/PhotoGrid.vue'
import PhotosHeader from '../components/PhotosHeader.vue'
import { albumsStatus, loadAlbums, sharedLibraries } from '../data/albums'
import { createFeed } from '../data/feed'
import { notifyUploaded } from '../data/uploads'

const props = defineProps<{ folder: string }>()
const router = useRouter()
const handle = createFeed('folder_photos', { folder: props.folder })
const folders = ref<Folder[]>([])
const titleFailed = ref(false)
getFolders()
  .then((data) => (folders.value = data))
  .catch(() => (titleFailed.value = true))
const folder = computed(() => folders.value.find((row) => row.name === props.folder))
const library = computed(() => sharedLibraries.value.find((row) => row.name === props.folder))
const known = computed(() => albumsStatus.value !== 'loading')
const heading = computed(() =>
  !known.value
    ? ''
    : library.value
      ? __("{0}'s library", [library.value.owner_name])
      : folder.value?.title || (titleFailed.value ? __('Folder') : ''),
)
loadAlbums().catch(() => {})

const phone = useMediaQuery('(max-width: 639px)')
const iconSlot = computed(() => (phone.value ? 'icon' : 'prefix'))
const saving = ref(false)
const leaving = ref(false)

async function setInTimeline(show: boolean) {
  if (!library.value) return
  saving.value = true
  try {
    await showLibraryInTimeline(props.folder, show)
    library.value.in_timeline = show
    notifyUploaded()
    toast.success(
      show
        ? __('Photos of {0} now show in your timeline', [library.value.owner_name])
        : __('Photos of {0} no longer show in your timeline', [library.value.owner_name]),
    )
  } catch (error) {
    toast.error(errorText(error) || __('Could not save. Try again.'))
  } finally {
    saving.value = false
  }
}

async function leave() {
  const owner = library.value?.owner_name
  try {
    await leaveLibrary(props.folder)
  } catch (error) {
    return toast.error(errorText(error) || __('Could not leave the library. Try again.'))
  }
  leaving.value = false
  await loadAlbums().catch(() => {})
  notifyUploaded()
  toast.success(__('You left the library of {0}', [owner]))
  router.push({ name: 'photos-sharing' })
}

usePageMeta(() => appPageMeta(heading.value || undefined, 'Photos'))
</script>
