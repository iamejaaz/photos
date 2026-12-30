<template>
  <Teleport to="body">
    <div
      v-if="story.open && memory && photo"
      class="edge-to-edge fixed inset-0 z-50 touch-none select-none bg-black text-white"
      @pointerdown="onDown"
      @pointerup="onUp"
      @pointercancel="onCancel"
      @contextmenu.prevent
    >
      <div class="absolute inset-0 overflow-hidden">
        <div
          v-for="slide in slides"
          :key="slide.name"
          class="absolute inset-0"
          :class="{ invisible: slide.name !== photo.name }"
        >
          <img
            v-if="unsureStill(slide) && !loaded.has(slide.name)"
            :src="thumbnailUrl(slide.name, undefined, true)"
            class="absolute inset-0 size-full object-cover blur-2xl"
            draggable="false"
            alt=""
          />
          <video
            v-if="isVideo(slide)"
            :ref="(el) => setVideo(slide.name, el as HTMLVideoElement | null)"
            :src="slide.encrypted ? opened[slide.name] : streamUrl(slide.name)"
            :poster="slide.encrypted ? posterUrl(slide) : thumbnailUrl(slide.name, undefined, true)"
            class="size-full object-contain"
            preload="auto"
            :muted="muted"
            playsinline
            @loadedmetadata="checkVideo(slide, $event.target as HTMLVideoElement).catch(() => {})"
            @canplay="ready(slide.name)"
            @error="videoFailed(slide, $event.target as HTMLVideoElement)"
            @waiting="slide.name === photo.name && (buffering = true)"
            @playing="buffering = false"
            @ended="slide.name === photo.name && next()"
          />
          <div
            v-else
            class="size-full"
            :class="{ 'story-image': slide.name === photo.name }"
            :style="{ animationDuration: `${PHOTO_MS}ms`, animationPlayState: paused || !shown(slide.name) ? 'paused' : 'running' }"
          >
            <img
              :src="thumbnailUrl(slide.name, undefined, true)"
              class="absolute inset-0 size-full object-contain"
              draggable="false"
              alt=""
              @load="previewed.add(slide.name)"
            />
            <img
              :src="slide.encrypted ? opened[slide.name] : contentUrl(slide.name)"
              class="relative size-full object-contain"
              draggable="false"
              alt=""
              @load="ready(slide.name)"
              @error="fail(slide.name)"
            />
          </div>
        </div>
        <p
          v-if="failed.has(photo.name)"
          role="alert"
          class="absolute left-1/2 top-1/2 -translate-x-1/2 -translate-y-1/2 rounded-full bg-black/70 px-3 py-1 text-sm"
        >
          {{ isVideo(photo) ? __('Could not play this video') : __('Could not open this photo') }}
        </p>
        <div
          v-else-if="buffering || !loaded.has(photo.name)"
          class="story-late pointer-events-none absolute left-1/2 top-1/2 -translate-x-1/2 -translate-y-1/2"
        >
          <LoadingIndicator class="size-8 text-white" />
        </div>
      </div>

      <div class="absolute inset-x-0 top-0 bg-gradient-to-b from-black/60 to-transparent px-3 pb-10 pt-[calc(0.75rem+var(--inset-top,0px))]">
        <div class="flex gap-1">
          <div
            v-for="(item, index) in memory.photos"
            :key="item.name"
            class="h-0.5 flex-1 overflow-hidden rounded-4 bg-white/35"
          >
            <StyleLayer
              class="h-full origin-left bg-white"
              :style-of="
                () => ({
                  transform: `scaleX(${index < story.index ? 1 : index > story.index ? 0 : progress})`,
                })
              "
            />
          </div>
        </div>
        <div class="mt-3 flex items-center justify-between">
          <div class="min-w-0">
            <div class="truncate text-base font-semibold">
              {{ memory.years_ago === 1 ? __('1 year ago') : __('{0} years ago', [memory.years_ago]) }}
            </div>
            <div class="text-xs text-white/80">{{ takenLabel }}</div>
          </div>
          <div class="flex shrink-0 items-center" @pointerdown.stop @pointerup.stop>
            <button class="story-button" :aria-label="paused ? __('Play') : __('Pause')" @click="held = !paused">
              <component :is="paused ? LucidePlay : LucidePause" class="size-5 fill-current" />
            </button>
            <button
              v-if="isVideo(photo)"
              class="story-button"
              :aria-label="muted ? __('Unmute') : __('Mute')"
              @click="muted = !muted"
            >
              <component :is="muted ? LucideVolumeX : LucideVolume2" class="size-5" />
            </button>
            <button
              class="story-button"
              :aria-label="photo.is_favourite ? __('Remove from favourites') : __('Favourite')"
              @click="toggleFavourite([photo])"
            >
              <LucideStar class="size-5" :class="{ 'fill-current': photo.is_favourite }" />
            </button>
            <button class="story-button" :aria-label="__('Share')" @click="share">
              <LucideShare2 class="size-5" />
            </button>
            <Dropdown v-model:open="menuOpen" :options="menu" placement="right">
              <button class="story-button" :aria-label="__('More options')">
                <LucideEllipsisVertical class="size-5" />
              </button>
            </Dropdown>
            <button class="story-button" :aria-label="__('Close')" @click="close">
              <LucideX class="size-5" />
            </button>
          </div>
        </div>
      </div>
      <button
        class="absolute left-3 top-1/2 flex size-10 -translate-y-1/2 items-center justify-center rounded-full bg-black/30 max-sm:hidden [@media(pointer:coarse)]:hidden"
        :aria-label="__('Previous')"
        @pointerdown.stop
        @pointerup.stop
        @click="previous"
      >
        <LucideChevronLeft class="size-6" />
      </button>
      <button
        class="absolute right-3 top-1/2 flex size-10 -translate-y-1/2 items-center justify-center rounded-full bg-black/30 max-sm:hidden [@media(pointer:coarse)]:hidden"
        :aria-label="__('Next')"
        @pointerdown.stop
        @pointerup.stop
        @click="next"
      >
        <LucideChevronRight class="size-6" />
      </button>
      <HideFacesDialog
        v-model:open="hidingFaces"
        :people="uniquePeople"
        @changed="onFacesHidden"
        @pointerdown.stop
        @pointerup.stop
      />
    </div>
  </Teleport>
</template>

<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, reactive, ref, watch } from 'vue'
import dayjs from 'dayjs'
import { Dropdown, LoadingIndicator, toast, useKeyboardShortcut } from 'frappe-ui'
import LucideChevronLeft from '~icons/lucide/chevron-left'
import LucideChevronRight from '~icons/lucide/chevron-right'
import LucideEllipsisVertical from '~icons/lucide/ellipsis-vertical'
import LucidePause from '~icons/lucide/pause'
import LucidePlay from '~icons/lucide/play'
import LucideShare2 from '~icons/lucide/share-2'
import LucideStar from '~icons/lucide/star'
import LucideVolume2 from '~icons/lucide/volume-2'
import LucideVolumeX from '~icons/lucide/volume-x'
import LucideX from '~icons/lucide/x'

import { contentUrl, streamUrl, thumbnailUrl } from '../resources/media'
import { checkVideo, posterUrl, prepareScreen, prepareVideo, streamFailed, unsureStill } from '../vault/media'
import { streamable } from '../vault/player'
import { type Photo, isVideo, markMemoriesSeen } from '../resources/photos'
import { useBackClose } from '../composables/useBackClose'
import { memoriesVersion, memoryStory as story, openAside } from '../data/viewer'
import { type PhotoPerson, getPhotoPeople } from '../resources/people'
import { removeFromMemories } from '../resources/settings'
import HideFacesDialog from './HideFacesDialog.vue'
import StyleLayer from './StyleLayer.vue'
import { toggleFavourite, trash } from '../data/actions'
import { openShare, sharePhotos } from '../data/dialogs'
import { errorText } from '../resources/drive'

const PHOTO_MS = 5000
const HOLD_MS = 220
const PRELOAD_LIMIT = 60 * 1024 * 1024
const dataSaver = () => Boolean((navigator as { connection?: { saveData?: boolean } }).connection?.saveData)

const memory = computed(() => story.memories[story.memory])
const buffering = ref(false)
const photo = computed(() => memory.value?.photos[story.index])
const progress = ref(0)
const paused = ref(false)
const muted = ref(true)
const menuOpen = ref(false)
const hidingFaces = ref(false)
const people = ref<PhotoPerson[]>([])
const uniquePeople = computed(() => {
  const seen = new Set<string>()
  return people.value
    .filter((entry) => !seen.has(entry.person) && seen.add(entry.person))
    .map((entry) => ({ name: entry.person, person_name: entry.person_name, face: entry.face }))
})
const takenLabel = computed(() => (photo.value ? dayjs(photo.value.taken).format('D MMM YYYY') : ''))

let frame = 0
let last = 0
let downAt = 0
let downX = 0
let downY = 0

let watchedAny = false

function close() {
  story.open = false
}

watch(
  () => story.open && memory.value,
  (current) => {
    if (!current) return
    watchedAny = true
    markMemoriesSeen(current.photos.map((item) => item.name)).catch(() => {})
  },
)
watch(
  () => story.open,
  (open) => {
    if (open || !watchedAny) return
    watchedAny = false
    memoriesVersion.value++
  },
)

watch(
  () => photo.value?.name,
  async (name) => {
    people.value = []
    if (!name) return
    const found = await getPhotoPeople(name).catch(() => [])
    if (photo.value?.name === name) people.value = found
  },
  { immediate: true },
)

const held = ref(false)
const loaded = reactive(new Set<string>())
const failed = reactive(new Set<string>())
const previewed = reactive(new Set<string>())
const shown = (name: string) => loaded.has(name) || previewed.has(name)
const videos = new Map<string, HTMLVideoElement>()
const AHEAD = 2

const slides = computed(() => {
  const found = []
  let [m, i] = [story.memory, story.index]
  while (found.length <= AHEAD && story.memories[m]) {
    const item = story.memories[m].photos[i]
    if (item) found.push(item)
    if (++i >= (story.memories[m]?.photos.length ?? 0)) [m, i] = [m + 1, 0]
  }
  return found
})

function ready(name: string) {
  loaded.add(name)
  if (story.open && !paused.value && name === photo.value?.name) videos.get(name)?.play().catch(() => {})
}

function fail(name: string) {
  failed.add(name)
  ready(name)
}

function setVideo(name: string, el: HTMLVideoElement | null) {
  if (el) videos.set(name, el)
  else videos.delete(name)
}

watch(
  () => [photo.value?.name, paused.value, story.open] as const,
  ([current, stopped, open]) => {
    for (const [name, el] of videos) {
      if (!open || name !== current || stopped) el.pause()
      else if (el.src) el.play().catch(() => {})
    }
  },
  { flush: 'post' },
)
watch(
  [menuOpen, hidingFaces, () => sharePhotos.open, held],
  ([menu, faces, sharing, hold]) => (paused.value = menu || faces || sharing || hold),
)
watch(
  () => [story.memory, story.index],
  () => {
    held.value = false
    buffering.value = false
  },
)
const opened = reactive<Record<string, string>>({})
watch(
  () => (story.open ? photo.value : undefined),
  async (current) => {
    const near = new Set(slides.value.map((slide) => slide.name))
    for (const name of Object.keys(opened)) {
      if (near.has(name)) continue
      delete opened[name]
      loaded.delete(name)
    }
    for (const slide of current ? slides.value : []) {
      if (!slide.encrypted) continue
      const streams = isVideo(slide) && streamable()
      const ahead = slide !== current
      if (ahead && (dataSaver() || (streams ? slide !== slides.value[1] : !slide.screen && slide.file_size > PRELOAD_LIMIT))) continue
      try {
        opened[slide.name] = await (isVideo(slide)
          ? prepareVideo(slide.name, undefined, ahead ? PRELOAD_LIMIT : undefined)
          : prepareScreen(slide.name))
        failed.delete(slide.name)
      } catch {
        fail(slide.name)
      }
      if (photo.value !== current) return
    }
  },
  { immediate: true },
)

async function videoFailed(slide: Photo, { src }: HTMLVideoElement) {
  if (!slide.encrypted || !streamFailed(slide.name, src)) return fail(slide.name)
  delete opened[slide.name]
  if (slide.name !== photo.value?.name) return
  const url = await prepareVideo(slide.name).catch(() => undefined)
  if (url && story.open) opened[slide.name] = url
  else fail(slide.name)
}

watch(
  () => story.open,
  (open) => {
    if (open) return
    menuOpen.value = false
    loaded.clear()
    previewed.clear()
    for (const name of Object.keys(opened)) delete opened[name]
  },
)

const keys = () => story.open && !menuOpen.value && !hidingFaces.value && !sharePhotos.open
useKeyboardShortcut([
  {
    combo: 'ArrowLeft',
    description: __('Previous'),
    group: __('Memories'),
    enabled: keys,
    handler: () => previous(),
  },
  {
    combo: 'ArrowRight',
    description: __('Next'),
    group: __('Memories'),
    enabled: keys,
    handler: () => next(),
  },
  {
    combo: 'Space',
    description: __('Pause or play'),
    group: __('Memories'),
    enabled: keys,
    handler: () => (held.value = !held.value),
  },
  {
    combo: 'F',
    description: __('Favourite'),
    group: __('Memories'),
    enabled: keys,
    handler: () => photo.value && toggleFavourite([photo.value]),
  },
  {
    combo: 'M',
    description: __('Mute or unmute'),
    group: __('Memories'),
    enabled: keys,
    handler: () => (muted.value = !muted.value),
  },
  { combo: 'Escape', description: __('Close'), group: __('Memories'), enabled: keys, handler: close },
])

function share() {
  if (photo.value) openShare([photo.value.name], Boolean(photo.value.encrypted), isVideo(photo.value))
}

const menu = computed(() => {
  const current = photo.value
  if (!current) return []
  return [
    { label: isVideo(current) ? __('Go to video') : __('Go to photo'), onClick: () => goTo(current) },
    {
      label: isVideo(current) ? __('Remove video from this memory') : __('Remove photo from this memory'),
      onClick: () => removeCurrent(current.name),
    },
    ...(people.value.length
      ? [{ label: __('Hide faces from memories'), onClick: () => (hidingFaces.value = true) }]
      : []),
    ...(current.write ? [{ label: __('Delete'), theme: 'red' as const, onClick: () => deleteCurrent(current.name) }] : []),
  ]
})

async function goTo(current: Photo) {
  const rows = [...memory.value!.photos]
  close()
  await nextTick()
  openAside(rows, current.name)
}

async function deleteCurrent(name: string) {
  if ((await trash([name])) !== false) dropFromStory((item) => item.name === name)
}

async function removeCurrent(name: string) {
  try {
    await removeFromMemories(name)
  } catch (error) {
    return toast.error(errorText(error) || __('Could not remove it'))
  }
  dropFromStory((item) => item.name === name)
  toast.success(__('Removed from this memory'))
}

function onFacesHidden(hidden: Set<string>) {
  const name = photo.value?.name
  if (name && people.value.some((entry) => hidden.has(entry.person))) {
    dropFromStory((item) => item.name === name)
    hidingFaces.value = false
  }
}

function dropFromStory(matches: (item: { name: string }) => boolean) {
  memoriesVersion.value++
  const current = memory.value
  if (!current) return close()
  current.photos = current.photos.filter((item) => !matches(item))
  if (current.photos.length) {
    story.index = Math.min(story.index, current.photos.length - 1)
    progress.value = 0
    return
  }
  story.memories.splice(story.memory, 1)
  if (!story.memories.length) return close()
  story.memory = Math.min(story.memory, story.memories.length - 1)
  story.index = 0
}
useBackClose(() => story.open, close)

function next() {
  if (!memory.value) return close()
  if (story.index < memory.value.photos.length - 1) story.index++
  else if (story.memory < story.memories.length - 1) {
    story.memory++
    story.index = 0
  } else close()
}

function nextMemory() {
  if (story.memory >= story.memories.length - 1) return close()
  story.memory++
  story.index = 0
}

function previousMemory() {
  if (story.memory === 0) return (progress.value = 0)
  story.memory--
  story.index = 0
}

function previous() {
  if (story.index > 0) story.index--
  else if (story.memory > 0) {
    story.memory--
    story.index = story.memories[story.memory].photos.length - 1
  } else progress.value = 0
}

function tick(time: number) {
  if (!story.open) return
  const elapsed = last ? time - last : 0
  last = time
  const video = photo.value && videos.get(photo.value.name)
  const broken = photo.value && failed.has(photo.value.name)
  if (video?.duration && !broken) progress.value = video.currentTime / video.duration
  else if (!paused.value && photo.value && (broken || !isVideo(photo.value)) && shown(photo.value.name)) {
    progress.value = Math.min(1, progress.value + elapsed / PHOTO_MS)
    if (progress.value >= 1) next()
  }
  frame = requestAnimationFrame(tick)
}

watch(
  () => [story.open, story.memory, story.index] as const,
  ([open]) => {
    progress.value = 0
    cancelAnimationFrame(frame)
    last = 0
    if (!open) return
    frame = requestAnimationFrame(tick)
  },
)

function onDown(event: PointerEvent) {
  downAt = Date.now()
  downX = event.clientX
  downY = event.clientY
  paused.value = true
}

function onUp(event: PointerEvent) {
  paused.value = held.value
  const dx = event.clientX - downX
  const dy = event.clientY - downY
  if (dy > 80 && dy > Math.abs(dx)) return close()
  if (Math.abs(dx) > 60 && Math.abs(dx) > Math.abs(dy)) return dx < 0 ? nextMemory() : previousMemory()
  if (Date.now() - downAt > HOLD_MS || Math.abs(dx) > 30) return
  if (downX < window.innerWidth / 3) previous()
  else next()
}

const onCancel = () => (paused.value = held.value)

if (import.meta.env.VITE_NATIVE)
  watch(
    () => story.open,
    (open) => import('../native/bars').then(({ viewerBars }) => viewerBars(open, !open)),
  )

onBeforeUnmount(() => cancelAnimationFrame(frame))
</script>

<style scoped>
.story-image {
  animation-name: story-zoom;
  animation-timing-function: linear;
  animation-fill-mode: forwards;
}
@keyframes story-zoom {
  from {
    transform: scale(1);
  }
  to {
    transform: scale(1.08);
  }
}
.story-late {
  animation: story-late 0.2s ease 0.5s both;
}
@keyframes story-late {
  from {
    opacity: 0;
  }
  to {
    opacity: 1;
  }
}
.story-button {
  display: flex;
  height: 2.5rem;
  width: 2.25rem;
  align-items: center;
  justify-content: center;
  border-radius: 9999px;
}
</style>
