<template>
  <PhotosHeader v-model:query="query" :title="headerTitle" :searchable="!filtered" hide-upload>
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
      :placeholder="__('Search people, places, things, dates')"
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
  <SearchSuggestions v-if="!filtered" :filter="query.trim()" :compact="hasQuery" />
  <p v-if="hasQuery && pending" class="px-3 pt-4 text-base text-ink-gray-5 sm:px-5">
    {{
      pending === 1
        ? __('Still looking at 1 photo, more results may show up.')
        : __('Still looking at {0} photos, more results may show up.', [pending])
    }}
  </p>
  <PhotoGrid
    v-if="hasQuery"
    :handle="handle"
    dense
    :empty-icon="LucideSearchX"
    :empty-title="libraryEmpty ? __('Nothing to search yet') : __('No results')"
    :empty-text="
      libraryEmpty
        ? __('Photos and videos you add can be searched here.')
        : __('Try other words, a person, a place, a month like October or a year like 2025.')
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
import { computed, onMounted, ref, watch } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { refDebounced, useIntervalFn, useMediaQuery } from '@vueuse/core'
import { Button, TextInput, usePageMeta } from 'frappe-ui'
import LucideSearch from '~icons/lucide/search'
import LucideSearchX from '~icons/lucide/search-x'
import LucideUpload from '~icons/lucide/upload'

import { appPageMeta } from '@/platform/page-meta'
import ClearSearch from '../components/ClearSearch.vue'
import PhotoGrid from '../components/PhotoGrid.vue'
import PhotosHeader from '../components/PhotosHeader.vue'
import SearchSuggestions from '../components/SearchSuggestions.vue'
import { createFeed } from '../data/feed'
import { rememberSearch } from '../data/search'
import { pickAndUpload } from '../data/uploads'
import { lightbox } from '../data/viewer'
import { getMonths, getScanPending } from '../resources/photos'
import { itemCount } from '../utils'

const route = useRoute()
const router = useRouter()
const MIN_LETTERS = 2
const phone = useMediaQuery('(max-width: 639px)')
const params = computed(() => ({
  thing: route.query.thing || undefined,
  search: route.query.q || undefined,
  camera: route.query.camera || undefined,
  place: route.query.place || undefined,
}))
const hasQuery = computed(() => Object.values(params.value).some(Boolean))
const filtered = computed(() => Boolean(params.value.thing || params.value.camera || params.value.place))
const routeText = computed(() => String(route.query.q || ''))
const query = ref(String(route.query.q || history.state?.typed || ''))
const typed = refDebounced(query, 300)
const handle = createFeed('timeline', params.value)
const libraryEmpty = ref(false)
getMonths()
  .then((months) => (libraryEmpty.value = !months.length))
  .catch(() => {})
const count = computed(() => {
  const { rows, hasNext, total } = handle.feed
  if (!hasQuery.value || !rows.length) return ''
  if (!hasNext) return itemCount(rows.length)
  return total ? itemCount(total) : __('{0}+ items', [rows.length])
})
const pending = ref(0)
async function checkPending() {
  const before = pending.value
  pending.value = await getScanPending().catch(() => 0)
  if (pending.value < before && hasQuery.value) handle.refresh()
}
const poll = useIntervalFn(checkPending, 10000, { immediate: false })
watch(pending, (value) => (value ? poll.resume() : poll.pause()))
checkPending()
watch(params, (value) => {
  handle.feed.params = value
  if (hasQuery.value) handle.reload()
  checkPending()
})
watch(typed, (value) => {
  const term = value.trim().length < MIN_LETTERS ? '' : value.trim()
  if (term !== routeText.value) router.replace({ name: 'photos-search', query: term ? { q: term } : {} })
})
watch(
  () => route.query,
  (current) => {
    if (current.q || Object.keys(current).length) query.value = String(current.q || '')
  },
)
watch(
  () => lightbox.open,
  (open) => open && rememberSearch(routeText.value),
)

const title = computed(() => {
  const { camera, place, thing, search } = params.value
  if (camera) return __('Taken with {0}', [String(camera)])
  if (place) return String(place)
  if (thing) return String(thing)
  if (search) return __('Results for “{0}”', [String(search)])
  return __('Search')
})
const headerTitle = computed(() => (phone.value && params.value.search ? __('Search') : title.value))

const form = ref<HTMLFormElement>()
onMounted(() => !query.value && form.value?.querySelector('input')?.focus())

function search() {
  if (document.activeElement instanceof HTMLElement) document.activeElement.blur()
  const term = query.value.trim()
  if (!term) return
  rememberSearch(term)
  router.replace({ name: 'photos-search', query: { q: term } })
}

usePageMeta(() => appPageMeta(title.value, 'Photos'))
</script>
