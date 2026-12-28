<template>
  <PhotosHeader account :title="shared ? __('Sharing') : __('Albums')" hide-upload>
    <template #actions>
      <Dropdown v-if="list.length > 1" :options="sortOptions">
        <Button variant="ghost">
          <template #prefix><LucideArrowUpDown class="size-5 sm:size-4" /></template>
          <span class="hidden sm:inline">{{ sortLabel }}</span>
        </Button>
      </Dropdown>
      <Button v-if="!shared && (list.length || albumsStatus !== 'ready')" variant="subtle" @click="creating = true">
        <template #prefix><LucidePlus class="size-4" /></template>
        {{ __('New album') }}
      </Button>
    </template>
  </PhotosHeader>
  <section v-if="shared && allLinks.length" class="px-3 pt-4 sm:px-5">
    <h2 class="mb-2 text-base font-semibold text-ink-gray-8">{{ __('Links you shared') }}</h2>
    <div class="flex flex-col divide-y divide-outline-gray-1">
      <div v-for="link in allLinks" :key="link.name" class="flex flex-wrap items-center gap-x-3 py-2">
        <router-link
          :to="{ name: 'photos-album', params: { album: link.name } }"
          class="flex min-w-0 flex-1 basis-full items-center gap-3 sm:basis-0"
        >
          <img
            v-if="link.cover_thumb || (link.cover && !link.encrypted)"
            :src="link.cover_thumb ?? thumbnailUrl(link.cover!, link.name)"
            class="size-10 shrink-0 rounded-4 object-cover"
            alt=""
          />
          <div v-else class="size-10 shrink-0 rounded-4 bg-surface-gray-2" />
          <div class="min-w-0">
            <div class="truncate text-base text-ink-gray-8">{{ link.title }}</div>
            <div class="text-sm text-ink-gray-5">
              {{ itemCount(link.count) }} · {{ link.is_link ? __('Made {0}', [madeOn(link)]) : sharedWith(link) }}
            </div>
          </div>
        </router-link>
        <div class="flex max-sm:pl-11 sm:gap-3">
          <Button variant="ghost" @click="copyLink(link)">{{ __('Copy link') }}</Button>
          <Button variant="ghost" theme="red" @click="stopping = link">{{ __('Stop sharing') }}</Button>
        </div>
      </div>
    </div>
  </section>
  <section v-if="shared && sharedLibraries.length" class="px-3 pt-4 sm:px-5">
    <h2 class="mb-3 text-base font-semibold text-ink-gray-8">{{ __('Libraries shared with you') }}</h2>
    <div class="flex flex-wrap gap-3">
      <router-link
        v-for="library in sharedLibraries"
        :key="library.name"
        :to="{ name: 'photos-folder', params: { folder: library.name } }"
        class="flex items-center gap-3 rounded-6 border p-2 pr-4 hover:bg-surface-gray-1"
      >
        <img
          v-if="library.cover"
          :src="thumbnailUrl(library.cover)"
          class="size-10 rounded-4 object-cover"
          alt=""
        />
        <div>
          <div class="text-base font-medium text-ink-gray-8">{{ library.owner_name }}</div>
          <div class="text-sm text-ink-gray-5">
            {{ itemCount(library.count) }}
            <template v-if="library.in_timeline"> · {{ __('In your timeline') }}</template>
          </div>
        </div>
      </router-link>
    </div>
  </section>
  <LoadFailed
    v-if="albumsStatus === 'failed' || (linksFailed && !list.length)"
    :title="shared ? __('Could not load sharing') : __('Could not load albums')"
    :retrying="retrying"
    @retry="retry"
  />
  <div v-else-if="albumsStatus === 'loading'" class="flex justify-center py-24">
    <LoadingIndicator class="size-5" />
  </div>
  <template v-else>
    <div
      v-if="!list.length && !(shared && (!links || allLinks.length || sharedLibraries.length || everyone.length))"
      class="flex flex-col items-center gap-3 py-24 text-center"
    >
      <div class="flex size-14 items-center justify-center rounded-full bg-surface-gray-2">
        <component :is="shared ? LucideUsers : LucideImages" class="size-6 text-ink-gray-6" />
      </div>
      <div class="text-lg font-medium text-ink-gray-8">
        {{ shared ? __('Nothing shared yet') : __('No albums yet') }}
      </div>
      <div class="max-w-sm text-base text-ink-gray-5">
        {{
          shared
            ? __('Albums and links you share, or people share with you, show up here.')
            : __('Group photos into albums and share them.')
        }}
      </div>
      <Button v-if="!shared" class="mt-2" variant="solid" size="md" @click="creating = true">
        <template #prefix><LucidePlus class="size-4" /></template>
        {{ __('New album') }}
      </Button>
    </div>
    <section v-for="section in sections" :key="section.key">
      <button
        v-if="section.key === 'everyone'"
        class="flex w-full items-center gap-1.5 px-3 pt-4 text-left text-base font-semibold text-ink-gray-8 sm:px-5"
        :aria-expanded="showEveryone"
        @click="toggleEveryone"
      >
        <LucideChevronRight class="size-4 text-ink-gray-5 transition-transform" :class="{ 'rotate-90': showEveryone }" />
        {{ section.title }}
        <span class="font-normal text-ink-gray-5">{{ section.albums.length }}</span>
      </button>
      <h2 v-else-if="section.title" class="px-3 pt-4 text-base font-semibold text-ink-gray-8 sm:px-5">
        {{ section.title }}
      </h2>
      <div
        v-if="section.key !== 'everyone' || showEveryone"
        class="grid grid-cols-2 gap-x-4 gap-y-6 p-3 sm:grid-cols-3 sm:p-5 lg:grid-cols-4 xl:grid-cols-5"
        :class="{ 'pt-2 sm:pt-2': section.title }"
      >
        <router-link
          v-for="album in section.albums"
          :key="album.name"
          :to="{ name: 'photos-album', params: { album: album.name } }"
          class="group flex flex-col gap-2"
        >
          <div class="relative aspect-square overflow-hidden rounded-7 bg-surface-gray-2">
            <img
              v-if="album.cover_thumb || (album.cover && !album.encrypted)"
              :src="album.cover_thumb ?? thumbnailUrl(album.cover!, album.name)"
              class="size-full object-cover transition-transform duration-300 group-hover:scale-105"
              alt=""
            />
            <div v-else class="flex size-full items-center justify-center">
              <LucideImages class="size-8 text-ink-gray-4" />
            </div>
            <div
              v-if="album.shared"
              class="absolute right-2 top-2 flex size-7 items-center justify-center rounded-full bg-black/50 text-white"
            >
              <component :is="album.general === 'public' ? LucideGlobe : LucideUsers" class="size-3.5" />
            </div>
          </div>
          <div>
            <div class="truncate text-base font-medium text-ink-gray-8">{{ album.title }}</div>
            <div class="truncate text-sm text-ink-gray-5">
              {{ subtitle(section.key, album) }}
            </div>
          </div>
        </router-link>
      </div>
    </section>
  </template>
  <Dialog
    :open="Boolean(stopping)"
    :title="__('Stop sharing this link?')"
    icon="lucide-link-2-off"
    theme="red"
    size="sm"
    :actions="[
      { label: __('Keep sharing'), onClick: () => (stopping = null) },
      { label: __('Stop sharing'), variant: 'solid', theme: 'red', onClick: stopLink },
    ]"
    @update:open="(value) => !value && (stopping = null)"
  >
    <div class="text-base text-ink-gray-6">
      {{
        stopping?.is_link
          ? __('{0}, made {1}. People who have this link can no longer open it.', [
              stopping.title,
              madeOn(stopping),
            ])
          : __('{0}. People who have this link can no longer open it. The album stays in your library.', [
              stopping?.title,
            ])
      }}
    </div>
  </Dialog>
  <Dialog v-model:open="creating" :title="__('New album')" size="sm">
    <NewAlbumForm v-model="title" :busy="saving" autofocus @create="create" @existing="openExisting" />
  </Dialog>
</template>

<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import dayjs from 'dayjs'
import { released } from '../composables/useBackClose'
import { useRoute, useRouter } from 'vue-router'
import { Button, Dialog, Dropdown, LoadingIndicator, toast, usePageMeta } from 'frappe-ui'
import LucideArrowUpDown from '~icons/lucide/arrow-up-down'
import LucideChevronRight from '~icons/lucide/chevron-right'
import LucideGlobe from '~icons/lucide/globe'
import LucideImages from '~icons/lucide/images'
import LucidePlus from '~icons/lucide/plus'
import LucideUsers from '~icons/lucide/users'

import { PUBLIC, nodeGrants } from '@/apps/drive/client/grants'
import { appPageMeta } from '@/platform/page-meta'
import { readString, writeString } from '@/utils/localStorage'
import { revokeAlbumKey } from '../vault/albums'
import { checkEnrollment, enrolled, requestUnlock } from '../vault/session'
import { type Album, shareUrl, createAlbum, deleteAlbum, getShareLinks } from '../resources/albums'
import { thumbnailUrl } from '../resources/media'
import { errorText } from '../resources/drive'
import LoadFailed from '../components/LoadFailed.vue'
import NewAlbumForm from '../components/NewAlbumForm.vue'
import PhotosHeader from '../components/PhotosHeader.vue'
import { albums, albumsStatus, loadAlbums, sharedAlbums, sharedLibraries } from '../data/albums'
import { markSharingSeen } from '../data/prefs'
import { itemCount, sharedWith } from '../utils'

const props = defineProps<{ shared?: boolean }>()
const router = useRouter()
const route = useRoute()
const creating = ref(Boolean(route.query.new))
let opening = false
watch(creating, async (open) => {
  if (open || opening || !route.query.new) return
  await released()
  router.replace({ name: 'photos-albums' })
})
async function openAlbum(name: string) {
  const target = { name: 'photos-album', params: { album: name } }
  opening = true
  creating.value = false
  title.value = ''
  await released()
  await (route.query.new ? router.replace(target) : router.push(target))
  opening = false
}
const title = ref('')
const sorts = {
  recent: {
    label: __('Recent activity'),
    compare: (a: Album, b: Album) => (b.modified ?? '').localeCompare(a.modified ?? ''),
  },
  name: { label: __('Name'), compare: (a: Album, b: Album) => a.title.localeCompare(b.title) },
  newest: {
    label: __('Newest photo'),
    compare: (a: Album, b: Album) => (b.latest ?? '').localeCompare(a.latest ?? ''),
  },
}
type Sort = keyof typeof sorts
const sort = ref<Sort>(
  (readString('photos-album-sort') as Sort) in sorts ? (readString('photos-album-sort') as Sort) : 'recent',
)
const sortLabel = computed(() => sorts[sort.value].label)
const sortOptions = computed(() =>
  (Object.keys(sorts) as Sort[]).map((key) => ({
    label: sorts[key].label,
    icon: sort.value === key ? 'lucide-check' : undefined,
    onClick: () => {
      sort.value = key
      writeString('photos-album-sort', key)
    },
  })),
)
const sections = computed(() => {
  const sorted = (rows: Album[]) => [...rows].sort(sorts[sort.value].compare)
  if (!props.shared) return [{ key: 'mine', title: '', albums: sorted(albums.value) }]
  return [
    { key: 'with-you', title: __('Shared with you'), albums: sorted(sharedAlbums.value.filter((a) => a.direct)) },
    {
      key: 'by-you',
      title: __('Shared by you'),
      albums: sorted(albums.value.filter((a) => a.shared && a.general !== 'public')),
    },
    {
      key: 'everyone',
      title: __('Shared with everyone on this site'),
      albums: sorted(everyone.value),
    },
  ].filter((section) => section.albums.length)
})
const showEveryone = ref(readString('photos-sharing-everyone') === 'open')
function toggleEveryone() {
  showEveryone.value = !showEveryone.value
  writeString('photos-sharing-everyone', showEveryone.value ? 'open' : '')
}
const everyone = computed(() => (props.shared ? sharedAlbums.value.filter((a) => !a.direct) : []))
const list = computed(() =>
  sections.value.filter((section) => section.key !== 'everyone').flatMap((section) => section.albums),
)
function subtitle(section: string, album: Album) {
  if (section === 'mine') return itemCount(album.count)
  if (section !== 'by-you') return `${album.owner_name} · ${itemCount(album.count)}`
  return sharedWith(album)
}
const links = ref<Album[] | null>(null)
const allLinks = computed(() => [
  ...(links.value ?? []),
  ...albums.value.filter((album) => album.general === 'public'),
])
const linksFailed = ref(false)
async function loadLinks() {
  if (!props.shared) return
  try {
    links.value = await getShareLinks()
    linksFailed.value = false
  } catch {
    links.value ??= []
    linksFailed.value = true
  }
}
loadLinks()

async function copyLink(album: Album) {
  try {
    if (album.encrypted && !(await requestUnlock())) return
    await navigator.clipboard.writeText(await shareUrl(album.name, Boolean(album.encrypted)))
    toast.success(__('Link copied'))
  } catch {
    toast.error(__('Could not copy the link. Try again.'))
  }
}

const stopping = ref<Album | null>(null)
const madeOn = (link: Album) => dayjs(link.creation).format('D MMM YYYY')

async function stopLink() {
  const link = stopping.value
  if (!link) return
  if (link.is_link) {
    await deleteAlbum(link.name)
    links.value = (links.value ?? []).filter((each) => each.name !== link.name)
  } else {
    if (link.encrypted) {
      if (!(await requestUnlock())) return
      try {
        await revokeAlbumKey(link.name, PUBLIC)
      } catch (error) {
        return toast.error(errorText(error) || __('Could not stop this link. Try again.'))
      }
    } else await nodeGrants(String(link.node)).remove(PUBLIC)
    await loadAlbums()
  }
  stopping.value = null
  toast.success(__('Link stopped'))
}
const retrying = ref(false)
const load = () =>
  loadAlbums()
    .then(() => props.shared && markSharingSeen())
    .catch(() => {})
load()

async function retry() {
  retrying.value = true
  await Promise.all([load(), loadLinks()])
  retrying.value = false
}

const saving = ref(false)

async function create() {
  if (!title.value.trim() || saving.value) return
  saving.value = true
  let name: string
  try {
    const encrypted = enrolled.value ?? await checkEnrollment()
    if (encrypted === null) throw new Error(__('Could not check encryption status. Try again.'))
    if (encrypted && !(await requestUnlock())) return
    name = await createAlbum(title.value.trim(), [], encrypted)
  } catch (error) {
    return toast.error(errorText(error) || __('Could not create the album. Try again.'))
  } finally {
    saving.value = false
  }
  await loadAlbums()
  await openAlbum(name)
}

const openExisting = (album: Album) => openAlbum(album.name)

usePageMeta(() => appPageMeta(props.shared ? __('Sharing') : __('Albums'), 'Photos'))
</script>
