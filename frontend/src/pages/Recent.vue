<template>
  <PhotosHeader
    :title="__('Recently added')"
    :hide-upload="handle.feed.loaded && !handle.feed.rows.length"
    :offer-unlock="handle.feed.rows.length > 0"
  />
  <PhotoGrid
    :handle="handle"
    group-by="added"
    :empty-icon="LucideHistory"
    :empty-title="__('Nothing added yet')"
    :empty-text="__('Photos and videos you upload or import show up here, newest first.')"
  >
    <template #empty-action>
      <Button variant="solid" size="md" class="mt-2" @click="pickAndUpload()">
        <template #prefix><LucideUpload class="size-4" /></template>
        {{ __('Upload photos') }}
      </Button>
    </template>
  </PhotoGrid>
</template>

<script setup lang="ts">
import { onBeforeUnmount } from 'vue'
import { Button, usePageMeta } from 'frappe-ui'
import LucideHistory from '~icons/lucide/history'
import LucideUpload from '~icons/lucide/upload'

import { appPageMeta } from '@/platform/page-meta'
import PhotoGrid from '../components/PhotoGrid.vue'
import PhotosHeader from '../components/PhotosHeader.vue'
import { createFeed } from '../data/feed'
import { onUploaded, pickAndUpload } from '../data/uploads'

const handle = createFeed('recently_added')
onBeforeUnmount(onUploaded(() => handle.refresh()))

usePageMeta(() => appPageMeta(__('Recently added'), 'Photos'))
</script>
