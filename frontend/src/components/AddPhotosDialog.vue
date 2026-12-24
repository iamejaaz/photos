<template>
  <Dialog v-model:open="open" :title="__('Add photos to {0}', [album.title])" size="4xl">
    <div class="-mx-2 h-[60vh] overflow-y-auto" @scroll="onScroll">
      <div v-for="(line, index) in lines" :key="line.key">
        <h2
          v-if="line.month"
          class="px-2 pb-1 text-xl font-semibold text-ink-gray-9"
          :class="{ 'pt-6': index }"
        >
          {{ line.month }}
        </h2>
        <div class="grid gap-x-3" :style="{ gridTemplateColumns: `repeat(${columns}, minmax(0, 1fr))` }">
          <div
            v-for="group in line.groups"
            :key="group.key"
            class="min-w-0"
            :style="{ gridColumn: `span ${span(group)}` }"
          >
            <div class="flex h-9 items-center px-2 pt-1 text-sm font-medium text-ink-gray-7">
              <span class="truncate">{{ group.label }}</span>
            </div>
            <div class="grid gap-1" :style="{ gridTemplateColumns: `repeat(${span(group)}, minmax(0, 1fr))` }">
              <button
                v-for="photo in group.photos"
                :key="photo.name"
                class="relative aspect-square overflow-hidden bg-surface-gray-2"
                :disabled="inAlbum.has(photo.name)"
                :title="inAlbum.has(photo.name) ? __('Already in this album') : undefined"
                :aria-label="photo.file_name"
                :aria-pressed="picked.has(photo.name)"
                @click="toggle(photo.name)"
              >
                <img
                  :src="album.encrypted ? localSource(photo.name, true) : thumbnailUrl(photo.name)"
                  loading="lazy"
                  class="size-full object-cover"
                  :class="{ 'opacity-50': inAlbum.has(photo.name) }"
                  alt=""
                />
                <div
                  v-if="picked.has(photo.name)"
                  class="pointer-events-none absolute inset-0 bg-surface-white/20 ring-2 ring-inset ring-outline-gray-5"
                />
                <span
                  v-if="!inAlbum.has(photo.name)"
                  class="pointer-events-none absolute left-2 top-2 rounded-full bg-black/20"
                >
                  <SelectCheck :selected="picked.has(photo.name)" on-photo />
                </span>
                <span
                  v-if="inAlbum.has(photo.name)"
                  class="pointer-events-none absolute bottom-1 left-1 rounded-3 bg-black/60 px-1.5 py-0.5 text-xs text-white"
                >
                  {{ __('In album') }}
                </span>
              </button>
            </div>
          </div>
        </div>
      </div>
      <LoadFailed
        v-if="handle.feed.error && !handle.feed.rows.length"
        :title="__('Could not load your photos')"
        :retrying="handle.feed.loading"
        @retry="handle.reload()"
      />
      <div v-else-if="handle.feed.loading" class="flex justify-center py-6">
        <LoadingIndicator class="size-5" />
      </div>
      <div
        v-else-if="handle.feed.loaded && !handle.feed.rows.length"
        class="flex flex-col items-center gap-3 py-24 text-center"
      >
        <div class="flex size-14 items-center justify-center rounded-full bg-surface-gray-2">
          <LucideImages class="size-6 text-ink-gray-6" />
        </div>
        <div class="text-lg font-medium text-ink-gray-8">{{ album.encrypted || !enrolled ? __('You have no photos to add yet') : __('No unencrypted photos available') }}</div>
        <div class="max-w-sm text-base text-ink-gray-5">
          {{ album.encrypted || !enrolled ? __('Upload some from this device to add them here.') : __('Create a new encrypted album for encrypted photos.') }}
        </div>
      </div>
    </div>
    <template #actions>
      <div class="flex items-center justify-between">
        <div class="flex items-center gap-3">
          <Button v-if="!album.encrypted && album.allow_plaintext_upload && enrolled === false" @click="uploadFromComputer">
            <template #prefix><LucideUpload class="size-4" /></template>
            {{ __('Upload') }}
          </Button>
          <Button v-if="album.encrypted && enrolled" @click="uploadFromDevice">
            <template #prefix><LucideUpload class="size-4" /></template>
            {{ __('Upload') }}
          </Button>
          <span v-if="picked.size" class="shrink-0 text-base text-ink-gray-6">{{ __('{0} selected', [picked.size]) }}</span>
        </div>
        <Button variant="solid" :disabled="!picked.size" :loading="saving" @click="save">{{
          __('Add')
        }}</Button>
      </div>
    </template>
  </Dialog>
</template>

<script setup lang="ts">
import { computed, reactive, ref, watch } from 'vue'
import { useMediaQuery } from '@vueuse/core'
import { Button, Dialog, LoadingIndicator, toast } from 'frappe-ui'
import LucideImages from '~icons/lucide/images'
import LucideUpload from '~icons/lucide/upload'

import { type Album, addToAlbum, getAlbumFiles } from '../resources/albums'
import { localSource } from '../vault/media'
import { errorText } from '../resources/drive'
import { enrolled, unlocked } from '../vault/session'
import { thumbnailUrl } from '../resources/media'
import { createFeed } from '../data/feed'
import { MEDIA_TYPES, chooseFiles, uploadPhotos, uploadToAlbum } from '../data/uploads'
import { dayGroups } from '../utils'
import LoadFailed from './LoadFailed.vue'
import SelectCheck from './SelectCheck.vue'

const props = defineProps<{ album: Album }>()
const open = defineModel<boolean>({ default: false })
const emit = defineEmits<{ added: [] }>()

const handle = createFeed('photos.api.albums.album_candidates', props.album.encrypted ? { encrypted: 1 } : {})
const groups = computed(() => dayGroups(handle.feed.rows, 'taken', true))
const phone = useMediaQuery('(max-width: 639px)')
const columns = computed(() => (phone.value ? 4 : 6))
type Group = (typeof groups.value)[number]
const span = (group: Group) => Math.min(Math.max(group.photos.length, phone.value ? 2 : 1), columns.value)
const lines = computed(() => {
  const result: { key: string; month: string | null; groups: Group[]; used: number }[] = []
  for (const group of groups.value) {
    const line = result[result.length - 1]
    if (!line || group.month || line.used + span(group) > columns.value)
      result.push({ key: group.key, month: group.month, groups: [group], used: span(group) })
    else {
      line.groups.push(group)
      line.used += span(group)
    }
  }
  return result
})
const picked = reactive(new Set<string>())
const inAlbum = ref(new Set<string>())
const saving = ref(false)

watch(open, (value) => {
  picked.clear()
  if (!value) return handle.cancel()
  if (props.album.encrypted || !handle.feed.loaded || handle.feed.error) handle.reload()
  getAlbumFiles(props.album.name)
    .then((files) => (inAlbum.value = new Set(files)))
    .catch(() => {})
})

watch(unlocked, (ready) => {
  if (!ready && props.album.encrypted) open.value = false
})

function toggle(name: string) {
  if (picked.has(name)) picked.delete(name)
  else picked.add(name)
}

function onScroll(event: Event) {
  const el = event.target as HTMLElement
  if (el.scrollTop + el.clientHeight > el.scrollHeight - 400) handle.loadMore()
}

function uploadFromDevice() {
  chooseFiles(MEDIA_TYPES, async (files) => {
    open.value = false
    if (await uploadToAlbum(files, props.album.name)) emit('added')
  })
}

function uploadFromComputer() {
  chooseFiles(MEDIA_TYPES, async (files) => {
    const names = await uploadPhotos(files, props.album.name)
    if (!names.length) return
    open.value = false
    emit('added')
  })
}

async function save() {
  saving.value = true
  try {
    const added = await addToAlbum(props.album.name, [...picked], Boolean(props.album.encrypted))
    if (!added) return toast.warning(__('No photos were added. Check your sharing permissions.'))
    toast.success(__('Added to {0}', [props.album.title]))
    open.value = false
    emit('added')
  } catch (error) {
    toast.error(errorText(error) || __('Could not add to the album. Try again.'))
  } finally {
    saving.value = false
  }
}
</script>
