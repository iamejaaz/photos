<template>
  <PhotosHeader :title="__('Large files')" hide-upload :offer-unlock="handle.feed.rows.length > 0" />
  <PhotoGrid
    :handle="handle"
    group-by="size"
    dense
    :badge="size"
    :empty-icon="LucideHardDrive"
    :empty-title="__('No large files')"
    :empty-text="__('Your biggest photos and videos show up here.')"
  />
</template>

<script setup lang="ts">
import { onBeforeUnmount } from 'vue'
import { usePageMeta } from 'frappe-ui'
import LucideHardDrive from '~icons/lucide/hard-drive'

import { appPageMeta } from '@/platform/page-meta'
import PhotoGrid from '../components/PhotoGrid.vue'
import PhotosHeader from '../components/PhotosHeader.vue'
import { createFeed } from '../data/feed'
import { onUploaded } from '../data/uploads'
import { formatBytes } from '../format'
import type { Photo } from '../resources/photos'

const handle = createFeed('largest')
const size = (photo: Photo) => (photo.space ? formatBytes(photo.space) : undefined)
onBeforeUnmount(onUploaded(() => handle.refresh()))

usePageMeta(() => appPageMeta(__('Large files'), 'Photos'))
</script>
