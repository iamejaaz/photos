<template>
  <PhotosHeader
    v-model:query="query"
    :title="headerTitle"
    :searchable="!filtered"
    hide-upload
    :offer-unlock="hasQuery && handle.feed.rows.length > 0"
  >
    <template #title>
      <h1 class="truncate text-lg font-semibold text-ink-gray-9">{{ headerTitle }}</h1>
      <span v-if="count" class="shrink-0 text-base text-ink-gray-5">{{ count }}</span>
    </template>
  </PhotosHeader>
  <form v-if="!filtered" ref="form" class="px-3 pt-3 sm:hidden" @submit.prevent="search">
    <TextInput
      v-model="query"
      autocapitalize="off"
      autocorrect="off"
      :placeholder="enrolled === false ? __('Search people, places, things, dates') : __('Search names, dates, types')"
      enterkeyhint="search"
      @keydown.esc="query = ''"
    >
      <template #prefix><LucideSearch class="size-4 text-ink-gray-5" /></template>
      <template v-if="query" #suffix><ClearSearch @click="query = ''" /></template>
    </TextInput>
  </form>
  <p v-if="query.trim().length === 1" class="px-3 pt-4 text-base text-ink-gray-5 sm:px-5">
    {{ __('Type one more letter to search.') }}
  </p>
  <SearchSuggestions v-if="!filtered && (!query || enrolled === false)" :filter="query.trim()" :compact="hasQuery" />
  <p v-if="hasQuery && pending" class="px-3 pt-4 text-base text-ink-gray-5 sm:px-5">
    {{
      pending === 1
        ? __('Still looking at 1 photo, more results may show up.')
        : __('Still looking at {0} photos, more results may show up.', [pending])
    }}
  </p>
  <div
    v-if="searchingOlder"
    class="flex items-center gap-2 px-3 pt-4 text-base text-ink-gray-6 sm:px-5"
    role="status"
  >
    <LoadingIndicator class="size-4" />
    {{ __('Looking at older photos: {0} checked', [handle.feed.nextStart]) }}
  </div>
  <PhotoGrid
    v-if="hasQuery && (!searchingOlder || handle.feed.rows.length)"
    :handle="handle"
    dense
    :empty-icon="LucideSearchX"
    :empty-title="libraryEmpty ? __('Nothing to search yet') : __('No results')"
    :empty-text="
      libraryEmpty
        ? __('Photos and videos you add can be searched here.')
        : enrolled === false
        ? __('Try a person, a place, a thing or a year.')
        : __('Try a file name, a year or a file type.')
    "
  >
    <template v-if="libraryEmpty" #empty-action>
      <Button variant="solid" size="md" class="mt-2" @click="pickAndUpload()">
        <template #prefix><LucideUpload class="size-4" /></template>
        {{ __('Upload photos') }}
      </Button>
    </template>
  </PhotoGrid>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { useRoute } from 'vue-router'
import { refDebounced, useDocumentVisibility, useIntervalFn, useMediaQuery } from '@vueuse/core'
import { Button, LoadingIndicator, TextInput, usePageMeta } from 'frappe-ui'
import LucideSearch from '~icons/lucide/search'
import LucideSearchX from '~icons/lucide/search-x'
import LucideUpload from '~icons/lucide/upload'

import { appPageMeta } from '@/platform/page-meta'
import ClearSearch from '../components/ClearSearch.vue'
import PhotoGrid from '../components/PhotoGrid.vue'
import PhotosHeader from '../components/PhotosHeader.vue'
import SearchSuggestions from '../components/SearchSuggestions.vue'
import { enrolled } from '../vault/session'
import { createFeed } from '../data/feed'

import { pickAndUpload } from '../data/uploads'
import { getMonths, getScanPending, localVersion } from '../resources/photos'
import { itemCount } from '../utils'

const route = useRoute()

const MIN_LETTERS = 2
const phone = useMediaQuery('(max-width: 639px)')
const query = ref(String(route.query.q || history.state?.typed || ''))
const typed = refDebounced(query, 350)
const params = computed(() => ({
  thing: route.query.thing || undefined,
  search: typed.value.trim().length >= MIN_LETTERS ? typed.value.trim() : undefined,
  camera: route.query.camera || undefined,
  place: route.query.place || undefined,
  person: route.query.person || undefined,
}))
const hasQuery = computed(() => Object.values(params.value).some(Boolean))
const filtered = computed(() => Boolean(params.value.thing || params.value.camera || params.value.place || params.value.person))
const handle = createFeed('timeline', params.value)
const libraryEmpty = ref(false)
getMonths()
  .then((months) => (libraryEmpty.value = !months.length))
  .catch(() => {})
const count = computed(() => {
  const { rows, hasNext, total } = handle.feed
  if (!hasQuery.value || !rows.length) return ''
  if (!hasNext && !handle.feed.searchPaused) return itemCount(rows.length)
  return total ? itemCount(total) : __('{0}+ items', [rows.length])
})
const OLDER_PAUSE_MS = 1000
const visibility = useDocumentVisibility()
const searchingOlder = computed(() => Boolean(hasQuery.value && handle.feed.searchPaused && !handle.feed.error))
watch(
  () =>
    searchingOlder.value &&
    !handle.feed.loading &&
    visibility.value === 'visible' &&
    query.value.trim() === params.value.search,
  (ready, _, onCleanup) => {
    if (!ready) return
    const timer = setTimeout(() => handle.retryMore(), OLDER_PAUSE_MS)
    onCleanup(() => clearTimeout(timer))
  },
)
const pending = ref(0)
let scanRequest = 0
async function checkPending() {
  const request = ++scanRequest
  const before = pending.value
  const count = await getScanPending().catch(() => 0)
  if (request !== scanRequest || (before && (handle.feed.loading || searchingOlder.value))) return
  pending.value = count
  if (pending.value < before && hasQuery.value) handle.refresh()
}
const poll = useIntervalFn(checkPending, 10000, { immediate: false })
watch(localVersion, () => filtered.value && handle.refresh())
watch(pending, (value) => (value ? poll.resume() : poll.pause()))
checkPending()
onBeforeUnmount(() => {
  scanRequest++
  handle.cancel()
})
watch(() => JSON.stringify(params.value), () => {
  handle.feed.params = params.value
  if (hasQuery.value) handle.reload()
  else handle.cancel()
})
watch(typed, (value) => history.replaceState({ ...history.state, typed: value }, ''))
watch(() => route.query.q, q => { query.value = String(q || '') })

const title = computed(() => {
  const { camera, place, thing, search, person } = params.value
  if (person) return String(route.query.title || __('Person'))
  if (camera) return __('Taken with {0}', [String(camera)])
  if (place) return String(place)
  if (thing) return String(thing)
  if (search) return __('Search results')
  return __('Search')
})
const headerTitle = computed(() => (phone.value && params.value.search ? __('Search') : title.value))

const form = ref<HTMLFormElement>()
onMounted(() => !query.value && form.value?.querySelector('input')?.focus())

function search() {
  if (document.activeElement instanceof HTMLElement) document.activeElement.blur()
}

usePageMeta(() => appPageMeta(title.value, 'Photos'))
</script>
