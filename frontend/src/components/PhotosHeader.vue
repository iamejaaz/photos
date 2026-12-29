<template>
  <PageHeader v-if="active" class="relative">
    <div v-if="selection.size" class="flex w-full items-center justify-between gap-2">
      <div class="flex min-w-0 items-center gap-2">
        <Button variant="ghost" :size="phone ? 'lg' : 'md'" :aria-label="__('Clear selection')" @click="clearSelection">
          <template #icon><LucideX :class="phone ? 'size-5' : 'size-4'" /></template>
        </Button>
        <span class="text-base font-medium text-ink-gray-8">{{ __('{0} selected', [selection.size]) }}</span>
        <span v-if="!actions.length && mode === 'album'" class="truncate text-sm text-ink-gray-5">
          {{ __('Downloads are off') }}
        </span>
      </div>
      <div v-if="!phone" class="flex items-center gap-1">
        <Tooltip v-for="action in inlineActions" :key="action.label" :text="action.label">
          <Button
            variant="ghost"
            size="md"
            :aria-label="action.label"
            :loading="busy === action.label"
            :disabled="busy !== null"
            @click="run(action)"
          >
            <template #icon><component :is="action.icon" class="size-4" /></template>
          </Button>
        </Tooltip>
        <Dropdown v-if="moreActions.length" :options="moreActions">
          <Button
            variant="ghost"
            size="md"
            :aria-label="__('More')"
            :loading="busy !== null && moreActions.some((each) => each.label === busy)"
            :disabled="busy !== null"
          >
            <template #icon><LucideEllipsis class="size-4" /></template>
          </Button>
        </Dropdown>
      </div>
    </div>
    <template v-else>
      <div class="flex min-w-0 items-center gap-2">
        <Button
          v-if="!isTab && (loggedIn || route.name !== 'photos-album')"
          class="-ml-2 shrink-0"
          :class="{ 'sm:hidden': !showsOnDesktop }"
          variant="ghost"
          :size="phone ? 'lg' : 'sm'"
          :aria-label="__('Back')"
          @click="goBack"
        >
          <template #icon><LucideArrowLeft class="size-5" /></template>
        </Button>
        <slot name="title">
          <h1 class="truncate text-lg font-semibold text-ink-gray-9">{{ title }}</h1>
        </slot>
      </div>
      <div class="ml-3 flex items-center gap-2">
        <form
          v-if="searchable"
          ref="searchForm"
          class="hidden sm:block"
          data-photos-search
          @submit.prevent="openSearch"
        >
          <TextInput
            v-model="query"
            size="md"
            class="w-72"
            autocapitalize="off"
            autocorrect="off"
            :placeholder="enrolled === false ? __('Search people, places, things, dates') : __('Search names, dates, types')"
            @keydown.esc="query = ''"
            @click="openSearch"
          >
            <template #prefix><LucideSearch class="size-4 text-ink-gray-5" /></template>
            <template v-if="query" #suffix><ClearSearch @click="query = ''" /></template>
          </TextInput>
        </form>
        <Button
          v-if="searchable && $route.name !== 'photos-search'"
          class="sm:hidden"
          variant="ghost"
          :size="phone ? 'lg' : 'sm'"
          :aria-label="__('Search')"
          :route="{ name: 'photos-search' }"
        >
          <template #icon><LucideSearch :class="phone ? 'size-5' : 'size-4'" /></template>
        </Button>
        <slot name="actions" />
        <template v-if="!hideUpload">
          <Button
            class="sm:hidden"
            variant="ghost"
            :size="phone ? 'lg' : 'sm'"
            :aria-label="__('Upload')"
            @click="pickFiles"
          >
            <template #icon><LucideUpload :class="phone ? 'size-5' : 'size-4'" /></template>
          </Button>
          <Button class="max-sm:hidden" variant="subtle" size="md" @click="pickFiles">
            <template #prefix><LucideUpload class="size-4" /></template>
            {{ __('Upload') }}
          </Button>
        </template>
        <button
          v-if="account && loggedIn"
          class="tap-target ml-1 rounded-full sm:hidden"
          :aria-label="__('Account')"
          @click="accountSheet.open = true"
        >
          <Avatar :size="phone ? '2xl' : 'lg'" :image="avatarImage" :label="fullName || __('Account')" />
        </button>
      </div>
    </template>
    <div
      v-if="upload.active"
      class="absolute bottom-0 left-0 h-0.5 bg-surface-gray-7 transition-all"
      :style="{ width: `${(upload.bytes / Math.max(upload.totalBytes, 1)) * 100}%` }"
    />
  </PageHeader>
  <Teleport to="body">
    <div
      v-if="phone && selection.size && actions.length"
      class="fixed inset-x-0 bottom-0 z-30 flex justify-around border-t border-outline-gray-1 bg-surface-base px-2 pb-[calc(0.5rem+var(--inset-bottom,0px))] pt-2"
    >
      <button
        v-for="action in barActions"
        :key="action.label"
        class="flex min-w-[4.5rem] flex-1 flex-col items-center gap-1 rounded-6 px-1 py-2 text-xs text-ink-gray-8 active:bg-surface-gray-2 disabled:opacity-50"
        :disabled="busy !== null"
        @click="run(action)"
      >
        <LoadingIndicator v-if="busy === action.label" class="size-6" />
        <component :is="action.icon" v-else class="size-6 text-ink-gray-7" />
        <span class="line-clamp-2 w-full text-center leading-tight">
          {{ PHONE_LABELS[action.label] ?? action.label }}
        </span>
      </button>
      <button
        v-if="sheetActions.length"
        class="flex min-w-[4.5rem] flex-1 flex-col items-center gap-1 rounded-6 px-1 py-2 text-xs text-ink-gray-8 active:bg-surface-gray-2 disabled:opacity-50"
        :disabled="busy !== null"
        @click="sheetOpen = true"
      >
        <LoadingIndicator v-if="sheetActions.some((each) => each.label === busy)" class="size-6" />
        <LucideEllipsis v-else class="size-6 text-ink-gray-7" />
        <span class="line-clamp-2 w-full text-center leading-tight">{{ __('More') }}</span>
      </button>
    </div>
    <ActionSheet
      v-model:open="sheetOpen"
      :options="sheetActions.map((action) => ({ label: action.label, icon: action.icon, onClick: () => run(action) }))"
    />
  </Teleport>
  <Dialog
    v-model:open="confirmDelete"
    :title="__('Delete forever?')"
    :message="__('This cannot be undone.')"
    icon="lucide-trash-2"
    theme="red"
    size="sm"
    :actions="[
      { label: __('Cancel'), onClick: () => (confirmDelete = false) },
      { label: __('Delete forever'), variant: 'solid', theme: 'red', onClick: deleteSelected },
    ]"
  />
  <div v-if="loggedIn && (account ? !hideUnlock : offerUnlock && enrolled && !unlocked && !settling)" class="flex flex-col"><UnlockBar /></div>
</template>

<script setup lang="ts">
import UnlockBar from '../vault/UnlockBar.vue'
import { type Component, computed, onActivated, onDeactivated, onMounted, ref, watch } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { useMediaQuery } from '@vueuse/core'
import { Avatar, Button, Dialog, Dropdown, LoadingIndicator, PageHeader, TextInput, Tooltip, toast } from 'frappe-ui'
import LucideArchive from '~icons/lucide/archive'
import LucideArrowLeft from '~icons/lucide/arrow-left'
import LucideArchiveRestore from '~icons/lucide/archive-restore'
import LucideCalendarClock from '~icons/lucide/calendar-clock'
import LucideClapperboard from '~icons/lucide/clapperboard'
import LucideDownload from '~icons/lucide/download'
import LucideEllipsis from '~icons/lucide/ellipsis'
import LucideEye from '~icons/lucide/eye'
import LucideEyeOff from '~icons/lucide/eye-off'
import LucideImageDown from '~icons/lucide/image-down'
import LucideImageMinus from '~icons/lucide/image-minus'
import LucideImagePlay from '~icons/lucide/image-play'
import LucideImagePlus from '~icons/lucide/image-plus'
import LucideImageUp from '~icons/lucide/image-up'
import LucideLayoutGrid from '~icons/lucide/layout-grid'
import LucideMapPin from '~icons/lucide/map-pin'
import LucideRotateCcw from '~icons/lucide/rotate-ccw'
import LucideSearch from '~icons/lucide/search'
import LucideShare2 from '~icons/lucide/share-2'
import LucideStar from '~icons/lucide/star'
import LucideTrash2 from '~icons/lucide/trash-2'
import LucideUpload from '~icons/lucide/upload'
import LucideUserX from '~icons/lucide/user-x'
import LucideX from '~icons/lucide/x'

import { fullName, imageURL, useSessionStore } from '@/boot/session'
import ActionSheet from './ActionSheet.vue'
import ClearSearch from './ClearSearch.vue'
import { type Album } from '../resources/albums'
import { type Photo, getPhotoRow, isVideo, saveToLibrary } from '../resources/photos'
import { createAnimation } from '../resources/edit'
import { activeFeed, createStaticFeed } from '../data/feed'
import {
  archive,
  download,
  downloadLabel,
  hide,
  removeForever,
  restore,
  toggleFavourite,
  trash,
} from '../data/actions'
import { clearSelection, selection } from '../data/selection'
import { enrolled, settling, unlocked } from '../vault/session'
import { accountSheet, editMetadata, makeCollage, openShare, makeMovie } from '../data/dialogs'
import { mediaUrl } from '../resources/media'
import { notifyUploaded, pickAndUpload, upload } from '../data/uploads'
import { openLightbox } from '../data/viewer'
import { pickAlbumFor } from '../data/albums'
import { errorText } from '../resources/drive'
import { openRows } from '../vault/media'

type Mode = 'library' | 'album' | 'archive' | 'trash' | 'person' | 'hidden'
interface Action {
  label: string
  icon: Component
  keepSelection?: boolean
  more?: boolean
  requiresPlaintext?: boolean
  light?: boolean
  run: (names: string[]) => unknown
}

const props = withDefaults(
  defineProps<{
    title?: string
    mode?: Mode
    album?: Album
    hideUpload?: boolean
    hideUnlock?: boolean
    offerUnlock?: boolean
    searchable?: boolean
    account?: boolean
  }>(),
  { mode: 'library' },
)
const emit = defineEmits<{
  'remove-from-album': [files: string[]]
  'set-cover': [file: string]
  'remove-from-person': [files: string[]]
}>()

const route = useRoute()
const router = useRouter()

const running = new Set<string>()
const once =
  (key: string, run: (names: string[]) => Promise<unknown>) =>
  async (names: string[]) => {
    if (running.has(key)) return
    running.add(key)
    try {
      await run(names)
    } finally {
      running.delete(key)
    }
  }

const TABS = new Set(['photos-home', 'photos-explore', 'photos-sharing', 'photos-library'])
const isTab = computed(() => TABS.has(String(route.name)))
const DETAILS = new Set(['photos-search', 'photos-person', 'photos-album', 'photos-folder', 'photos-large-files'])
const isDetail = computed(() => DETAILS.has(String(route.name)))

function goBack() {
  if (window.history.state?.back) return router.back()
  const { thing, place, camera } = route.query
  const desktop = window.matchMedia('(min-width: 768px)').matches
  if (route.name === 'photos-search' && (thing || place || camera)) router.push({ name: 'photos-explore' })
  else router.push({ name: desktop ? 'photos-home' : 'photos-library' })
}
const query = defineModel<string>('query', { default: '' })
function openSearch() {
  if (route.name === 'photos-search') return
  router
    .push({ name: 'photos-search', state: { typed: query.value, focused: true } })
    .then(() => (query.value = ''))
}
watch(query, (value) => value.trim() && openSearch())
const searchForm = ref<HTMLFormElement>()
onMounted(() => history.state?.focused && searchForm.value?.querySelector('input')?.focus())
const confirmDelete = ref(false)
const loggedIn = computed(() => useSessionStore().isLoggedIn)

const BREADCRUMB_PAGES = new Set(['photos-person', 'photos-album', 'photos-folder'])
const hasBreadcrumb = computed(
  () => BREADCRUMB_PAGES.has(String(route.name)) && (route.name !== 'photos-album' || loggedIn.value),
)
const showsOnDesktop = computed(() => isDetail.value && !hasBreadcrumb.value)
const rowFor = (name: string) => (activeFeed.value?.feed.rows ?? []).find((row) => row.name === name) as Photo
const selected = () => (activeFeed.value?.feed.rows ?? []).filter((row) => selection.has(row.name))
const writable = () =>
  selected()
    .filter((row) => row.write)
    .map((row) => row.name)

const selectionActions = computed<Action[]>(() => {
  const encrypted = selected().some((row) => row.encrypted)
  const addToAlbum: Action = {
    label: __('Add to album'),
    icon: LucideImagePlus,
    more: !phone.value,
    keepSelection: true,
    run: (names) => pickAlbumFor(names, false, encrypted),
  }
  const save: Action = { label: downloadLabel(), icon: LucideDownload, run: () => download(selected()) }
  const share: Action = {
    label: __('Share'),
    icon: LucideShare2,
    keepSelection: true,
    run: (names) => {
      const row = rowFor(names[0])
      openShare(names.filter((name) => rowFor(name)?.write !== 0), encrypted, names.length === 1 && !!row && isVideo(row))
    },
  }
  const favourite: Action = {
    light: true,
    label: __('Favourite'),
    icon: LucideStar,
    more: !phone.value,
    run: () => toggleFavourite(selected(), undefined, true),
  }
  const toTrash: Action = { label: __('Move to trash'), icon: LucideTrash2, light: true, run: () => trash(writable()) }
  const movie: Action = {
    label: __('Create movie'),
    requiresPlaintext: true,
    icon: LucideClapperboard,
    keepSelection: true,
    more: true,
    run: (names) =>
      makeMovie(
        names.filter((name) => !isVideo(rowFor(name))),
        props.album?.name,
      ),
  }

  if (props.mode === 'trash')
    return [
      { label: __('Restore'), icon: LucideRotateCcw, run: restore },
      {
        label: __('Delete forever'),
        icon: LucideTrash2,
        keepSelection: true,
        run: () => (confirmDelete.value = true),
      },
    ]
  if (encrypted && props.mode !== 'album' && props.mode !== 'hidden' && props.mode !== 'archive') {
    const allEncrypted = selected().length === selection.size && selected().every((row) => row.encrypted)
    const tidy: Action[] = [
      { label: __('Hide'), icon: LucideEyeOff, more: true, light: true, run: () => hide(writable()) },
      { label: __('Archive'), icon: LucideArchive, more: true, light: true, run: (names) => archive(names) },
    ]
    if (unlocked.value)
      tidy.unshift(
        { label: __('Edit date'), icon: LucideCalendarClock, keepSelection: true, more: true, run: () => editMetadata('date', writable()) },
        { label: __('Edit location'), icon: LucideMapPin, keepSelection: true, more: true, run: () => editMetadata('location', writable()) },
      )
    return allEncrypted ? [share, favourite, addToAlbum, save, ...tidy, toTrash] : [save, favourite, ...tidy, toTrash]
  }
  if (props.mode === 'person')
    return [
      share,
      favourite,
      addToAlbum,
      save,
      {
        label: __('Not this person'),
        icon: LucideUserX,
        run: (names) => emit('remove-from-person', names),
      },
      movie,
      toTrash,
    ]
  if (props.mode === 'hidden')
    return [{ label: __('Unhide'), icon: LucideEye, run: (names) => hide(names, false) }, save, toTrash]
  if (props.mode === 'archive')
    return [
      { label: __('Unarchive'), icon: LucideArchiveRestore, run: (names) => archive(names, false) },
      save,
      toTrash,
    ]
  if (props.mode === 'album') {
    const canDownload = props.album?.access?.download !== 0
    if (encrypted || props.album?.encrypted) {
      const actions: Action[] = canDownload ? [save] : []
      const remove = {
        label: __('Remove from album'),
        icon: LucideImageMinus,
        run: (names: string[]) => emit('remove-from-album', names),
      }
      if (props.album?.access?.owner) actions.push(addToAlbum, remove)
      else if (selected().length === selection.size && selected().every((row) => row.mine)) actions.push(remove)
      return actions
    }
    const list: Action[] = loggedIn.value
      ? [addToAlbum, ...(canDownload ? [save, movie] : [])]
      : canDownload
        ? [save]
        : []
    if (loggedIn.value && canDownload && !props.album?.access?.owner)
      list.push({
        label: __('Save to your photos'),
        requiresPlaintext: true,
        icon: LucideImageDown,
        run: once('save-to-library', async (names) => {
          const saved = await saveToLibrary(names, props.album?.name)
          toast.success(
            saved.length === 1
              ? __('Saved to your photos')
              : __('{0} items saved to your photos', [saved.length]),
          )
        }),
      })
    if (props.album?.access?.write) {
      list.push({
        label: __('Remove from album'),
        icon: LucideImageMinus,
        run: (names) => emit('remove-from-album', names),
      })
      if (selection.size === 1)
        list.push({
          label: __('Use as album cover'),
          icon: LucideImageUp,
          run: ([name]) => emit('set-cover', name),
        })
    } else if (loggedIn.value && selected().length === selection.size && selected().every((row) => row.mine))
      list.push({
        label: __('Remove from album'),
        icon: LucideImageMinus,
        run: (names) => emit('remove-from-album', names),
      })
    return list
  }
  return [
    share,
    favourite,
    addToAlbum,
    save,
    movie,
    {
      label: __('Create animation'),
      requiresPlaintext: true,
      icon: LucideImagePlay,
      more: true,
      run: once('animation', async (names) => {
        const photos = names.filter((name) => !isVideo(rowFor(name)))
        if (photos.length < 2) return toast.warning(__('Pick at least two photos for an animation'))
        try {
          const created = await createAnimation(photos.slice(0, 50), props.album?.name)
          notifyUploaded()
          toast.success(__('Animation saved to your photos'), {
            duration: 8000,
            action: {
              label: __('View'),
              onClick: async () => {
                const row = await getPhotoRow(created)
                if (row) openLightbox(createStaticFeed([row]), row.name)
              },
            },
          })
        } catch (error) {
          toast.error(errorText(error) || __('Could not create the animation'))
        }
      }),
    },
    {
      label: __('Create collage'),
      icon: LucideLayoutGrid,
      keepSelection: true,
      more: true,
      run: (names) => makeCollage(names.filter((name) => !isVideo(rowFor(name)))),
    },
    {
      label: __('Edit date'),
      icon: LucideCalendarClock,
      keepSelection: true,
      more: true,
      run: () => editMetadata('date', writable()),
    },
    {
      label: __('Edit location'),
      icon: LucideMapPin,
      keepSelection: true,
      more: true,
      run: () => editMetadata('location', writable()),
    },
    {
      label: __('Hide'),
      icon: LucideEyeOff,
      light: true,
      more: true,
      run: () => hide(writable()),
    },
    { label: __('Archive'), icon: LucideArchive, more: true, light: true, run: (names) => archive(names) },
    toTrash,
  ]
})

const actions = computed(() =>
  selectionActions.value.filter((action) => !action.requiresPlaintext || enrolled.value === false),
)
const inlineActions = computed(() => actions.value.filter((action) => !action.more))
const moreActions = computed(() =>
  actions.value
    .filter((action) => action.more)
    .map((action) => ({ label: action.label, icon: action.icon, onClick: () => run(action) })),
)

const busy = ref<string | null>(null)
const phone = useMediaQuery('(max-width: 639px)')
const sheetOpen = ref(false)
const PHONE_BAR = 4
const PHONE_LABELS: Record<string, string> = {
  [__('Move to trash')]: __('Trash'),
  [__('Create movie')]: __('Movie'),
  [__('Use as album cover')]: __('Cover'),
  [__('Save to your photos')]: __('Save'),
  [__('Save to phone')]: __('Download'),
}
const PHONE_FIRST = [__('Share'), downloadLabel(), __('Favourite'), __('Move to trash')]
const PHONE_SHEET = __('Add to album')
const phoneOrder = computed(() =>
  [...actions.value].sort((a, b) => {
    const rank = (action: Action) =>
      action.label === PHONE_SHEET ? 100 : (PHONE_FIRST.indexOf(action.label) + 1 || 99) + (action.more ? 100 : 0)
    return rank(a) - rank(b)
  }),
)
const barActions = computed(() =>
  phoneOrder.value.length <= PHONE_BAR + 1 ? phoneOrder.value : phoneOrder.value.slice(0, PHONE_BAR),
)
const sheetActions = computed(() => phoneOrder.value.slice(barActions.value.length))

async function run(action: Action) {
  if (busy.value) return
  busy.value = action.label
  try {
    if (!action.light) await openRows(selected())
    if ((await action.run([...selection])) === false) return
  } catch (error) {
    toast.error(errorText(error))
    return
  } finally {
    busy.value = null
  }
  if (!action.keepSelection) clearSelection()
}

async function deleteSelected() {
  confirmDelete.value = false
  if ((await removeForever([...selection])) === false) return
  clearSelection()
}

const pickFiles = () => pickAndUpload(props.album?.name)

const active = ref(true)
onActivated(() => (active.value = true))
onDeactivated(() => (active.value = false))

const avatarImage = computed(() => (imageURL.value ? mediaUrl(imageURL.value) : undefined))
</script>
