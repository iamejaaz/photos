<template>
  <SettingsHeader
    :title="__('Import from Google Photos')"
    :description="enrolled === false ? __('Bring your photos, videos, albums and favourites over from Google Photos.') : undefined"
  />
  <SettingsBody v-if="enrolled === null">
    <div v-if="checking" class="flex justify-center py-8"><LoadingIndicator class="size-5 text-ink-gray-5" /></div>
    <LoadFailed v-else :retrying="checking" @retry="check" />
  </SettingsBody>
  <SettingsBody v-else-if="enrolled">
    <ol class="list-decimal space-y-2 pl-5 text-p-base text-ink-gray-7">
      <li>
        {{ __('Export only Google Photos as zip files from Google Takeout.') }}
        <a href="https://takeout.google.com" target="_blank" rel="noopener" class="text-ink-gray-9 underline">{{ __('Open Google Takeout') }}</a>
      </li>
      <li>{{ native ? __('Unzip the files. This is easier on a computer.') : __('Unzip the files on this device.') }}</li>
      <li>{{ __('Upload the photos and videos here.') }}</li>
    </ol>
    <p class="mt-4 text-p-base text-ink-gray-5">
      {{ __('Albums, captions and dates that Google keeps in separate files are not carried over.') }}
    </p>
    <Button class="mt-4" variant="solid" @click="uploadUnzipped">
      <template #prefix><LucideUpload class="size-4" /></template>
      {{ __('Upload photos') }}
    </Button>
  </SettingsBody>
  <SettingsBody v-else>
    <GooglePicker class="border-b border-outline-gray-1 py-6" />
    <h3 class="mt-6 text-base font-semibold text-ink-gray-8">{{ __('Import a Google Takeout export') }}</h3>
    <div v-if="takeout.uploading" class="flex flex-col gap-3 pt-2">
      <div class="text-base text-ink-gray-8">
        {{ __('Uploading {0} of {1}', [Math.min(takeout.uploaded + 1, takeout.parts), takeout.parts]) }}
      </div>
      <Progress :value="percent(takeout.bytes, takeout.totalBytes)" size="sm" />
      <div class="text-sm text-ink-gray-5">{{ native ? __('Keep Photos open until the upload finishes.') : __('Keep this tab open until the upload finishes.') }}</div>
    </div>

    <div v-else-if="loading" class="flex justify-center py-8">
      <LoadingIndicator class="size-5 text-ink-gray-5" />
    </div>

    <LoadFailed v-else-if="loadFailed" :retrying="loading" @retry="load" />

    <div v-else-if="job?.status === 'Reading'" class="flex items-center gap-2 pt-2 text-base text-ink-gray-8">
      <LoadingIndicator class="size-4" />
      {{ __('Reading your export…') }}
    </div>

    <div v-else-if="job?.status === 'Ready' && job.summary" class="flex flex-col gap-6 pt-2">
      <div class="text-base text-ink-gray-7">{{ overview }}</div>

      <RadioGroup v-model="options.mode" padded>
        <Radio value="all" :label="__('Everything')" :description="everythingText" />
        <Radio value="some" :label="__('Choose albums and years')" />
      </RadioGroup>

      <div v-if="options.mode === 'some'" class="grid gap-6 sm:grid-cols-2">
        <section v-if="albums.length">
          <h3 class="mb-2 text-base font-semibold text-ink-gray-8">{{ __('Albums') }}</h3>
          <div class="flex flex-col gap-2">
            <Checkbox
              v-for="album in albums"
              :key="album.index"
              :model-value="options.albums.includes(album.index)"
              :label="`${album.title} (${album.count})`"
              @update:model-value="toggle(options.albums, album.index, !!$event)"
            />
          </div>
        </section>
        <section>
          <h3 class="mb-2 text-base font-semibold text-ink-gray-8">{{ __('Years') }}</h3>
          <div class="flex flex-col gap-2">
            <Checkbox
              v-for="year in years"
              :key="year.year"
              :model-value="options.years.includes(year.year)"
              :label="`${year.year} (${year.count})`"
              @update:model-value="toggle(options.years, year.year, !!$event)"
            />
          </div>
        </section>
      </div>

      <div class="divide-y divide-outline-gray-1">
        <SettingsRow
          v-if="archivedCount"
          :title="__('Archived photos')"
          :description="__('{0}. They stay in Archive here too.', [countItems(archivedCount)])"
        >
          <Switch v-model="options.archived" />
        </SettingsRow>
        <SettingsRow
          :title="__('Favourites')"
          :description="__('Keep the photos you starred in Google Photos.')"
        >
          <Switch v-model="options.favourites" />
        </SettingsRow>
      </div>

      <div class="flex items-center gap-2">
        <Button variant="solid" :disabled="!selectedCount" :loading="starting" @click="start">
          {{ importLabel }}
        </Button>
        <Button variant="ghost" @click="discardImport">{{ __('Cancel') }}</Button>
      </div>
    </div>

    <div v-else-if="job?.status === 'Importing'" class="flex flex-col gap-3 pt-2">
      <div class="text-base text-ink-gray-8">
        {{ job.total ? __('Importing {0} of {1}', [job.done, job.total]) : __('Starting…') }}
      </div>
      <Progress :value="percent(job.done, job.total)" size="sm" />
      <div class="text-sm text-ink-gray-5">
        {{ __('This runs on the server. You can close this and keep using Photos.') }}
      </div>
    </div>

    <div v-else-if="job?.status === 'Done'" class="flex flex-col gap-3 pt-2">
      <div class="text-base text-ink-gray-8">{{ resultText }}</div>
      <div v-if="job.result?.skipped" class="text-base text-ink-gray-5">
        {{ __('{0} were already in Photos.', [job.result.skipped]) }}
      </div>
      <div v-if="job.result?.failed" class="text-base text-ink-gray-5">
        {{ __('{0} could not be imported.', [job.result.failed]) }}
      </div>
      <div>
        <Button @click="discardImport">{{ __('Import more') }}</Button>
      </div>
    </div>

    <div v-else-if="job?.status === 'Failed'" class="flex flex-col gap-3 pt-2">
      <div class="text-base text-ink-gray-8">{{ __('This import did not finish.') }}</div>
      <ErrorMessage v-if="job.error" :message="job.error" />
      <div>
        <Button @click="discardImport">{{ __('Start again') }}</Button>
      </div>
    </div>

    <div v-else class="flex flex-col gap-4 pt-2">
      <p class="text-base text-ink-gray-7">
        {{ __('Open') }}
        <a
          href="https://takeout.google.com"
          target="_blank"
          rel="noopener"
          class="text-ink-gray-9 underline"
          >Google Takeout</a
        >
        {{ __('and export only Google Photos as zip files. Then choose all the parts here.') }}
      </p>
      <ErrorMessage v-if="takeout.error" :message="takeout.error" />
      <div>
        <Button variant="subtle" @click="pick">
          <template #prefix><LucideUpload class="size-4" /></template>
          {{ __('Choose zip files') }}
        </Button>
      </div>
    </div>
  </SettingsBody>
</template>

<script setup lang="ts">
import { computed, reactive, ref, watch } from 'vue'
import {
  Button,
  Checkbox,
  ErrorMessage,
  LoadingIndicator,
  Progress,
  Radio,
  RadioGroup,
  SettingsBody,
  SettingsHeader,
  SettingsRow,
  Switch,
} from 'frappe-ui'
import LucideUpload from '~icons/lucide/upload'

import type { ImportOptions } from '../../resources/takeout'
import GooglePicker from './GooglePicker.vue'
import LoadFailed from '../LoadFailed.vue'
import { discardImport, loadImport, runImport, startTakeout, takeout } from '../../data/imports'
import { checkEnrollment, enrolled } from '../../vault/session'
import { settings } from '../../data/dialogs'
import { chooseFiles, pickAndUpload } from '../../data/uploads'

const job = computed(() => takeout.job)
const items = computed(() => job.value?.summary?.items ?? [])
const options = reactive<ImportOptions>({
  mode: 'all',
  albums: [],
  years: [],
  archived: true,
  favourites: true,
})
const starting = ref(false)
const native = Boolean(import.meta.env.VITE_NATIVE)

const checking = ref(false)
async function check() {
  checking.value = true
  await checkEnrollment()
  checking.value = false
}
if (enrolled.value === null) check()

const loading = ref(false)
const loadFailed = ref(false)
async function load() {
  loading.value = true
  try {
    await loadImport()
    loadFailed.value = false
  } catch {
    loadFailed.value = true
  } finally {
    loading.value = false
  }
}
watch(enrolled, (enabled) => {
  const settled = ['Ready', 'Done', 'Failed'].includes(takeout.job?.status ?? '')
  if (enabled === false && !settled && !takeout.uploading) load()
}, { immediate: true })
watch(
  () => job.value?.name,
  () => Object.assign(options, { mode: 'all', albums: [], years: [], archived: true, favourites: true }),
)

const percent = (value: number, total: number) => (total ? Math.round((value / total) * 100) : 0)
const countItems = (count: number) => (count === 1 ? __('1 item') : __('{0} items', [count]))

const albums = computed(() =>
  (job.value?.summary?.albums ?? []).map((title, index) => ({
    title,
    index,
    count: items.value.filter(([albumIndexes]) => albumIndexes.includes(index)).length,
  })),
)
const years = computed(() => {
  const counts = new Map<number, number>()
  items.value.forEach(([, year]) => counts.set(year, (counts.get(year) ?? 0) + 1))
  return [...counts].sort((a, b) => b[0] - a[0]).map(([year, count]) => ({ year, count }))
})
const archivedCount = computed(() => items.value.filter(([, , archived]) => archived).length)

const selectedItems = computed(() =>
  items.value.filter(([albumIndexes, year, archived]) => {
    if (archived && !options.archived) return false
    if (options.mode === 'all') return true
    return albumIndexes.some((index) => options.albums.includes(index)) || options.years.includes(year)
  }),
)
const selectedCount = computed(() => selectedItems.value.filter(([, , , , existing]) => !existing).length)

const overview = computed(() => {
  const videos = items.value.filter(([, , , video]) => video).length
  const photos = items.value.length - videos
  const already = items.value.filter(([, , , , existing]) => existing).length
  const first = years.value[years.value.length - 1]?.year
  const last = years.value[0]?.year
  const range = first === last ? String(first ?? '') : `${first}–${last}`
  const counts = [photos === 1 ? __('1 photo') : __('{0} photos', [photos])]
  if (videos) counts.push(videos === 1 ? __('1 video') : __('{0} videos', [videos]))
  let text = __('{0} from {1}.', [counts.join(__(' and ')), range])
  if (already) text += ' ' + __('{0} are already in Photos and will be skipped.', [already])
  return text
})
const everythingText = computed(() => {
  const count = albums.value.length
  const all = countItems(items.value.length)
  return count === 1 ? __('{0} and 1 album', [all]) : __('{0} and {1} albums', [all, count])
})
const importLabel = computed(() => {
  if (selectedCount.value) return __('Import {0}', [countItems(selectedCount.value)])
  return selectedItems.value.length ? __('Already in Photos') : __('Choose what to import')
})
const resultText = computed(() => {
  const result = job.value?.result
  const imported = countItems(result?.imported ?? 0)
  if (!result?.albums) return __('Imported {0}.', [imported])
  return result.albums === 1
    ? __('Imported {0} and 1 album.', [imported])
    : __('Imported {0} and {1} albums.', [imported, result.albums])
})

function toggle(list: number[], value: number, on: boolean) {
  const index = list.indexOf(value)
  if (on && index === -1) list.push(value)
  if (!on && index !== -1) list.splice(index, 1)
}

async function start() {
  starting.value = true
  try {
    await runImport({ ...options, albums: [...options.albums], years: [...options.years] })
  } finally {
    starting.value = false
  }
}

function uploadUnzipped() {
  settings.open = false
  pickAndUpload()
}

function pick() {
  chooseFiles('.zip,application/zip', startTakeout)
}
</script>
