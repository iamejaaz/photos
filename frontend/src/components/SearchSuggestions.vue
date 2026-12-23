<template>
  <div
    v-if="!filter || matches"
    class="flex flex-col px-3 sm:px-5"
    :class="compact ? 'gap-4 pt-4' : 'gap-7 py-5'"
  >
    <section v-if="shownRecent.length">
      <div class="mb-2 flex items-center justify-between">
        <h2 class="text-base font-semibold text-ink-gray-8">{{ __('Recent searches') }}</h2>
        <Button variant="ghost" size="sm" @click="clearRecent">{{ __('Clear') }}</Button>
      </div>
      <div class="flex flex-wrap gap-2">
        <router-link
          v-for="term in shownRecent"
          :key="term"
          :to="{ name: 'photos-search', query: { q: term } }"
          class="flex items-center gap-1.5 rounded-full bg-surface-gray-2 px-3 py-1.5 text-base text-ink-gray-8 max-sm:py-3"
        >
          <LucideHistory class="size-4 text-ink-gray-5" />
          {{ term }}
        </router-link>
      </div>
    </section>

    <section v-if="shownPeople.length">
      <h2 class="mb-3 text-base font-semibold text-ink-gray-8">{{ __('People') }}</h2>
      <div class="-mx-1 flex gap-3 overflow-x-auto px-1 pb-1">
        <router-link
          v-for="person in shownPeople"
          :key="person.name"
          :to="{ name: 'photos-person', params: { person: person.name } }"
          class="flex w-16 shrink-0 flex-col items-center gap-1.5"
        >
          <FaceAvatar :face="person.cover_face" class="size-16" />
          <span class="w-full truncate text-center text-sm text-ink-gray-7">{{ person.person_name }}</span>
        </router-link>
      </div>
    </section>

    <section v-if="shownPlaces.length">
      <h2 class="mb-3 text-base font-semibold text-ink-gray-8">{{ __('Places') }}</h2>
      <div class="flex flex-wrap gap-2">
        <router-link
          v-for="place in shownPlaces"
          :key="place.place!"
          :to="{ name: 'photos-search', query: { place: place.place } }"
          class="flex items-center gap-1.5 rounded-full bg-surface-gray-2 px-3 py-1.5 text-base text-ink-gray-8 max-sm:py-3"
        >
          <LucideMapPin class="size-4 text-ink-gray-5" />
          {{ place.place }}
        </router-link>
      </div>
    </section>

    <section v-if="shownThings.length">
      <h2 class="mb-3 text-base font-semibold text-ink-gray-8">{{ __('Things') }}</h2>
      <div class="flex flex-wrap gap-2">
        <router-link
          v-for="thing in shownThings"
          :key="thing.thing"
          :to="{ name: 'photos-search', query: { thing: thing.thing } }"
          class="rounded-full bg-surface-gray-2 px-3 py-1.5 text-base text-ink-gray-8 max-sm:py-3"
        >
          {{ __(thing.thing) }}
        </router-link>
      </div>
    </section>

    <div v-if="!filter && status === 'loading'" class="flex justify-center py-8">
      <LoadingIndicator class="size-5 text-ink-gray-5" />
    </div>
    <LoadFailed
      v-else-if="!filter && status === 'failed'"
      :title="__('Couldn\'t load suggestions')"
      :retrying="retrying"
      @retry="load"
    />
    <div
      v-else-if="!filter && !recent.length && !people.length && !places.length && !explore?.things.length"
      class="flex flex-col items-center gap-2 py-20 text-center"
    >
      <div class="text-lg font-medium text-ink-gray-8">{{ __('Search your photos') }}</div>
      <div class="max-w-sm text-base text-ink-gray-5">
        {{
          enrolled === false
            ? __('Try a person, a place like Paris, a year, or describe the photo, like dog on the beach.')
            : __('Try a file name, a month like August 2022, or a type like video.')
        }}
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'
import { Button, LoadingIndicator } from 'frappe-ui'
import LucideHistory from '~icons/lucide/history'
import LucideMapPin from '~icons/lucide/map-pin'

import { type Person, getPeople } from '../resources/people'
import { getExplore } from '../resources/photos'
import { clearRecentSearches, recentSearches } from '../data/search'
import { enrolled } from '../vault/session'
import FaceAvatar from './FaceAvatar.vue'
import LoadFailed from './LoadFailed.vue'

const recent = recentSearches
const people = ref<Person[]>([])
const explore = ref<Awaited<ReturnType<typeof getExplore>> | null>(null)
const places = computed(() => (explore.value?.places ?? []).filter((place) => place.place))
const status = ref<'loading' | 'failed' | 'ready'>('loading')
const retrying = ref(false)

const props = defineProps<{ filter?: string; compact?: boolean }>()
const matching = <T,>(items: T[], text: (item: T) => string) => {
  const term = props.filter?.toLowerCase()
  return term ? items.filter((item) => text(item).toLowerCase().includes(term)) : items
}
const shownRecent = computed(() => (props.compact ? [] : matching(recent.value, (term) => term)))
const shownPeople = computed(() => matching(people.value, (person) => person.person_name || ''))
const shownPlaces = computed(() => matching(places.value, (place) => place.place || '').slice(0, 10))
const shownThings = computed(() => matching(explore.value?.things ?? [], (thing) => __(thing.thing)).slice(0, 12))
const matches = computed(
  () => shownRecent.value.length + shownPeople.value.length + shownPlaces.value.length + shownThings.value.length,
)

const clearRecent = () => clearRecentSearches()

async function load() {
  if (status.value === 'failed') retrying.value = true
  const [peopleResult, exploreResult] = await Promise.allSettled([getPeople(), getExplore()])
  if (peopleResult.status === 'fulfilled')
    people.value = peopleResult.value.people.filter((person) => person.person_name).slice(0, 20)
  if (exploreResult.status === 'fulfilled') explore.value = exploreResult.value
  retrying.value = false
  status.value = peopleResult.status === 'rejected' || exploreResult.status === 'rejected' ? 'failed' : 'ready'
}

onMounted(load)
</script>
