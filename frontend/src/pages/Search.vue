<template>
  <PhotosHeader v-model:query="query" :title="title" searchable hide-upload />
  <form class="px-3 pt-3 sm:hidden" @submit.prevent="search">
    <TextInput
      v-model="query"
      autocapitalize="off"
      autocorrect="off"
      :placeholder="__('Search people, places, things, dates')"
      autofocus
    >
      <template #prefix><LucideSearch class="size-4 text-ink-gray-5" /></template>
    </TextInput>
  </form>
  <SearchSuggestions v-if="!routeQuery || live" :filter="query.trim()" />
  <PhotoGrid
    v-if="hasQuery"
    :handle="handle"
    :empty-icon="LucideSearchX"
    :empty-title="__('No results')"
    :empty-text="__('Try other words, a person, a place, a month like October or a year like 2025.')"
  />
</template>

<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { refDebounced } from '@vueuse/core'
import { TextInput, usePageMeta } from 'frappe-ui'
import LucideSearch from '~icons/lucide/search'
import LucideSearchX from '~icons/lucide/search-x'

import { appPageMeta } from '@/platform/page-meta'
import PhotoGrid from '../components/PhotoGrid.vue'
import PhotosHeader from '../components/PhotosHeader.vue'
import SearchSuggestions from '../components/SearchSuggestions.vue'
import { createFeed } from '../data/feed'
import { rememberSearch } from '../data/search'

const route = useRoute()
const router = useRouter()
const params = {
  thing: route.query.thing || undefined,
  search: route.query.q || undefined,
  camera: route.query.camera || undefined,
  place: route.query.place || undefined,
}
const routeQuery = Object.values(params).some(Boolean)
const query = ref(String(route.query.q || history.state?.typed || ''))
const typed = refDebounced(query, 300)
const live = computed(() => {
  const term = typed.value.trim()
  return term && term !== String(route.query.q || '') ? term : ''
})
const hasQuery = computed(() => routeQuery || Boolean(live.value))
const handle = createFeed('timeline', live.value ? { search: live.value } : params)
watch(live, (term) => {
  handle.feed.params = term ? { search: term } : params
  if (hasQuery.value) handle.reload()
})
watch(query, (value) => {
  if (!value.trim() && route.query.q) router.replace({ name: 'photos-search' })
})
if (params.search) rememberSearch(String(params.search))

const title = computed(() => {
  if (live.value) return __('Results for “{0}”', [live.value])
  if (params.camera) return __('Taken with {0}', [String(params.camera)])
  if (params.place) return String(params.place)
  if (params.thing) return String(params.thing)
  if (params.search) return __('Results for “{0}”', [String(params.search)])
  return __('Search')
})

function search() {
  if (query.value.trim()) router.push({ name: 'photos-search', query: { q: query.value.trim() } })
}

usePageMeta(() => appPageMeta(title.value, 'Photos'))
</script>
