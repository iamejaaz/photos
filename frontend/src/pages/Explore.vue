<template>
  <PhotosHeader account :title="__('Explore')" searchable hide-upload />
  <LoadFailed v-if="failed" :title="__('Couldn\'t load Explore')" :retrying="retrying" @retry="load" />
  <div v-else-if="!data" class="flex justify-center py-24"><LoadingIndicator class="size-5" /></div>
  <div v-else-if="empty" class="flex flex-col items-center justify-center gap-3 px-6 py-24 text-center">
    <div class="flex size-14 items-center justify-center rounded-full bg-surface-gray-2">
      <LucideCompass class="size-6 text-ink-gray-6" />
    </div>
    <div class="text-lg font-medium text-ink-gray-8">
      {{ looking ? __('Looking at your {0} photos', [scan.total]) : __('Explore your photos') }}
    </div>
    <div class="max-w-sm text-base text-ink-gray-5">
      {{
        looking
          ? __('{0} of {1} photos checked. People, places and things show up here as they are found.', [
              scan.scanned ?? 0,
              scan.total,
            ])
          : __('People, places and things show up here once your photos are added and looked at.')
      }}
    </div>
    <LoadingIndicator v-if="looking" class="mt-2 size-5 text-ink-gray-5" />
    <Button v-else-if="!scan.total" variant="solid" size="md" class="mt-2" @click="pickAndUpload()">
      <template #prefix><LucideUpload class="size-4" /></template>
      {{ __('Upload photos') }}
    </Button>
  </div>
  <div v-else class="flex flex-col gap-8 p-3 sm:p-5">
    <section v-if="people.length || scan.enabled">
      <div class="mb-3 flex items-center justify-between">
        <h2 class="text-lg font-semibold text-ink-gray-9">{{ __('People') }}</h2>
        <router-link
          v-if="people.length"
          :to="{ name: 'photos-people' }"
          class="tap-target text-base text-ink-gray-6 hover:text-ink-gray-9"
        >
          {{ __('View all') }}
        </router-link>
      </div>
      <p v-if="!people.length" class="text-base text-ink-gray-5">{{ noPeopleText(scan) }}</p>
      <div
        v-else
        ref="peopleRow"
        class="flex gap-4 overflow-x-auto pb-1 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
      >
        <router-link
          v-for="person in shownPeople"
          :key="person.name"
          :to="{ name: 'photos-person', params: { person: person.name } }"
          class="group flex w-24 shrink-0 flex-col items-center gap-1.5 text-center"
        >
          <FaceAvatar
            :face="person.cover_face"
            class="size-24 transition-transform duration-300 group-hover:scale-105"
          />
          <span
            class="w-full truncate text-sm"
            :class="person.person_name ? 'text-ink-gray-8' : 'text-ink-gray-5'"
          >
            {{ person.person_name || __('Add a name') }}
          </span>
        </router-link>
      </div>
    </section>
    <section v-if="data?.people?.length">
      <h2 v-if="!people.length && !scan.enabled" class="mb-3 text-lg font-semibold text-ink-gray-9">{{ __('People') }}</h2>
      <div class="flex flex-wrap gap-2">
        <router-link
          v-for="person in data.people"
          :key="person.person"
          :to="{ name: 'photos-search', query: { q: person.person } }"
          class="flex items-center gap-2 rounded-full bg-surface-gray-2 py-1 pl-1 pr-3 text-sm text-ink-gray-8 hover:bg-surface-gray-3"
        >
          <img :src="thumbnailUrl(person.cover)" class="size-6 rounded-full object-cover" alt="" />
          {{ person.person }}
          <span class="text-ink-gray-5">{{ person.count }}</span>
        </router-link>
      </div>
    </section>
    <section v-if="places.length">
      <h2 class="mb-3 text-lg font-semibold text-ink-gray-9">{{ __('Places') }}</h2>
      <div class="h-80 sm:h-[420px]">
        <PlacesMap :places="places" />
      </div>
      <div v-if="namedPlaces.length" class="mt-3 flex flex-wrap gap-2">
        <router-link
          v-for="place in namedPlaces"
          :key="place.place!"
          :to="{ name: 'photos-search', query: { place: place.place } }"
          class="flex items-center gap-2 rounded-full bg-surface-gray-2 py-1 pl-1 pr-3 text-sm text-ink-gray-8 hover:bg-surface-gray-3"
        >
          <img :src="thumbnailUrl(place.cover)" class="size-6 rounded-full object-cover" alt="" />
          {{ place.place }}
          <span class="text-ink-gray-5">{{ place.count }}</span>
        </router-link>
      </div>
    </section>

    <section v-if="data?.things.length">
      <h2 class="mb-3 text-lg font-semibold text-ink-gray-9">{{ __('Things') }}</h2>
      <div class="grid grid-cols-2 gap-4 sm:grid-cols-4 lg:grid-cols-6">
        <router-link
          v-for="thing in data.things"
          :key="thing.thing"
          :to="{ name: 'photos-search', query: { thing: thing.thing } }"
          class="group relative aspect-square overflow-hidden rounded-7 bg-surface-gray-2"
        >
          <img
            :src="thumbnailUrl(thing.cover)"
            class="size-full object-cover transition-transform duration-300 group-hover:scale-105"
            alt=""
          />
          <div class="absolute inset-0 bg-gradient-to-t from-black/60 via-transparent to-transparent" />
          <div class="absolute inset-x-3 bottom-3 text-white">
            <div class="text-base font-semibold">{{ __(thing.thing) }}</div>
            <div class="text-xs text-white/80">{{ itemCount(thing.count) }}</div>
          </div>
        </router-link>
      </div>
    </section>

    <section v-if="data?.videos.count">
      <h2 class="mb-3 text-lg font-semibold text-ink-gray-9">{{ __('Media types') }}</h2>
      <div class="grid grid-cols-2 gap-4 sm:grid-cols-4 lg:grid-cols-6">
        <router-link
          :to="{ name: 'photos-search', query: { q: 'videos' } }"
          class="group flex flex-col gap-2"
        >
          <div class="relative aspect-square overflow-hidden rounded-7 bg-surface-gray-2">
            <img
              v-if="data.videos.cover"
              :src="thumbnailUrl(data.videos.cover)"
              class="size-full object-cover transition-transform duration-300 group-hover:scale-105"
              alt=""
            />
            <LucidePlay class="absolute right-3 top-3 size-4 fill-white text-white drop-shadow" />
          </div>
          <div>
            <div class="text-base font-medium text-ink-gray-8">{{ __('Videos') }}</div>
            <div class="text-sm text-ink-gray-5">{{ itemCount(data.videos.count) }}</div>
          </div>
        </router-link>
      </div>
    </section>

    <section v-if="data?.cameras.length">
      <h2 class="mb-3 text-lg font-semibold text-ink-gray-9">{{ __('Cameras') }}</h2>
      <div class="grid grid-cols-2 gap-4 sm:grid-cols-4 lg:grid-cols-6">
        <router-link
          v-for="camera in data.cameras"
          :key="camera.camera"
          :to="{ name: 'photos-search', query: { camera: camera.camera } }"
          class="group flex flex-col gap-2"
        >
          <div class="aspect-square overflow-hidden rounded-7 bg-surface-gray-2">
            <img
              :src="thumbnailUrl(camera.cover)"
              class="size-full object-cover transition-transform duration-300 group-hover:scale-105"
              alt=""
            />
          </div>
          <div>
            <div class="truncate text-base font-medium text-ink-gray-8">{{ camera.camera }}</div>
            <div class="text-sm text-ink-gray-5">{{ itemCount(camera.count) }}</div>
          </div>
        </router-link>
      </div>
    </section>
  </div>
</template>

<script setup lang="ts">
import { computed, defineAsyncComponent, nextTick, onActivated, onDeactivated, ref, watch } from 'vue'
import { onBeforeRouteLeave } from 'vue-router'
import { useElementSize, useIntervalFn } from '@vueuse/core'
import { Button, LoadingIndicator, shellScrollContainer, usePageMeta } from 'frappe-ui'
import LucideCompass from '~icons/lucide/compass'
import LucideUpload from '~icons/lucide/upload'
import LucidePlay from '~icons/lucide/play'

import { appPageMeta } from '@/platform/page-meta'
import { pickAndUpload } from '../data/uploads'
import { type FaceScan, type Person, getPeople, noPeopleText } from '../resources/people'
import { type Place, getExplore, getPlaces, getScanPending } from '../resources/photos'
import { unlocked } from '../vault/session'
import { thumbnailUrl } from '../resources/media'
import FaceAvatar from '../components/FaceAvatar.vue'
import LoadFailed from '../components/LoadFailed.vue'
import PhotosHeader from '../components/PhotosHeader.vue'
import { itemCount } from '../utils'

// Keep Leaflet off the navigation path, especially for libraries without places.
const PlacesMap = defineAsyncComponent(() => import('../components/PlacesMap.vue'))
const data = ref<Awaited<ReturnType<typeof getExplore>>>()
const allPlaces = ref<Place[]>()
const places = computed(() => allPlaces.value ?? data.value?.places ?? [])
const failed = ref(false)
const retrying = ref(false)
const empty = computed(
  () =>
    peopleLoaded.value &&
    data.value &&
    !people.value.length &&
    !places.value.length &&
    !data.value.things.length &&
    !data.value.cameras.length &&
    !data.value.people?.length &&
    !data.value.videos.count,
)
const namedPlaces = computed(() => places.value.filter((place) => place.place).slice(0, 16))
const people = ref<Person[]>([])
const PERSON_WIDTH = 96
const PERSON_GAP = 16
const MIN_PEOPLE = 12
const peopleRow = ref<HTMLElement>()
const { width: rowWidth } = useElementSize(peopleRow)
const shownPeople = computed(() =>
  people.value.slice(
    0,
    Math.max(MIN_PEOPLE, Math.floor((rowWidth.value + PERSON_GAP) / (PERSON_WIDTH + PERSON_GAP))),
  ),
)
const peopleLoaded = ref(false)
const scan = ref<FaceScan & { enabled?: boolean }>({})
const looking = computed(() => Boolean(scan.value.total && (scan.value.scanned ?? 0) < scan.value.total))
const poll = useIntervalFn(load, 10000, { immediate: false })
const pending = ref(0)
const active = ref(true)
onDeactivated(() => (active.value = false))
watch(
  () => active.value && (looking.value || pending.value > 0),
  (value) => (value ? poll.resume() : poll.pause()),
)

async function load() {
  retrying.value = failed.value
  const explore = getExplore()
    .then((result) => {
      data.value = result
      failed.value = false
    })
    .catch(() => (failed.value = true))
  getPlaces()
    .then((result) => (allPlaces.value = result))
    .catch(() => {})
  getScanPending()
    .then((result) => (pending.value = result))
    .catch(() => {})
  getPeople()
    .then((result) => {
      people.value = result.people
      scan.value = result
    })
    .catch(() => {})
    .finally(() => (peopleLoaded.value = true))
  await explore
  retrying.value = false
}
load()
watch(unlocked, (ready) => ready && load())

let fresh = true
let savedScroll = 0
onBeforeRouteLeave(() => {
  savedScroll = shellScrollContainer.value?.scrollTop ?? 0
})
onActivated(async () => {
  active.value = true
  if (!fresh) load()
  fresh = false
  await nextTick()
  shellScrollContainer.value?.scrollTo({ top: savedScroll })
})

usePageMeta(() => appPageMeta(__('Explore'), 'Photos'))
</script>
