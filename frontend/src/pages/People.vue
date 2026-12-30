<template>
  <PhotosHeader :title="__('People')" hide-upload :offer-unlock="people.length > 0">
    <template #actions>
      <Button v-if="data?.enabled && data.people.length" variant="ghost" @click="showHidden = !showHidden">
        {{ showHidden ? __('Hide hidden people') : __('Show hidden people') }}
      </Button>
    </template>
  </PhotosHeader>
  <div v-if="(!data && !failed) || waiting" class="flex justify-center py-24"><LoadingIndicator class="size-5" /></div>
  <LoadFailed v-else-if="failed" :title="__('Could not load people')" :retrying="retrying" @retry="retry" />
  <div v-if="data && !data.enabled && !waiting && !locked" class="flex flex-col items-center gap-3 py-24 text-center">
    <div class="text-lg font-medium text-ink-gray-8">{{ __('People is off') }}</div>
    <div v-if="settings.data" class="max-w-sm text-base text-ink-gray-5">
      {{
        settings.data.can_manage
          ? __('Turn it on to group photos and videos by the faces in them.')
          : __('Ask an administrator to turn on People in Photos settings.')
      }}
    </div>
    <Button v-if="settings.data?.can_manage" variant="solid" @click="openSettings('features')">
      {{ __('Open settings') }}
    </Button>
  </div>
  <div
    v-if="suggestion && data?.enabled"
    class="mx-3 mt-3 flex flex-col items-center gap-3 rounded-8 bg-surface-gray-2 p-4 sm:mx-5 sm:mt-5 sm:flex-row sm:gap-5"
  >
    <div class="flex items-center gap-2">
      <FaceAvatar :face="suggestion.first.cover_face" :thumb="suggestion.first.cover_thumb" class="size-16" />
      <FaceAvatar :face="suggestion.second.cover_face" :thumb="suggestion.second.cover_thumb" class="size-16" />
    </div>
    <div class="flex-1 text-center sm:text-left">
      <div class="text-base font-semibold text-ink-gray-9">{{ __('Same person?') }}</div>
      <div class="text-sm text-ink-gray-6">
        {{ __('If yes, their photos are put together.') }}
      </div>
    </div>
    <div class="flex gap-2">
      <Button :loading="answering" @click="answer(false)">{{ __('Different people') }}</Button>
      <Button variant="solid" :loading="answering" @click="answer(true)">{{ __('Same person') }}</Button>
    </div>
  </div>
  <div
    v-if="canFind && (faceScan.running || !data?.started)"
    class="mx-3 mt-3 flex items-center gap-4 rounded-8 bg-surface-gray-2 p-4 sm:mx-5 sm:mt-5"
    role="status"
  >
    <div class="flex-1 text-base text-ink-gray-8">
      {{
        faceScan.running
          ? __('Looking for faces: {0} of {1} photos checked', [faceScan.done, faceScan.total])
          : onComputer
            ? __('Find the people in your encrypted photos. It runs on this computer, and the first time downloads 260 MB.')
            : __('To find the people in your encrypted photos, open Photos on a computer and go to People.')
      }}
    </div>
    <LoadingIndicator v-if="faceScan.running" class="size-4 text-ink-gray-5" />
    <Button v-else-if="onComputer" variant="solid" :loading="starting" @click="findPeople">{{ __('Find people') }}</Button>
  </div>
  <div
    v-if="data?.enabled && people.length"
    class="grid grid-cols-[repeat(auto-fill,minmax(6.5rem,1fr))] gap-x-3 gap-y-5 p-3 sm:p-5"
  >
    <router-link
      v-for="person in shownPeople"
      :key="person.name"
      :to="personLink(person)"
      class="group flex flex-col items-center gap-2 text-center"
      :class="{ 'opacity-50': person.hidden }"
    >
      <FaceAvatar
        :face="person.cover_face"
        :thumb="person.cover_thumb"
        class="size-20 transition-transform duration-300 group-hover:scale-105 sm:size-24"
      />
      <div
        class="w-full truncate text-base font-medium"
        :class="person.person_name ? 'text-ink-gray-8' : 'text-ink-gray-5'"
      >
        {{ person.person_name || __('Add a name') }}
      </div>
      <div class="-mt-1.5 text-sm text-ink-gray-5">{{ itemCount(person.face_count) }}</div>
    </router-link>
  </div>
  <div ref="sentinel" class="h-px" />
  <div v-if="data && locked" class="flex flex-col items-center justify-center gap-3 px-6 py-24 text-center">
    <div class="flex size-14 items-center justify-center rounded-full bg-surface-gray-2">
      <LucideLock class="size-6 text-ink-gray-6" />
    </div>
    <div class="text-lg font-medium text-ink-gray-8">{{ __('Your photos are locked on this device') }}</div>
    <Button class="mt-2" variant="solid" size="md" @click="requestUnlock()">
      {{ __('Unlock photos') }}
    </Button>
  </div>
  <div
    v-if="data?.enabled && !people.length && !waiting && !locked"
    class="flex flex-col items-center justify-center gap-3 px-6 py-24 text-center"
  >
    <div class="flex size-14 items-center justify-center rounded-full bg-surface-gray-2">
      <LucideUsersRound class="size-6 text-ink-gray-6" />
    </div>
    <div class="text-lg font-medium text-ink-gray-8">
      {{ stalled ? __('This is taking longer than usual') : scanning ? __('Looking for faces') : __('No people yet') }}
    </div>
    <div class="max-w-sm text-base text-ink-gray-5">
      {{
        scanning
          ? __('{0} of {1} photos checked', [data.scanned ?? 0, data.total ?? 0])
          : noPeopleText(data)
      }}
    </div>
    <Button v-if="stalled" class="mt-2" size="md" :loading="rescanning" @click="tryAgain">
      {{ __('Try again') }}
    </Button>
    <LoadingIndicator v-else-if="scanning" class="mt-2 size-5 text-ink-gray-5" />
    <Button v-else-if="data.total === 0" variant="solid" size="md" class="mt-2" @click="pickAndUpload()">
      <template #prefix><LucideUpload class="size-4" /></template>
      {{ __('Upload photos') }}
    </Button>
  </div>
</template>

<script setup lang="ts">
import { computed, nextTick, ref, watch } from 'vue'
import { useIntersectionObserver, useIntervalFn } from '@vueuse/core'
import { Button, LoadingIndicator, toast, usePageMeta } from 'frappe-ui'
import LucideLock from '~icons/lucide/lock'
import LucideUpload from '~icons/lucide/upload'
import LucideUsersRound from '~icons/lucide/users-round'

import { appPageMeta } from '@/platform/page-meta'
import {
  type FaceScan,
  type Person,
  getPeople,
  personLink,
  mergePeople,
  mergeSuggestions,
  noPeopleText,
  notSamePeople,
  rescanPeople,
} from '../resources/people'
import { localVersion } from '../resources/photos'
import { faceScan, startFaces } from '../vault/faces'
import { enrolled, requestUnlock, settling, unlocked } from '../vault/session'
import FaceAvatar from '../components/FaceAvatar.vue'
import LoadFailed from '../components/LoadFailed.vue'
import PhotosHeader from '../components/PhotosHeader.vue'
import { openSettings, settings } from '../data/dialogs'
import { itemCount } from '../utils'
import { mergedToast } from '../data/actions'
import { pickAndUpload } from '../data/uploads'

const data = ref<FaceScan & { enabled: boolean; people: Person[] }>()
const showHidden = ref(false)
const PAGE = 60
const limit = ref(PAGE)
const sentinel = ref<HTMLElement | null>(null)
const people = computed(() => (data.value?.people ?? []).filter((person) => showHidden.value || !person.hidden))
const refreshing = ref(false)
const waiting = computed(() => (settling.value || refreshing.value) && !people.value.length)
const locked = computed(
  () => enrolled.value === true && !unlocked.value && !settling.value && !people.value.length,
)
const shownPeople = computed(() => people.value.slice(0, limit.value))
useIntersectionObserver(
  sentinel,
  ([entry]) => {
    if (entry?.isIntersecting && limit.value < people.value.length) limit.value += PAGE
  },
  { rootMargin: '600px' },
)
watch(limit, async () => {
  await nextTick()
  const box = sentinel.value?.getBoundingClientRect()
  if (box && box.top < window.innerHeight + 600 && limit.value < people.value.length)
    limit.value += PAGE
})
watch(showHidden, () => (limit.value = PAGE))
const onComputer = !import.meta.env.VITE_NATIVE && window.matchMedia('(min-width: 768px)').matches
const canFind = computed(() => unlocked.value && Boolean(data.value?.scan_on))
const starting = ref(false)
async function findPeople() {
  starting.value = true
  try {
    await startFaces()
    await load()
  } catch {
    toast.error(__('Could not start. Try again.'))
  } finally {
    starting.value = false
  }
}
const suggestions = ref<Awaited<ReturnType<typeof mergeSuggestions>>>([])
const suggestion = computed(() => suggestions.value[0])
const answering = ref(false)

const failed = ref(false)
const retrying = ref(false)
const unchanged = ref(0)
const rescanning = ref(false)
const scanning = computed(() => (data.value?.scanned ?? 0) < (data.value?.total ?? 0))
const stalled = computed(() => scanning.value && unchanged.value >= 6)
const poll = useIntervalFn(
  async () => {
    const before = data.value?.scanned
    await load()
    unchanged.value = data.value?.scanned === before ? unchanged.value + 1 : 0
  },
  () => (stalled.value ? 30000 : 10000),
  { immediate: false },
)
watch(scanning, (value) => (value ? poll.resume() : poll.pause()))

async function tryAgain() {
  rescanning.value = true
  try {
    await rescanPeople()
    const left = (data.value?.total ?? 0) - (data.value?.scanned ?? 0)
    toast.success(left === 1 ? __('Checking 1 photo again') : __('Checking {0} photos again', [left]))
    unchanged.value = 0
    await load()
  } catch {
    toast.error(__('Could not start the scan again'))
  } finally {
    rescanning.value = false
  }
}

watch(unlocked, async (ready) => {
  if (!ready) return
  refreshing.value = true
  await load()
  refreshing.value = false
})

async function load() {
  try {
    data.value = await getPeople(true)
    failed.value = false
  } catch {
    if (data.value) toast.error(__('Could not load people'))
    else failed.value = true
    return
  }
  suggestions.value = data.value.enabled ? await mergeSuggestions().catch(() => []) : []
}
watch([() => settings.data?.people, () => settings.data?.status, localVersion], load, { immediate: true })

async function retry() {
  retrying.value = true
  await load()
  retrying.value = false
}

async function answer(same: boolean) {
  const pair = suggestion.value
  if (!pair) return
  answering.value = true
  try {
    if (same) {
      const keepSecond =
        Boolean(pair.second.person_name) !== Boolean(pair.first.person_name)
          ? Boolean(pair.second.person_name)
          : pair.second.face_count > pair.first.face_count
      const [target, source] = keepSecond ? [pair.second, pair.first] : [pair.first, pair.second]
      const { undo } = await mergePeople(target.name, [source.name])
      mergedToast(undo, load)
    } else await notSamePeople(pair.first.name, pair.second.name)
    await load()
  } finally {
    answering.value = false
  }
}

usePageMeta(() => appPageMeta(__('People'), 'Photos'))
</script>
