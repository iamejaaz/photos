<template>
  <Dialog v-model:open="albumPicker.open" :title="heading" size="sm" :position="phone ? 'top' : 'center'">
    <div class="-mx-2 flex max-h-80 flex-col overflow-y-auto">
      <NewAlbumForm
        v-model="title"
        :encrypted="albumPicker.encrypted"
        class="p-2"
        :busy="busy"
        :placeholder="albumPicker.create ? undefined : __('New album title')"
        :autofocus="!targets.length"
        :existing-label="__('Add to it')"
        @create="create"
        @existing="(album) => add(album.name, album.title)"
      />
      <button
        v-for="album in targets"
        :key="album.name"
        class="flex items-center gap-3 rounded-6 p-2 text-left hover:bg-surface-gray-2"
        :disabled="busy"
        @click="add(album.name, album.title)"
      >
        <LoadingIndicator v-if="adding === album.name" class="order-last ml-auto size-4" />
        <img
          v-if="album.cover_thumb || (album.cover && !album.encrypted)"
          :src="album.cover_thumb ?? thumbnailUrl(album.cover!, album.name)"
          class="size-12 shrink-0 rounded-6 object-cover"
          alt=""
        />
        <div v-else class="size-12 shrink-0 rounded-6 bg-surface-gray-2" />
        <div class="min-w-0">
          <div class="truncate text-base font-medium text-ink-gray-8">
            {{ album.title }}
          </div>
          <div class="text-sm text-ink-gray-5">
            {{ itemCount(album.count) }}
          </div>
        </div>
      </button>
    </div>
  </Dialog>
</template>

<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { useRouter } from 'vue-router'
import { useMediaQuery } from '@vueuse/core'
import { Dialog, LoadingIndicator, toast } from 'frappe-ui'

import { addToAlbum, createAlbum } from '../resources/albums'
import { thumbnailUrl } from '../resources/media'
import { errorText } from '../resources/drive'
import { albumPicker, albums, loadAlbums, sharedAlbums } from '../data/albums'
import { clearSelection } from '../data/selection'
import { itemCount } from '../utils'
import NewAlbumForm from './NewAlbumForm.vue'

const router = useRouter()
const title = ref('')
const phone = useMediaQuery('(max-width: 639px)')
const targets = computed(() =>
  albumPicker.create ? [] : [
    ...albums.value.filter((album) => Boolean(album.encrypted) === albumPicker.encrypted),
    ...sharedAlbums.value.filter((album) => !albumPicker.encrypted && !album.encrypted && album.access?.write),
  ],
)
const heading = computed(() =>
  albumPicker.create
    ? __('New album with {0}', [itemCount(albumPicker.files.length)])
    : __('Add {0} to album', [itemCount(albumPicker.files.length)]),
)
const busy = ref(false)
const adding = ref<string | null>(null)

watch(
  () => albumPicker.open,
  (open) => {
    title.value = ''
    if (open) loadAlbums()
  },
)

async function create() {
  busy.value = true
  try {
    const album = await createAlbum(title.value.trim(), albumPicker.files, albumPicker.encrypted)
    done(album, title.value.trim(), albumPicker.files.length)
  } catch (error) {
    toast.error(errorText(error) || __('Could not create the album. Try again.'))
  } finally {
    busy.value = false
  }
}

async function add(album: string, albumTitle: string) {
  busy.value = true
  adding.value = album
  try {
    done(album, albumTitle, await addToAlbum(album, albumPicker.files, albumPicker.encrypted))
  } catch (error) {
    toast.error(errorText(error) || __('Could not add to the album. Try again.'))
  } finally {
    busy.value = false
    adding.value = null
  }
}

function done(album: string, albumTitle: string, added: number) {
  const skipped = albumPicker.files.length - added
  const action = { label: __('View'), onClick: () => router.push({ name: 'photos-album', params: { album } }) }
  if (!added) toast.info(__('Already in {0}', [albumTitle]), { duration: 8000, action })
  else if (skipped)
    toast.success(
      skipped === 1
        ? __('Added {0} to {1}. 1 was already there.', [added, albumTitle])
        : __('Added {0} to {1}. {2} were already there.', [added, albumTitle, skipped]),
      { duration: 8000, action },
    )
  else toast.success(__('Added to {0}', [albumTitle]), { duration: 8000, action })
  albumPicker.open = false
  clearSelection()
  loadAlbums()
}
</script>
