<template>
  <PhotosHeader :title="__('Folders')" hide-upload :offer-unlock="folders.length > 0" />
  <LoadFailed v-if="status === 'failed'" :retrying="retrying" @retry="load" />
  <div v-else-if="status === 'loading' || (settling && !folders.length)" class="flex justify-center py-16">
    <LoadingIndicator class="size-5" />
  </div>
  <div v-else class="grid grid-cols-2 gap-x-4 gap-y-6 p-3 sm:grid-cols-3 sm:p-5 lg:grid-cols-4 xl:grid-cols-5">
    <router-link
      v-for="folder in folders"
      :key="folder.name"
      :to="{ name: 'photos-folder', params: { folder: folder.name } }"
      class="group flex flex-col gap-2"
    >
      <div class="relative aspect-square overflow-hidden rounded-7 bg-surface-gray-2">
        <img
          v-if="folder.cover"
          :src="thumbnailUrl(folder.cover)"
          class="size-full object-cover transition-transform duration-300 group-hover:scale-105"
          alt=""
        />
        <div
          class="absolute left-2 top-2 flex size-7 items-center justify-center rounded-full bg-black/50 text-white"
        >
          <LucideFolder class="size-3.5" />
        </div>
      </div>
      <div>
        <div class="truncate text-base font-medium text-ink-gray-8">{{ folder.title }}</div>
        <div class="truncate text-sm text-ink-gray-5">
          {{ folder.owner_name }} · {{ itemCount(folder.count) }}
        </div>
      </div>
    </router-link>
  </div>
  <LockedPhotos v-if="status === 'ready' && locked" />
  <div v-else-if="status === 'ready' && !settling && !folders.length" class="py-24 text-center text-base text-ink-gray-5">
    {{ __('No Drive folders with photos yet.') }}
  </div>
</template>

<script setup lang="ts">
import { computed, ref } from 'vue'
import { LoadingIndicator, usePageMeta } from 'frappe-ui'
import LucideFolder from '~icons/lucide/folder'

import { appPageMeta } from '@/platform/page-meta'
import { type Folder, getFolders } from '../resources/photos'
import { thumbnailUrl } from '../resources/media'
import LoadFailed from '../components/LoadFailed.vue'
import LockedPhotos from '../components/LockedPhotos.vue'
import PhotosHeader from '../components/PhotosHeader.vue'
import { itemCount } from '../utils'
import { enrolled, settling, unlocked } from '../vault/session'

const folders = ref<Folder[]>([])
const status = ref<'loading' | 'failed' | 'ready'>('loading')
const retrying = ref(false)
const locked = computed(
  () => enrolled.value === true && !unlocked.value && !settling.value && !folders.value.length,
)

async function load() {
  retrying.value = status.value === 'failed'
  try {
    folders.value = await getFolders(true)
    status.value = 'ready'
  } catch {
    status.value = 'failed'
  } finally {
    retrying.value = false
  }
}
load()

usePageMeta(() => appPageMeta(__('Folders'), 'Photos'))
</script>
