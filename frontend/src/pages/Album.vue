<template>
  <PhotosHeader
    v-if="loggedIn || (!error && !gate)"
    mode="album"
    :album="album ?? undefined"
    hide-upload
    @remove-from-album="removeItems"
    @set-cover="useAsCover"
  >
    <template #title>
      <template v-if="loggedIn && album">
        <router-link
          :to="{ name: album?.access?.owner ? 'photos-albums' : 'photos-sharing' }"
          class="hidden text-lg font-semibold text-ink-gray-5 hover:text-ink-gray-8 sm:inline"
        >
          {{ album?.access?.owner ? __('Albums') : __('Sharing') }}
        </router-link>
        <LucideChevronRight class="hidden size-4 shrink-0 text-ink-gray-4 sm:block" />
      </template>
      <h1 ref="titleEl" class="truncate text-lg font-semibold text-ink-gray-9">{{ album?.title }}</h1>
      <span v-if="album && !album.access?.owner" class="hidden truncate text-sm text-ink-gray-5 sm:inline">
        {{ __('by {0}', [album.owner_name]) }}
      </span>
      <span v-if="album?.auto_people_names?.length && !album.people_unconfirmed" class="hidden truncate text-sm text-ink-gray-5 sm:inline">
        {{ __('Adds {0} automatically', [album.auto_people_names.join(', ')]) }}
      </span>
    </template>
    <template #actions>
      <Button
        v-if="canAdd && (handle.feed.rows.length || !handle.feed.loaded)"
        :variant="phone ? 'ghost' : found || !handle.feed.rows.length ? 'subtle' : 'solid'"
        :aria-label="__('Add photos')"
        @click="adding = true"
      >
        <template #[iconSlot]><LucideImagePlus class="size-5 sm:size-4" /></template>
        <template v-if="!phone">{{ __('Add photos') }}</template>
      </Button>
      <Button
        v-if="album?.access?.upload && !album.access.write && canUpload"
        :variant="phone ? 'ghost' : found ? 'subtle' : 'solid'"
        :loading="contributing"
        :aria-label="__('Add photos')"
        @click="contribute"
      >
        <template #[iconSlot]><LucideImagePlus class="size-5 sm:size-4" /></template>
        <template v-if="!phone">{{ __('Add photos') }}</template>
      </Button>
      <Button
        v-if="album?.find_me && (album.me || canUpload) && !album.access?.owner && handle.feed.rows.length && !found && !single"
        variant="subtle"
        :loading="finding"
        @click="startFindMe"
      >
        <template #prefix><LucideScanFace class="size-4" /></template>
        {{ __('Find me') }}
      </Button>
      <input
        ref="selfieInput"
        type="file"
        accept="image/*"
        capture="user"
        class="hidden"
        @change="onSelfie"
      />
      <SelfieCamera v-model:open="camera" :hint="loggedIn" @taken="search" />
      <Button v-if="visitorDownload" variant="subtle" @click="downloadAll">
        <template #prefix><LucideDownload class="size-4" /></template>
        {{ __('Download album') }}
      </Button>
      <Button
        v-if="album?.access?.share"
        :variant="phone ? 'ghost' : 'subtle'"
        :aria-label="__('Share')"
        @click="sharing = true"
      >
        <template #[iconSlot]><LucideShare2 class="size-5 sm:size-4" /></template>
        <template v-if="!phone">{{ __('Share') }}</template>
      </Button>
      <Button
        v-if="album && !single"
        class="max-sm:hidden"
        variant="ghost"
        :aria-label="__('Activity')"
        :class="{ 'bg-surface-gray-3': showActivity }"
        @click="showActivity = !showActivity"
      >
        <template #icon><LucideMessageCircle class="size-4" /></template>
      </Button>
      <Button
        v-if="album && handle.feed.rows.length && !single"
        class="max-sm:hidden"
        variant="ghost"
        :aria-label="__('Slideshow')"
        @click="slideshow"
      >
        <template #icon><LucidePlay class="size-4" /></template>
      </Button>
      <Button v-if="menu.length && phone" variant="ghost" :aria-label="__('Album options')" @click="menuOpen = true">
        <template #icon><LucideEllipsis class="size-5" /></template>
      </Button>
      <Dropdown v-else-if="menu.length" :options="menu">
        <Button variant="ghost" :aria-label="__('Album options')">
          <template #icon><LucideEllipsis class="size-4" /></template>
        </Button>
      </Dropdown>
    </template>
  </PhotosHeader>

  <div v-if="wall" class="mx-auto flex max-w-sm flex-col items-center gap-3 px-6 py-24 text-center">
    <div class="flex size-14 items-center justify-center rounded-full bg-surface-gray-2">
      <component :is="wall.icon" class="size-6 text-ink-gray-6" />
    </div>
    <div class="text-lg font-medium text-ink-gray-8">{{ wall.title }}</div>
    <div v-if="wall.text" class="text-base text-ink-gray-5">{{ wall.text }}</div>
    <form v-if="gate === 'locked'" class="flex w-full max-w-xs flex-col gap-3" @submit.prevent="unlock">
      <Password v-model="password" class="w-full" :aria-label="__('Password')" autofocus />
      <ErrorMessage :message="passwordError" />
      <Button variant="solid" class="w-full" type="submit" :loading="unlocking">{{ __('Open album') }}</Button>
    </form>
    <Button v-else-if="gate === 'vault'" variant="solid" size="md" class="mt-2" @click="requestUnlock()">
      {{ __('Unlock photos') }}
    </Button>
    <Button v-else-if="loggedIn && wall.route" variant="subtle" size="md" class="mt-2" :route="{ name: wall.route }">
      {{ wall.action }}
    </Button>
  </div>
  <LoadFailed v-else-if="failed" :title="__('Could not load this album')" :hint="limited ? __('Too many attempts. Try again in a few minutes.') : ''" :retrying="retrying" @retry="retry" />
  <div v-else-if="!album" class="flex justify-center py-24"><LoadingIndicator class="size-5" /></div>
  <div v-else class="flex min-h-full">
    <div class="min-w-0 flex-1">
      <p v-if="album.description" class="whitespace-pre-line px-4 pt-3 text-base text-ink-gray-7 sm:px-5">{{ album.description }}</p>
      <div v-if="titleClipped" class="px-4 pt-3 text-lg font-semibold text-ink-gray-9 sm:px-5">
        {{ album.title }}
      </div>
      <div
        v-if="(album.count || sharedLabel) && !found"
        class="flex flex-wrap items-center gap-x-1.5 px-4 pt-3 text-base text-ink-gray-5 sm:px-5"
      >
        <span v-if="album.count">{{ albumSpan }}</span>
        <span v-if="!album.access?.owner && album.owner_name" class="sm:hidden">
          · {{ __('by {0}', [album.owner_name]) }}
        </span>
        <span v-if="album.count && sharedLabel">·</span>
        <button
          v-if="sharedLabel"
          class="flex items-center gap-1 hover:text-ink-gray-8"
          :aria-label="__('Shared: {0}. Open sharing', [sharedLabel])"
          @click="sharing = true"
        >
          <component :is="album.general === 'public' ? LucideGlobe : LucideUsers" class="size-3.5" />
          {{ sharedLabel }}
        </button>
      </div>
      <div v-if="album.people_unconfirmed && !found" class="flex flex-wrap items-center gap-2 px-4 pt-3 sm:px-5">
        <span class="min-w-0 flex-1 basis-full text-base text-ink-gray-8 sm:basis-0">
          {{ __('Keep adding photos of {0} to this album?', [album.auto_people_names!.join(', ')]) }}
        </span>
        <Button variant="solid" :loading="savingRule" @click="saveRule(true)">{{ __('Keep adding') }}</Button>
        <Button variant="subtle" :disabled="savingRule" @click="saveRule(false)">{{ __('Stop') }}</Button>
      </div>
      <div v-if="found" class="flex flex-wrap items-center gap-2 px-4 py-3 sm:px-5">
        <span class="min-w-0 flex-1 basis-full text-base font-medium text-ink-gray-8 sm:basis-0">
          {{ foundLabel }}
        </span>
        <Button v-if="foundByFace && canUpload" variant="ghost" @click="takeSelfie">{{ __('Not you? Take a selfie') }}</Button>
        <Button v-if="album?.access?.download" variant="solid" @click="downloadFound">
          {{ native ? __('Save to phone') : __('Download') }}
        </Button>
        <Button variant="subtle" @click="showAll">{{ __('Show all') }}</Button>
      </div>
      <PhotoGrid
        :handle="handle"
        :no-select="noSelect"
        :empty-icon="LucideImagePlus"
        :empty-title="__('This album is empty')"
        :empty-text="canAdd ? __('Pick photos from your library to fill it.') : ''"
      >
        <template v-if="canAdd" #empty-action>
          <Button class="mt-2" variant="solid" size="md" @click="adding = true">
            <template #prefix><LucideImagePlus class="size-4" /></template>
            {{ __('Add photos') }}
          </Button>
        </template>
      </PhotoGrid>
    </div>
    <ActivityPanel
      v-if="showActivity"
      class="md:sticky md:top-0 md:h-[calc(100vh-3rem)]"
      :album="album.name"
      :can-moderate="Boolean(album.access?.owner)"
      @close="showActivity = false"
      @open-photo="openPhoto"
      @changed="handle.reload()"
    />
  </div>

  <ActionSheet v-model:open="menuOpen" :options="menu" />
  <ShareAlbumDialog v-if="album" v-model="sharing" :album="album" @changed="refresh" />
  <AutoPeopleDialog
    v-if="album?.access?.owner && !album.encrypted"
    v-model="autoPeople"
    :album="album"
    @saved="(handle.reload(), refresh())"
  />
  <Dialog
    v-model:open="askingName"
    :title="__('Add your photos')"
    size="sm"
    :actions="[{ label: __('Continue'), variant: 'solid', onClick: pickContributions }]"
  >
    <div class="flex flex-col gap-2">
      <div class="text-base text-ink-gray-6">{{ __('Your name is shown next to the photos you add.') }}</div>
      <TextInput v-model="guestName" :placeholder="__('Your name')" @keydown.enter="pickContributions" />
    </div>
  </Dialog>
  <AddPhotosDialog v-if="album" :key="album.name" v-model="adding" :album="album" @added="(handle.reload(), refresh())" />
  <Dialog
    v-model:open="renaming"
    :title="__('Rename album')"
    size="sm"
    :actions="[{ label: __('Save'), variant: 'solid', disabled: !title.trim(), onClick: saveTitle }]"
  >
    <TextInput v-model="title" autofocus @keydown.enter="saveTitle" />
  </Dialog>
  <Dialog
    v-model:open="deleting"
    :title="__('Delete album?')"
    icon="lucide-trash-2"
    theme="red"
    size="sm"
    :actions="[
      { label: __('Cancel'), onClick: () => (deleting = false) },
      { label: __('Delete'), variant: 'solid', theme: 'red', onClick: remove },
    ]"
  >
    <div class="flex flex-col gap-3">
      <div v-if="deleteNote" class="text-base text-ink-gray-6">{{ deleteNote }}</div>
      <Checkbox v-if="album?.count && !album.encrypted" v-model="trashPhotos" :label="__('Also move photos you added to trash')" />
    </div>
  </Dialog>
  <Dialog
    v-model:open="leaving"
    :title="__('Leave this album?')"
    size="sm"
    :actions="[
      { label: __('Cancel'), onClick: () => (leaving = false) },
      { label: __('Leave'), variant: 'solid', theme: 'red', onClick: leave },
    ]"
  >
    <div class="text-base text-ink-gray-6">
      {{
        __('{0} leaves your Sharing page. Only {1} can add you back.', [album?.title, album?.owner_name])
      }}
    </div>
  </Dialog>
</template>

<script setup lang="ts">
import { errorText } from '../resources/drive'
import { type Component, computed, onBeforeUnmount, ref, watch } from 'vue'
import dayjs from 'dayjs'
import { useRouter } from 'vue-router'
import { useElementSize, useMediaQuery } from '@vueuse/core'
import {
  Button,
  Checkbox,
  Dialog,
  Dropdown,
  ErrorMessage,
  LoadingIndicator,
  Password,
  TextInput,
  toast,
  usePageMeta,
} from 'frappe-ui'
import LucideLink2Off from '~icons/lucide/link-2-off'
import LucideLock from '~icons/lucide/lock'
import LucideChevronRight from '~icons/lucide/chevron-right'
import LucideDownload from '~icons/lucide/download'
import LucideEllipsis from '~icons/lucide/ellipsis'
import LucideGlobe from '~icons/lucide/globe'
import LucideImagePlus from '~icons/lucide/image-plus'
import LucideLogOut from '~icons/lucide/log-out'
import LucideMessageCircle from '~icons/lucide/message-circle'
import LucidePencil from '~icons/lucide/pencil'
import LucidePlay from '~icons/lucide/play'
import LucideShare2 from '~icons/lucide/share-2'
import LucideScanFace from '~icons/lucide/scan-face'
import LucideTrash2 from '~icons/lucide/trash-2'
import LucideUsers from '~icons/lucide/users'
import LucideUsersRound from '~icons/lucide/users-round'

import { useSessionStore } from '@/boot/session'
import { appPageMeta } from '@/platform/page-meta'
import { readString, writeString } from '@/utils/localStorage'
import {
  ALBUM_PHOTOS,
  type Album,
  type AlbumGate,
  addToAlbum,
  albumGate,
  collectUpload,
  findMe,
  getAlbum,
  getAlbumFiles,
  leaveAlbum,
  removeFromAlbum,
  renameAlbum,
  setCover,
  unlockAlbum,
} from '../resources/albums'
import { type Photo } from '../resources/photos'
import { exportAlbum } from '../resources/export'
import ActionSheet, { type SheetOption } from '../components/ActionSheet.vue'
import ActivityPanel from '../components/ActivityPanel.vue'
import SelfieCamera from '../components/SelfieCamera.vue'
import AddPhotosDialog from '../components/AddPhotosDialog.vue'
import AutoPeopleDialog from '../components/AutoPeopleDialog.vue'
import LoadFailed from '../components/LoadFailed.vue'
import PhotoGrid from '../components/PhotoGrid.vue'
import PhotosHeader from '../components/PhotosHeader.vue'
import ShareAlbumDialog from '../components/ShareAlbumDialog.vue'
import { clearSelection } from '../data/selection'
import { createFeed } from '../data/feed'
import { download } from '../data/actions'
import { deleteAlbumWithUndo, loadAlbums, sharedAlbums } from '../data/albums'
import { renewAlbumKeys, confirmPeopleRule, openAlbum, peopleRule, readAlbumDetails, renameEncryptedAlbum, ruleConfirmed, stopPeopleRule } from '../vault/albums'
import { useAlbumKey } from '../vault/media'
import { currentKey, enrolled, requestUnlock, unlocked } from '../vault/session'
import { MEDIA_TYPES, chooseFiles, onUploaded } from '../data/uploads'
import { albumActions, lightbox, openLightbox } from '../data/viewer'
import { startExport } from '../data/imports'
import { itemCount, sharedWith } from '../utils'

const props = defineProps<{ album: string }>()
const native = Boolean(import.meta.env.VITE_NATIVE)
const router = useRouter()
const loggedIn = computed(() => useSessionStore().isLoggedIn)

const handle = createFeed(ALBUM_PHOTOS, { album: props.album })
const album = ref<Album | null>(null)
const error = ref('')
const sharing = ref(false)
const adding = ref(false)
const renaming = ref(false)
const deleting = ref(false)
const leaving = ref(false)
const trashPhotos = ref(false)
const deleteNote = computed(() =>
  [
    album.value?.shared && __('People you shared it with lose access.'),
    album.value?.encrypted && album.value.count && __('The photos stay in your library.'),
  ]
    .filter(Boolean)
    .join(' '),
)
const title = ref('')
const showActivity = ref(false)
const selfieInput = ref<HTMLInputElement>()
const finding = ref(false)
const found = ref<string[] | null>(null)
const foundByFace = ref(false)
const foundLabel = computed(() => {
  if (handle.feed.hasNext) return __("You're in {0} photos and videos", [found.value?.length ?? 0])
  const videos = handle.feed.rows.filter((row) => row.mime_type?.startsWith('video/')).length
  const photos = handle.feed.rows.length - videos
  const parts = [
    photos && (photos === 1 ? __('1 photo') : __('{0} photos', [photos])),
    videos && (videos === 1 ? __('1 video') : __('{0} videos', [videos])),
  ].filter(Boolean)
  return __("You're in {0}", [parts.join(__(' and '))])
})

const titleEl = ref<HTMLElement>()
const { width: titleWidth } = useElementSize(titleEl)
const titleClipped = computed<boolean>((before) =>
  album.value?.title && titleWidth.value && titleEl.value
    ? titleEl.value.scrollWidth > titleEl.value.clientWidth
    : Boolean(before),
)
const albumSpan = computed(() => {
  if (!album.value?.count) return ''
  const from = album.value.earliest ? dayjs(album.value.earliest).format('MMM YYYY') : ''
  const to = album.value.latest ? dayjs(album.value.latest).format('MMM YYYY') : ''
  const range = from && to && from !== to ? __('{0} to {1}', [from, to]) : to || from
  return range ? `${itemCount(album.value.count)} · ${range}` : itemCount(album.value.count)
})

const sharedLabel = computed(() =>
  album.value?.access?.share && album.value.shared ? sharedWith(album.value) : '',
)

const single = computed(() => Boolean(album.value?.is_link && album.value.count === 1))
const stopSingle = watch(
  () => single.value && handle.feed.rows.length === 1 && handle.feed.rows[0].name,
  (name) => {
    if (!name) return
    openLightbox(handle, name)
    stopSingle()
  },
)

const canAdd = computed(() => Boolean(album.value?.access?.write || (album.value?.encrypted && album.value.access?.upload)))
const canUpload = computed(() => !album.value?.encrypted && album.value?.allow_plaintext_upload && (!loggedIn.value || enrolled.value === false))
const camera = ref(false)
const touchScreen = useMediaQuery('(pointer: coarse)')

function startFindMe() {
  if (album.value?.me) return search()
  takeSelfie()
}

function takeSelfie() {
  if (import.meta.env.VITE_NATIVE || touchScreen.value || !navigator.mediaDevices?.getUserMedia)
    return selfieInput.value?.click()
  camera.value = true
}

function onSelfie(event: Event) {
  const input = event.target as HTMLInputElement
  const selfie = input.files?.[0]
  input.value = ''
  if (selfie) search(selfie)
}

async function search(selfie?: File) {
  finding.value = true
  try {
    const files = await findMe(props.album, selfie)
    if (!files.length)
      return toast.info(__("We couldn't find you in this album"), {
        action: selfie || !canUpload.value ? undefined : { label: __('Take a selfie'), onClick: takeSelfie },
      })
    found.value = files
    foundByFace.value = !selfie
    handle.feed.params = { album: props.album, only: JSON.stringify(files) }
    await handle.reload()
  } catch (error) {
    toast.warning(errorText(error) || __('Could not look for you. Try again.'))
  } finally {
    finding.value = false
  }
}

function showAll() {
  found.value = null
  handle.feed.params = { album: props.album }
  handle.reload()
}

function downloadFound() {
  if (found.value) download(found.value.map((name) => ({ name, album: props.album }) as Photo))
}

function openPhoto(file: string) {
  if (handle.feed.rows.some((row) => row.name === file)) openLightbox(handle, file)
}

const failed = ref(false)
const limited = ref(false)
const retrying = ref(false)
const denied = (e: unknown) => {
  const { exc_type, status } = e as { exc_type?: string; status?: number }
  return ['PermissionError', 'DoesNotExistError'].includes(exc_type ?? '') || status === 403 || status === 404
}

const savingRule = ref(false)
async function saveRule(keep: boolean) {
  const current = album.value
  if (!current?.people_rule || savingRule.value) return
  savingRule.value = true
  try {
    if (keep) await confirmPeopleRule(current.name, current.people_rule)
    else await stopPeopleRule(current.name)
    await refresh()
  } catch (e) {
    toast.error(errorText(e) || __('Could not save. Try again.'))
  } finally {
    savingRule.value = false
  }
}

async function retry() {
  retrying.value = true
  await refresh()
  retrying.value = false
}

let revision = 0
watch(unlocked, (ready) => {
  revision++
  if (!ready && album.value?.encrypted) album.value = null
  if (ready || router.currentRoute.value.hash.startsWith('#key=')) void refresh()
}, { flush: 'sync' })
onBeforeUnmount(() => {
  revision++
  handle.cancel()
  useAlbumKey()
})

async function refresh() {
  const request = ++revision
  try {
    const next = await getAlbum(props.album)
    if (request !== revision) return
    if (next.encrypted) {
      const hash = router.currentRoute.value.hash
      if (loggedIn.value && !unlocked.value && !hash.startsWith('#key=')) {
        album.value = null
        failed.value = false
        gate.value = 'vault'
        return
      }
      const access = await openAlbum(props.album, hash).catch((e) => {
        if (!(e as { incomplete?: boolean }).incomplete) throw e
        return null
      })
      if (request !== revision) return
      if (!access) {
        album.value = null
        failed.value = false
        if (loggedIn.value) error.value = __('It was deleted, or the owner has not shared it with you. Ask them to share it again.')
        else gate.value = 'incomplete'
        return
      }
      if (next.key_title) {
        try {
          Object.assign(next, await readAlbumDetails(access, next.key_title))
        } catch {
          access.key.fill(0)
          if (request !== revision) return
          useAlbumKey()
          album.value = null
          error.value = __('Cannot verify this album. Ask the owner for a current link.')
          return
        }
      }
      if (next.people_rule && next.access?.owner && unlocked.value) {
        const profiles = await peopleRule(currentKey(), next.name, next.people_rule).catch(() => [])
        next.auto_people_names = profiles.map(profile => profile.name)
        next.people_unconfirmed = profiles.length > 0 && !ruleConfirmed(next.people_rule)
      }
      if (request !== revision) {
        access.key.fill(0)
        return
      }
      if (useAlbumKey(access) && album.value) await handle.reload()
      if (next.needs_proof && !next.key_epoch?.startsWith('m:')) void renewAlbumKeys([next])
    }
    if (request !== revision) return
    album.value = next
    gate.value = null
    error.value = ''
    failed.value = false
  } catch (e) {
    if (request !== revision) return
    if (!denied(e)) {
      if (!album.value) failed.value = true
      limited.value = (e as { status?: number }).status === 429
      return
    }
    failed.value = false
    useAlbumKey()
    album.value = null
    const state = await albumGate(props.album).catch(() => null)
    if (request !== revision) return
    if (state?.locked || state?.expired || state?.missing) {
      gateInfo.value = state
      gate.value = state.missing ? 'missing' : state.locked ? 'locked' : 'expired'
      return
    }
    error.value = loggedIn.value
      ? __('It was deleted, or the owner has not shared it with you. Ask them to share it again.')
      : __('This link no longer works. If the album was shared with you by name, sign in to open it.')
  }
}
refresh()
onBeforeUnmount(
  onUploaded(() => {
    handle.refresh()
    refresh()
  }),
)

const phone = useMediaQuery('(max-width: 639px)')
const iconSlot = computed(() => (phone.value ? 'icon' : 'prefix'))

const menuOpen = ref(false)
const visitorDownload = computed(
  () =>
    !loggedIn.value &&
    !phone.value &&
    !native &&
    !single.value &&
    Boolean(album.value?.count && album.value.access?.download),
)
const menu = computed(() => {
  const access = album.value?.access
  if (!access) return []
  const items: SheetOption[] = []
  if (phone.value && !single.value) {
    items.push({
      label: __('Activity'),
      icon: LucideMessageCircle,
      onClick: () => (showActivity.value = true),
    })
    if (handle.feed.rows.length)
      items.push({ label: __('Slideshow'), icon: LucidePlay, onClick: slideshow })
  }
  if (album.value?.count && access.download && !visitorDownload.value)
    items.push({
      label: native ? __('Save album to phone') : __('Download album'),
      icon: LucideDownload,
      onClick: downloadAll,
    })
  if (access.write)
    items.push({
      label: __('Rename'),
      icon: LucidePencil,
      onClick: () => {
        title.value = album.value?.title ?? ''
        renaming.value = true
      },
    })
  if (access.owner && !album.value?.encrypted)
    items.push({
      label: __('Auto-add people'),
      icon: LucideUsersRound,
      onClick: () => (autoPeople.value = true),
    })
  if (access.owner)
    items.push({ label: __('Delete album'), icon: LucideTrash2, onClick: () => (deleting.value = true) })
  else if (sharedAlbums.value.some((row) => row.name === props.album && row.direct))
    items.push({ label: __('Leave album'), icon: LucideLogOut, onClick: () => (leaving.value = true) })
  return items
})

const noSelect = computed(() => {
  const access = album.value?.access
  if (!access || access.owner || access.download !== 0) return false
  return !loggedIn.value || Boolean(album.value?.encrypted && !handle.feed.rows.some((row) => row.mine))
})

async function downloadAll() {
  if (!album.value) return
  if (album.value.encrypted) {
    for (let seen = -1; handle.feed.hasNext && seen < handle.feed.rows.length; ) {
      seen = handle.feed.rows.length
      await handle.loadMore()
    }
    if (handle.feed.error || handle.feed.hasNext) {
      toast.error(__('Could not load the whole album. Try again.'))
      return handle.reload()
    }
    return download(handle.feed.rows, album.value.title)
  }
  if (!import.meta.env.VITE_NATIVE) return startExport(() => exportAlbum(props.album))
  const files = await getAlbumFiles(props.album)
  download(files.map((name) => ({ name, album: props.album }) as Photo))
}

const gate = ref<'locked' | 'expired' | 'missing' | 'vault' | 'incomplete' | null>(null)
const gateInfo = ref<AlbumGate | null>(null)
const wall = computed<{ icon: Component; title: string; text: string; route?: string; action?: string } | null>(() => {
  if (gate.value === 'locked')
    return {
      icon: LucideLock,
      title: gateInfo.value?.title || __('This album is protected'),
      text: gateInfo.value?.owner_name
        ? __('Shared by {0}. Enter the password you were given.', [gateInfo.value.owner_name])
        : __('Enter the password you were given.'),
    }
  if (gate.value === 'expired')
    return {
      icon: LucideLink2Off,
      title: __('This link has expired'),
      text: __('Ask the person who shared it for a new one.'),
    }
  if (gate.value === 'vault')
    return {
      icon: LucideLock,
      title: __('This album is encrypted'),
      text: '',
    }
  if (gate.value === 'incomplete')
    return {
      icon: LucideLink2Off,
      title: __('This link is incomplete'),
      text: __('Ask the person who shared it to copy the full link again.'),
    }
  if (gate.value === 'missing')
    return {
      icon: LucideLink2Off,
      title: __('This link is no longer available'),
      text: __('The album was deleted or its link was stopped.'),
      route: 'photos-albums',
      action: __('Go to albums'),
    }
  if (error.value)
    return {
      icon: LucideLock,
      title: __("You can't open this album"),
      text: error.value,
      route: 'photos-sharing',
      action: __('Go to Sharing'),
    }
  return null
})
const password = ref('')
const passwordError = ref('')
const unlocking = ref(false)
const autoPeople = ref(false)
const askingName = ref(false)
const guestName = ref(readString('photos-guest-name'))
const contributing = ref(false)

async function unlock() {
  unlocking.value = true
  passwordError.value = ''
  try {
    await unlockAlbum(props.album, password.value)
    await refresh()
    handle.reload()
  } catch (error) {
    passwordError.value = errorText(error) || __('That password is not right.')
  } finally {
    unlocking.value = false
  }
}

function contribute() {
  if (!loggedIn.value && !guestName.value.trim()) askingName.value = true
  else pickContributions()
}

function pickContributions() {
  if (!loggedIn.value && !guestName.value.trim()) return
  askingName.value = false
  writeString('photos-guest-name', guestName.value.trim())
  chooseFiles(MEDIA_TYPES, uploadContributions)
}

async function uploadContributions(files: File[]) {
  contributing.value = true
  let added = 0
  for (const file of files) {
    try {
      await collectUpload(props.album, file, loggedIn.value ? undefined : guestName.value.trim())
      added++
    } catch (error) {
      toast.error(`${file.name}: ${(error as Error).message}`)
    }
  }
  contributing.value = false
  if (added) {
    toast.success(added === 1 ? __('1 item added') : __('{0} items added', [added]))
    handle.reload()
    refresh()
  }
}

function slideshow() {
  openLightbox(handle, handle.feed.rows[0].name, true)
}

const saving = ref(false)

async function saveTitle() {
  if (!title.value.trim() || saving.value) return
  saving.value = true
  try {
    if (album.value?.encrypted) await renameEncryptedAlbum(props.album, title.value, album.value.description)
    else await renameAlbum(props.album, title.value)
  } catch (error) {
    return toast.error(errorText(error) || __('Could not rename the album. Try again.'))
  } finally {
    saving.value = false
  }
  renaming.value = false
  await refresh()
  loadAlbums()
}

function remove() {
  if (!album.value) return
  deleteAlbumWithUndo(album.value, !album.value.encrypted && trashPhotos.value && album.value.count > 0)
  deleting.value = false
  router.push({ name: 'photos-albums' })
}

async function leave() {
  try {
    await leaveAlbum(props.album)
  } catch (error) {
    return toast.error(errorText(error) || __('Could not leave the album. Try again.'))
  }
  leaving.value = false
  await loadAlbums()
  toast.success(__('You left {0}', [album.value?.title ?? '']))
  router.push({ name: 'photos-sharing' })
}

async function removeItems(files: string[]) {
  const foreign = handle.feed.rows.some((row) => files.includes(row.name) && !row.write)
  try {
    await removeFromAlbum(props.album, files)
  } catch (error) {
    return toast.error(errorText(error) || __('Could not remove from the album. Try again.'))
  }
  handle.remove(files)
  clearSelection()
  if (foreign) toast.success(__('Removed from album. Only the person who added it can add it back.'))
  else
    toast.success(files.length === 1 ? __('Removed from album') : __('{0} items removed from album', [files.length]), {
      duration: 8000,
      action: { label: __('Undo'), onClick: () => putBack(files) },
    })
  refresh()
}

async function putBack(files: string[]) {
  try {
    if (!album.value) return
    await addToAlbum(props.album, files, Boolean(album.value.encrypted))
  } catch (error) {
    return toast.error(errorText(error) || __('Could not undo. Try again.'))
  }
  await handle.refresh()
  refresh()
  toast.success(files.length === 1 ? __('Put back in the album') : __('{0} items put back in the album', [files.length]))
}

async function useAsCover(file: string) {
  try {
    await setCover(props.album, file)
  } catch (error) {
    return toast.error(errorText(error) || __('Could not change the cover. Try again.'))
  }
  toast.success(__('Album cover updated'))
  loadAlbums()
}

async function recheck() {
  await refresh()
  if (wall.value) lightbox.open = false
}

albumActions.value = { album: props.album, remove: removeItems, cover: useAsCover, recheck }
onBeforeUnmount(() => albumActions.value?.album === props.album && (albumActions.value = null))

usePageMeta(() => appPageMeta(album.value?.title, 'Photos'))
</script>
