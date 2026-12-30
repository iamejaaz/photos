<template>
  <Teleport to="body">
    <div v-if="lightbox.open && photo" class="edge-to-edge fixed inset-0 z-50 flex text-white">
      <StyleLayer
        class="pointer-events-none absolute inset-0 -z-10 bg-black"
        :style-of="
          () => ({
            opacity: gestures.backdropOpacity.value * hero.backdrop,
            transition: hero.transition && `opacity ${HERO_MS}ms`,
          })
        "
      />
      <div class="relative flex min-w-0 flex-1 flex-col">
        <div
          v-show="!lightbox.slideshow && chrome"
          class="absolute inset-x-0 top-0 z-10 flex items-center justify-between bg-gradient-to-b from-black/75 via-black/40 to-transparent p-3"
        >
          <button class="flex lightbox-button" :aria-label="__('Close')" @click="close">
            <LucideArrowLeft class="size-5" />
          </button>
          <div class="flex items-center gap-1">
            <Tooltip v-if="canLike" :text="likeLabel">
              <button class="flex lightbox-button w-auto gap-1.5 px-3" :aria-label="likeLabel" @click="like">
                <LucideHeart class="size-5" :class="{ 'fill-current text-ink-red-4': photo.liked }" />
                <span v-if="photo.likes" class="text-sm">{{ photo.likes }}</span>
              </button>
            </Tooltip>
            <Tooltip v-if="inDrive" :text="photo.is_favourite ? __('Remove from favourites') : __('Favourite')">
              <button
                class="flex lightbox-button"
                :aria-label="photo.is_favourite ? __('Remove from favourites') : __('Favourite')"
                @click="toggleFavourite([photo])"
              >
                <LucideStar class="size-5" :class="{ 'fill-current': photo.is_favourite }" />
              </button>
            </Tooltip>
            <Tooltip v-if="inDrive && photo.write && !inHidden" :text="__('Share')">
              <button
                class="flex lightbox-button max-sm:hidden"
                @click="openShare([photo.name], !!photo.encrypted, isVideo(photo))"
                :aria-label="__('Share')"
              >
                <LucideShare2 class="size-5" />
              </button>
            </Tooltip>
            <Tooltip
              v-if="inDrive && (canEdit || trimBlocked)"
              :text="trimBlocked ? TRIM_NOTE : isVideo(photo) ? __('Trim') : __('Edit')"
            >
              <button
                class="flex lightbox-button max-sm:hidden"
                :class="{ 'opacity-50': trimBlocked }"
                :aria-disabled="trimBlocked"
                @click="edit"
                :aria-label="isVideo(photo) ? __('Trim') : __('Edit')"
              >
                <LucideSlidersHorizontal class="size-5" />
              </button>
            </Tooltip>
            <Tooltip v-if="!inDrive && photo.download !== 0" :text="downloadLabel()">
              <button
                class="flex lightbox-button max-sm:hidden"
                @click="download([photo])"
                :aria-label="downloadLabel()"
              >
                <LucideDownload class="size-5" />
              </button>
            </Tooltip>
            <Tooltip :text="__('Info')">
              <button
                class="flex lightbox-button max-sm:hidden"
                :class="{ 'bg-white/15': lightbox.showInfo }"
                @click="lightbox.showInfo = !lightbox.showInfo"
                :aria-label="__('Info')"
              >
                <LucideInfo class="size-5" />
              </button>
            </Tooltip>
            <Tooltip v-if="inHidden && photo.write" :text="__('Unhide')">
              <button
                class="flex lightbox-button max-sm:hidden"
                @click="hide([photo.name], false)"
                :aria-label="__('Unhide')"
              >
                <LucideEye class="size-5" />
              </button>
            </Tooltip>
            <template v-if="trashed && photo.write">
              <Tooltip :text="__('Restore')">
                <button
                  class="flex lightbox-button max-sm:hidden"
                  @click="restore([photo.name])"
                  :aria-label="__('Restore')"
                >
                  <LucideRotateCcw class="size-5" />
                </button>
              </Tooltip>
              <Tooltip :text="__('Delete forever')">
                <button
                  class="flex lightbox-button max-sm:hidden"
                  @click="confirmForever = true"
                  :aria-label="__('Delete forever')"
                >
                  <LucideTrash2 class="size-5" />
                </button>
              </Tooltip>
            </template>
            <Tooltip v-else-if="albumEdit" :text="__('Remove from album')">
              <button
                class="flex lightbox-button max-sm:hidden"
                @click="albumEdit.remove([photo.name])"
                :aria-label="__('Remove from album')"
              >
                <LucideImageMinus class="size-5" />
              </button>
            </Tooltip>
            <Tooltip v-else-if="photo.write" :text="__('Trash')">
              <button
                class="flex lightbox-button max-sm:hidden"
                @click="removeCurrent"
                :aria-label="__('Trash')"
              >
                <LucideTrash2 class="size-5" />
              </button>
            </Tooltip>
            <Dropdown :options="moreActions">
              <button class="flex lightbox-button max-sm:hidden" :aria-label="__('More')">
                <LucideEllipsisVertical class="size-5" />
              </button>
            </Dropdown>
            <button class="flex lightbox-button sm:hidden" :aria-label="__('More')" @click="moreOpen = true">
              <LucideEllipsisVertical class="size-5" />
            </button>
          </div>
        </div>

        <div
          ref="stage"
          class="relative flex min-h-0 flex-1 touch-none select-none items-center justify-center overflow-hidden"
          :class="{ 'cursor-grab active:cursor-grabbing': gestures.state.scale > 1 }"
          :style="infoShift"
          v-on="gestures.handlers"
          @dragstart.prevent
        >
          <StyleLayer
            class="absolute inset-0 flex items-center justify-center"
            :style-of="() => gestures.trackStyle.value"
          >
            <template v-for="step in [-1, 1]" :key="step">
              <div
                v-if="neighbour(step)"
                class="pointer-events-none absolute inset-0 flex items-center justify-center"
                :class="{ 'max-sm:py-20': isVideo(neighbour(step)!) }"
                :style="{ transform: `translateX(calc(${step * 100}% + ${step * SWIPE_GAP}px))` }"
              >
                <img
                  :src="readySource(neighbour(step)!) ?? thumbnailUrl(neighbour(step)!.name, neighbour(step)!.album)"
                  class="size-full"
                  :class="stillClass(neighbour(step)!)"
                  alt=""
                />
              </div>
            </template>
            <div
              class="flex size-full items-center justify-center"
              :style="{
                transform: hero.transform,
                clipPath: hero.clip,
                opacity: hero.opacity,
                transition: hero.transition,
              }"
            >
              <StyleLayer
                class="flex size-full items-center justify-center [container-type:size]"
                :class="{ 'max-sm:py-20': isVideo(photo) }"
                :style-of="() => gestures.contentStyle.value"
              >
                <video
                  v-if="isVideo(photo) && (!photo.encrypted || (loaded && !broken && photo.download !== 0))"
                  :key="photo.name"
                  :src="photo.encrypted ? videoSource : streamUrl(photo.name, photo.album)"
                  :poster="videoStill(photo)"
                  ref="videoEl"
                  class="max-h-full max-w-full bg-contain bg-center bg-no-repeat"
                  :style="[fitStyle(photo), !videoMoving && { backgroundImage: `url('${videoStill(photo)}')` }]"
                  :controls="!photo.encrypted || videoReady"
                  playsinline
                  @loadedmetadata="checkVideo(photo, $event.target as HTMLVideoElement).catch(() => {})"
                  @loadeddata="videoReady = true"
                  @error="recoverVideo(photo, $event.target as HTMLVideoElement)"
                  @timeupdate="videoMoving ||= ($event.target as HTMLVideoElement).currentTime > 0"
                  @pause="chrome = videoReady = true"
                  @ended="lightbox.slideshow && go(1)"
                />
                <div v-else :key="photo.name" class="relative flex size-full items-center justify-center">
                  <span v-if="photo.encrypted && broken" role="alert" class="absolute z-10 bg-black/80 p-3 text-white">{{ isVideo(photo) ? __('Could not play this video') : loaded && isHeic(photo.mime_type) ? __('This HEIC photo could not be opened.') : __('This photo cannot be opened. It may no longer be shared with you.') }}</span>
                  <span
                    v-if="photo.encrypted && photo.download === 0 && !broken"
                    class="absolute bottom-24 z-10 rounded-full bg-black/70 px-3 py-1 text-sm text-white"
                  >
                    {{ __('Preview only. The owner turned off downloads.') }}
                  </span>
                  <img
                    v-if="!painted || broken || (photo.encrypted && photo.download === 0)"
                    :src="
                      lightbox.placeholder?.name === photo.name
                        ? lightbox.placeholder.src
                        : thumbnailUrl(photo.name, photo.album)
                    "
                    class="absolute size-full"
                    :class="stillClass(photo)"
                    alt=""
                  />
                  <img
                    v-if="loaded && !broken && !(photo.encrypted && photo.download === 0)"
                    ref="fullImage"
                    :src="contentUrl(photo.name, photo.album)"
                    :alt="photo.file_name"
                    decoding="sync"
                    class="relative size-full object-contain"
                    @load="painted = true"
                  />
                  <img
                    v-if="sharp"
                    :src="originalUrl(photo.name, photo.album)"
                    class="absolute size-full object-contain opacity-0"
                    alt=""
                    @load="($event.target as HTMLElement).classList.remove('opacity-0')"
                  />
                  <video
                    v-if="liveSource && livePlaying"
                    :key="liveSource"
                    :src="liveSource"
                    class="absolute max-h-full max-w-full object-contain"
                    :style="sizeStyle"
                    autoplay
                    muted
                    playsinline
                    @ended="livePlaying = false"
                    @error="livePlaying = false"
                  />
                  <button
                    v-if="liveSource"
                    class="absolute bottom-4 left-4 flex items-center gap-1.5 rounded-full bg-black/50 px-3 py-1 text-xs font-medium text-white"
                    :aria-pressed="livePlaying"
                    @click="livePlaying = !livePlaying"
                  >
                    <LucideCirclePlay class="size-3.5" />
                    {{ __('Live') }}
                  </button>
                </div>
                <Transition
                  v-if="isVideo(photo) && photo.encrypted && photo.download !== 0 && !broken && !videoReady"
                  :key="`${photo.name}-loading`"
                  appear
                  enter-active-class="transition-opacity delay-500 duration-200"
                  enter-from-class="opacity-0"
                >
                  <div class="pointer-events-none absolute left-1/2 top-1/2 -translate-x-1/2 -translate-y-1/2 rounded-full bg-black/50 p-2">
                    <LoadingIndicator class="block size-8 text-white" />
                  </div>
                </Transition>
              </StyleLayer>
            </div>
          </StyleLayer>
        </div>

        <button
          v-if="lightbox.index > 0 && !lightbox.slideshow && chrome"
          class="flex lightbox-button absolute left-3 top-1/2 -translate-y-1/2 bg-black/30 max-sm:hidden [@media(pointer:coarse)]:hidden"
          :aria-label="__('Previous')"
          @click="go(-1)"
        >
          <LucideChevronLeft class="size-6" />
        </button>
        <button
          v-if="(lightbox.index < rows.length - 1 || feed?.feed.hasNext) && !lightbox.slideshow && chrome"
          class="flex lightbox-button absolute right-3 top-1/2 -translate-y-1/2 bg-black/30 max-sm:hidden [@media(pointer:coarse)]:hidden"
          :aria-label="__('Next')"
          @click="go(1)"
        >
          <LucideChevronRight class="size-6" />
        </button>
        <div
          v-if="!isVideo(photo) && !lightbox.slideshow && chrome"
          class="absolute bottom-4 left-1/2 z-10 flex -translate-x-1/2 items-center rounded-full bg-black/50 max-sm:hidden [@media(pointer:coarse)]:hidden"
        >
          <button class="flex lightbox-button" :aria-label="__('Zoom out')" @click="gestures.zoomOut()">
            <LucideMinus class="size-4" />
          </button>
          <button
            class="w-12 text-center text-sm tabular-nums text-white/90 hover:text-white"
            :aria-label="__('Fit to screen')"
            @click="gestures.zoomReset()"
          >
            {{ Math.round(gestures.state.scale * 100) }}%
          </button>
          <button class="flex lightbox-button" :aria-label="__('Zoom in')" @click="gestures.zoomIn()">
            <LucidePlus class="size-4" />
          </button>
        </div>
        <div
          v-show="!lightbox.slideshow && chrome && !lightbox.showInfo"
          ref="actionBar"
          class="pointer-events-none absolute inset-x-0 bottom-0 z-10 flex justify-around bg-gradient-to-t from-black/60 to-transparent pb-3 pt-8 sm:hidden [&>button]:pointer-events-auto"
        >
          <button v-if="inDrive && photo.write && !inHidden" class="viewer-action" @click="openShare([photo.name], !!photo.encrypted, isVideo(photo))">
            <LucideShare2 class="size-5" />
            {{ __('Share') }}
          </button>
          <button
            v-if="inDrive && (canEdit || trimBlocked)"
            class="viewer-action"
            :class="{ 'opacity-50': trimBlocked }"
            :aria-disabled="trimBlocked"
            @click="edit"
          >
            <LucideSlidersHorizontal class="size-5" />
            {{ isVideo(photo) ? __('Trim') : __('Edit') }}
          </button>
          <button class="viewer-action" @click="lightbox.showInfo = true">
            <LucideInfo class="size-5" />
            {{ __('Info') }}
          </button>
          <button v-if="!inDrive && photo.download !== 0" class="viewer-action" @click="download([photo])">
            <LucideDownload class="size-5" />
            {{ downloadLabel() }}
          </button>
          <button v-if="inHidden && photo.write" class="viewer-action" @click="hide([photo.name], false)">
            <LucideEye class="size-5" />
            {{ __('Unhide') }}
          </button>
          <template v-if="trashed && photo.write">
            <button class="viewer-action" @click="restore([photo.name])">
              <LucideRotateCcw class="size-5" />
              {{ __('Restore') }}
            </button>
            <button class="viewer-action" @click="confirmForever = true">
              <LucideTrash2 class="size-5" />
              {{ __('Delete forever') }}
            </button>
          </template>
          <button v-else-if="albumEdit" class="viewer-action" @click="albumEdit.remove([photo.name])">
            <LucideImageMinus class="size-5" />
            {{ __('Remove') }}
          </button>
          <button v-else-if="photo.write" class="viewer-action" @click="removeCurrent">
            <LucideTrash2 class="size-5" />
            {{ __('Trash') }}
          </button>
        </div>
        <div v-if="lightbox.slideshow" class="absolute inset-x-0 bottom-6 flex justify-center">
          <button
            class="rounded-full bg-black/50 px-4 py-2 text-sm text-white"
            @click="lightbox.slideshow = false"
          >
            {{ __('Stop slideshow') }}
          </button>
        </div>
      </div>

      <Transition
        enter-active-class="transition-transform duration-300 ease-[cubic-bezier(0.05,0.7,0.1,1)]"
        leave-active-class="transition-transform duration-200 ease-[cubic-bezier(0.3,0,0.8,0.15)]"
        enter-from-class="max-sm:translate-y-full"
        leave-to-class="max-sm:translate-y-full"
      >
        <aside
          v-if="lightbox.showInfo"
          class="flex w-full max-w-sm shrink-0 flex-col overflow-y-auto bg-surface-base text-ink-gray-8 max-sm:absolute max-sm:inset-x-0 max-sm:bottom-0 max-sm:max-h-[55%] max-sm:z-20 max-sm:max-w-none max-sm:rounded-t-8 max-sm:shadow-2xl"
        >
          <div class="flex items-center gap-2 px-5 py-4">
            <button
              class="rounded-4 p-1 hover:bg-surface-gray-2"
              :aria-label="__('Close')"
              @click="lightbox.showInfo = false"
            >
              <LucideX class="size-5" />
            </button>
            <span class="text-lg font-medium">{{ __('Info') }}</span>
          </div>
          <div v-if="details" class="flex flex-col gap-5 px-5 pb-8 text-base max-sm:pb-4">
            <Textarea
              v-if="canWriteMetadata"
              v-model="caption"
              :placeholder="__('Add a caption')"
              :rows="2"
              variant="ghost"
              class="-mx-2"
              @blur="saveCaption"
            />
            <p v-else-if="meta?.description" class="whitespace-pre-line text-ink-gray-8">
              {{ meta.description }}
            </p>
            <section>
              <div class="mb-2 text-sm font-medium text-ink-gray-5">
                {{ __('Details') }}
              </div>
              <dl class="flex flex-col gap-3">
                <InfoRow :icon="LucideCalendar" :title="takenTitle" :subtitle="takenSubtitle">
                  <template v-if="canWriteMetadata" #action>
                    <Button
                      variant="ghost"
                      :aria-label="__('Edit date')"
                      @click="editMetadata('date', [photo.name])"
                    >
                      <template #icon><LucidePencil class="size-4" /></template>
                    </Button>
                  </template>
                </InfoRow>
                <InfoRow
                  :icon="isVideo(photo) ? LucideVideo : LucideImage"
                  :title="details.file_name"
                  :subtitle="sizeLine"
                />
                <InfoRow v-if="photo?.people?.length" :icon="LucideUserRound" :title="photo.people.join(', ')" />
                <InfoRow v-if="meta?.camera" :icon="LucideAperture" :title="meta.camera" />
                <InfoRow
                  v-if="details.added_by && !photo.added_by_name"
                  :icon="LucideUserRound"
                  :title="__('Added by {0}', [details.added_by])"
                />
                <InfoRow
                  v-if="photo.added_by_name"
                  :icon="LucideUserRound"
                  :title="__('Added by {0}', [photo.added_by_name])"
                  :subtitle="__('Through the album link')"
                />
                <InfoRow
                  v-if="meta?.latitude != null && meta?.longitude != null && (meta.latitude || meta.longitude)"
                  :icon="LucideMapPin"
                  :title="meta.place || `${meta.latitude.toFixed(4)}, ${meta.longitude.toFixed(4)}`"
                  :subtitle="
                    meta.place ? `${meta.latitude.toFixed(4)}, ${meta.longitude.toFixed(4)}` : undefined
                  "
                  :href="`https://www.openstreetmap.org/?mlat=${meta.latitude}&mlon=${meta.longitude}#map=14/${meta.latitude}/${meta.longitude}`"
                >
                  <template v-if="canWriteMetadata" #action>
                    <Button
                      variant="ghost"
                      :aria-label="__('Edit location')"
                      @click="editMetadata('location', [photo.name])"
                    >
                      <template #icon><LucidePencil class="size-4" /></template>
                    </Button>
                  </template>
                </InfoRow>
                <button
                  v-else-if="canWriteMetadata && !details.reading"
                  class="flex items-center gap-3 text-left text-ink-gray-5 hover:text-ink-gray-8"
                  @click="editMetadata('location', [photo.name])"
                >
                  <LucideMapPin class="size-5 shrink-0" />
                  {{ __('Add a location') }}
                </button>
              </dl>
            </section>
            <section v-if="photoPeople.length">
              <div class="mb-2 text-sm font-medium text-ink-gray-5">{{ __('People') }}</div>
              <div class="flex flex-wrap gap-3">
                <div
                  v-for="entry in photoPeople"
                  :key="entry.face"
                  class="flex w-16 flex-col items-center gap-1 text-center"
                >
                  <button
                    v-if="isVideo(photo) && !entry.local"
                    class="relative"
                    :aria-label="__('Jump to {0}', [entry.person_name || __('this person')])"
                    @click="seek(entry.timestamp)"
                  >
                    <FaceAvatar :face="entry.face" class="size-12" />
                    <span
                      class="absolute -bottom-1 left-1/2 -translate-x-1/2 rounded-4 bg-surface-gray-10 px-1 text-xs text-ink-base"
                    >
                      {{ formatTime(entry.timestamp) }}
                    </span>
                  </button>
                  <router-link v-else :to="{ name: 'photos-person', params: { person: entry.person } }">
                    <FaceAvatar :face="entry.face" :thumb="entry.thumb" class="size-12" />
                  </router-link>
                  <Dropdown v-if="canWriteMetadata && !entry.local" :options="faceMenu(entry)" class="w-full">
                    <button class="w-full truncate text-xs text-ink-gray-7 hover:underline">
                      {{ entry.person_name || __('Add a name') }}
                    </button>
                  </Dropdown>
                  <router-link
                    v-else
                    :to="{ name: 'photos-person', params: { person: entry.person } }"
                    class="w-full truncate text-xs text-ink-gray-7 hover:underline"
                  >
                    {{ entry.person_name || __('Add a name') }}
                  </router-link>
                </div>
              </div>
            </section>
            <section v-if="details.original">
              <div class="mb-2 text-sm font-medium text-ink-gray-5">
                {{ __('Edited copy') }}
              </div>
              <dl class="flex flex-col gap-3">
                <InfoRow :icon="LucideImage" :title="details.original.file_name">
                  <template #action>
                    <Button size="sm" @click="openOriginal">{{ __('Open original') }}</Button>
                  </template>
                </InfoRow>
              </dl>
            </section>
            <section v-if="details.folder && details.folder_title">
              <div class="mb-2 text-sm font-medium text-ink-gray-5">
                {{ __('Folder') }}
              </div>
              <dl class="flex flex-col gap-3">
                <InfoRow
                  :icon="LucideFolder"
                  :title="details.folder_title"
                  :subtitle="__('Uploaded by {0}', [details.owner_name || details.owner])"
                  :to="{ name: 'photos-folder', params: { folder: details.folder } }"
                  @click="close"
                />
              </dl>
            </section>
            <section v-if="photoAlbums.length">
              <div class="mb-2 text-sm font-medium text-ink-gray-5">
                {{ __('Albums') }}
              </div>
              <div class="flex flex-col gap-1">
                <router-link
                  v-for="album in photoAlbums"
                  :key="album.name"
                  :to="{ name: 'photos-album', params: { album: album.name } }"
                  class="rounded-4 px-2 py-1.5 hover:bg-surface-gray-2"
                >
                  {{ album.title }}
                </router-link>
              </div>
            </section>
          </div>
          <LoadFailed
            v-else-if="detailsFailed"
            class="!py-10"
            :title="__('Could not load details')"
            :retrying="retryingDetails"
            @retry="retryDetails"
          />
          <div v-else class="flex justify-center py-10">
            <LoadingIndicator class="size-5" />
          </div>
        </aside>
      </Transition>
    </div>
    <VideoTrimmer
      :photo="editing && enrolled === false && photo && !photo.encrypted && isVideo(photo) ? photo : null"
      :album="writableAlbum"
      @close="editing = false"
    />
    <PhotoEditor
      :photo="editing && photo && !isVideo(photo) ? photo : null"
      :caption="meta?.description"
      @close="editing = false"
      @saved="openCopy"
    />
    <Dialog
      v-model:open="confirmForever"
      :title="__('Delete forever?')"
      :message="__('This cannot be undone.')"
      icon="lucide-trash-2"
      theme="red"
      size="sm"
      :actions="[
        { label: __('Cancel'), onClick: () => (confirmForever = false) },
        { label: __('Delete forever'), variant: 'solid', theme: 'red', onClick: deleteForever },
      ]"
    />
    <ActionSheet v-model:open="moreOpen" :options="moreActions" />
  </Teleport>
  <MoveFaceDialog
    v-model="moveOpen"
    :face="movingFace?.face ?? null"
    :current="movingFace?.person"
    @moved="metadataEdits.version++"
  />
</template>

<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, reactive, ref, watch } from 'vue'
import { useRouter } from 'vue-router'
import { until, useMediaQuery } from '@vueuse/core'
import {
  Button,
  Dialog,
  Dropdown,
  LoadingIndicator,
  Textarea,
  Tooltip,
  toast,
  useKeyboardShortcut,
} from 'frappe-ui'
import dayjs from 'dayjs'
import LucideAperture from '~icons/lucide/aperture'
import LucideArchive from '~icons/lucide/archive'
import LucideArchiveRestore from '~icons/lucide/archive-restore'
import LucideArrowLeft from '~icons/lucide/arrow-left'
import LucideCalendar from '~icons/lucide/calendar'
import LucideChevronLeft from '~icons/lucide/chevron-left'
import LucideCirclePlay from '~icons/lucide/circle-play'
import LucideChevronRight from '~icons/lucide/chevron-right'
import LucideDownload from '~icons/lucide/download'
import LucideShare2 from '~icons/lucide/share-2'
import LucideEllipsisVertical from '~icons/lucide/ellipsis-vertical'
import LucideEye from '~icons/lucide/eye'
import LucideEyeOff from '~icons/lucide/eye-off'
import LucideFolder from '~icons/lucide/folder'
import LucideImage from '~icons/lucide/image'
import LucideImagePlus from '~icons/lucide/image-plus'
import LucideImageMinus from '~icons/lucide/image-minus'
import LucideImageUp from '~icons/lucide/image-up'
import LucideHeart from '~icons/lucide/heart'
import LucideInfo from '~icons/lucide/info'
import LucideMapPin from '~icons/lucide/map-pin'
import LucidePencil from '~icons/lucide/pencil'
import LucidePlus from '~icons/lucide/plus'
import LucideMinus from '~icons/lucide/minus'
import LucideUserRound from '~icons/lucide/user-round'
import LucideVideo from '~icons/lucide/video'
import LucidePlay from '~icons/lucide/play'
import LucideSlidersHorizontal from '~icons/lucide/sliders-horizontal'
import LucideStar from '~icons/lucide/star'
import LucideRotateCcw from '~icons/lucide/rotate-ccw'
import LucideTrash2 from '~icons/lucide/trash-2'
import LucideX from '~icons/lucide/x'

import { useSessionStore } from '@/boot/session'
import { ALBUM_PHOTOS, toggleLike } from '../resources/albums'
import { enrolled, unlocked } from '../vault/session'
import { isHeic } from '../vault/crypto'
import { checkVideo, isWaiting, openRows, posterUrl, prepareLive, prepareScreen, prepareVideo, prepareView, streamFailed, unsureStill } from '../vault/media'
import { type Photo, getDetails, getPhotoRow, isVideo } from '../resources/photos'
import { type PhotoPerson, getPhotoPeople, markNotAFace, unassignFace } from '../resources/people'
import { contentUrl, liveUrl, originalUrl, streamUrl, thumbnailUrl } from '../resources/media'
import { editCaption } from '../resources/edit'
import { HIDDEN_PHOTOS } from '../resources/hidden'
import { activeFeed, createStaticFeed } from '../data/feed'
import { albums, pickAlbumFor, sharedAlbums } from '../data/albums'
import ActionSheet, { type SheetOption } from './ActionSheet.vue'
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
import { editMetadata, openShare, editing as metadataEdits, sharePhotos } from '../data/dialogs'
import { addressedPhoto, albumActions, openLightbox, lightbox } from '../data/viewer'
import { notifyUploaded } from '../data/uploads'
import { useBottomBar } from '../data/bottomBar'
import InfoRow from './InfoRow.vue'
import LoadFailed from './LoadFailed.vue'
import StyleLayer from './StyleLayer.vue'
import MoveFaceDialog from './MoveFaceDialog.vue'
import FaceAvatar from './FaceAvatar.vue'
import { formatBytes } from '../format'
import { fitStyle, menuOpen } from '../utils'
import { backEntry, useBackClose } from '../composables/useBackClose'
import { SWIPE_GAP, useViewerGestures } from '../composables/useViewerGestures'
import PhotoEditor from './PhotoEditor.vue'
import VideoTrimmer from './VideoTrimmer.vue'

const router = useRouter()
const feed = computed(() => activeFeed.value)
const rows = computed(() => feed.value?.feed.rows ?? [])
const photo = computed(() => {
  const row = lightbox.open ? rows.value[lightbox.index] : undefined
  return isWaiting(row) ? undefined : row
})
const NEAR = 3
watch(
  () => lightbox.open && [lightbox.index, rows.value.length],
  (open) => open && openRows(rows.value.slice(Math.max(0, lightbox.index - NEAR), lightbox.index + NEAR + 1)).catch(() => {}),
)
const canWriteMetadata = computed(() => {
  const current = photo.value
  return Boolean(current?.write && (!current.encrypted || (current.own !== 0 && unlocked.value)))
})
const canEdit = computed(() => {
  const current = photo.value
  if (!current?.write) return false
  if (current.encrypted) return !isVideo(current) && unlocked.value && current.download !== 0
  return !isVideo(current) || enrolled.value === false
})
const TRIM_NOTE = __('Trim is not available when encryption is on')
const trimBlocked = computed(() => {
  const current = photo.value
  if (!current?.write || current.download === 0 || !isVideo(current)) return false
  return Boolean(current.encrypted || enrolled.value)
})
function edit() {
  if (trimBlocked.value) toast.info(TRIM_NOTE)
  else editing.value = true
}
const loaded = ref(false)
const painted = ref(false)
const broken = ref(false)
const sharp = ref(false)
const editing = ref(false)
const photoPeople = ref<PhotoPerson[]>([])

const moreOpen = ref(false)
const inHidden = computed(() => feed.value?.feed.method === HIDDEN_PHOTOS)
const moreActions = computed(() => {
  const items: SheetOption[] = [{ label: __('Slideshow'), icon: LucidePlay, onClick: () => (lightbox.slideshow = true) }]
  if (photo.value?.download !== 0 && inDrive.value)
    items.push({
      label: downloadLabel(),
      icon: LucideDownload,
      onClick: () => photo.value && download([photo.value]),
    })
  if (inDrive.value) {
    if (!photo.value?.encrypted || (photo.value.write && !inHidden.value)) items.push({
      label: __('Add to album'),
      icon: LucideImagePlus,
      onClick: () => pickAlbumFor([photo.value!.name], false, !!photo.value?.encrypted),
    })
    items.push({
      label: details.value?.archived ? __('Unarchive') : __('Archive'),
      icon: details.value?.archived ? LucideArchiveRestore : LucideArchive,
      onClick: toggleArchive,
    })
    if (photo.value?.write && !inHidden.value)
      items.push({
        label: __('Hide'),
        icon: LucideEyeOff,
        onClick: () => photo.value && hide([photo.value.name]),
      })
  }
  if (albumEdit.value) {
    items.push({
      label: __('Use as album cover'),
      icon: LucideImageUp,
      onClick: () => photo.value && albumEdit.value?.cover(photo.value.name),
    })
    if (photo.value?.write) items.push({ label: __('Move to trash'), icon: LucideTrash2, onClick: removeCurrent })
  } else if (photo.value?.mine && albumActions.value?.album === albumName.value)
    items.push({
      label: __('Remove from album'),
      icon: LucideImageMinus,
      onClick: () => photo.value && albumActions.value?.remove([photo.value.name]),
    })
  return items
})
const livePlaying = ref(false)
const encryptedClip = ref<string>()
const liveSource = computed(() => photo.value?.encrypted ? encryptedClip.value : photo.value && liveUrl(photo.value))
watch(
  () => photo.value?.name,
  () => (livePlaying.value = Boolean(liveSource.value)),
  { immediate: true },
)

const movingFace = ref<PhotoPerson | null>(null)
const moveOpen = ref(false)

function faceMenu(entry: PhotoPerson) {
  const name = entry.person_name || __('this person')
  return [
    {
      label: __('Open {0}', [name]),
      icon: 'lucide-user-round',
      onClick: () => router.push({ name: 'photos-person', params: { person: entry.person } }),
    },
    {
      label: __('Move to another person'),
      icon: 'lucide-arrow-right-left',
      onClick: () => ((movingFace.value = entry), (moveOpen.value = true)),
    },
    { label: __('Not {0}', [name]), icon: 'lucide-user-x', onClick: () => fixFace(unassignFace(entry.face)) },
    { label: __('Not a face'), icon: 'lucide-scan-face', onClick: () => fixFace(markNotAFace(entry.face)) },
  ]
}

async function fixFace(request: Promise<unknown>) {
  await request
  metadataEdits.version++
  toast.success(__('Thanks, People is updated'))
}

const videoEl = ref<HTMLVideoElement>()
const videoSource = ref<string>()
const videoMoving = ref(false)
const videoReady = ref(false)
const videoStill = (photo: Photo) =>
  photo.encrypted ? posterUrl(photo) : thumbnailUrl(photo.name, photo.album, true)

async function recoverVideo(current: Photo, video: HTMLVideoElement) {
  if (!current.encrypted) return
  const { currentTime, paused } = video
  videoReady.value = false
  const url = streamFailed(current.name, video.src, current.album)
    ? await prepareVideo(current.name, current.album).catch(() => undefined)
    : undefined
  if (photo.value?.name !== current.name) return
  if (!url) return void (broken.value = true)
  videoSource.value = url
  await nextTick()
  video.currentTime = currentTime
  if (paused) videoReady.value = true
  else startVideo(video)
}

function startVideo(video: HTMLVideoElement) {
  video.play().catch((error) => {
    if (error.name !== 'NotAllowedError') return
    video.muted = true
    video.play().catch(() => (videoReady.value = true))
  })
}

async function setLandscape(landscape: boolean) {
  if (!import.meta.env.VITE_NATIVE) return
  const { photosShell } = await import('../native/shell')
  const { plugin } = await photosShell()
  plugin.setLandscape({ landscape }).catch(() => {})
}

function onFullscreenChange() {
  const video = videoEl.value
  setLandscape(!!video && document.fullscreenElement === video && video.videoWidth > video.videoHeight)
}

onMounted(() => document.addEventListener('fullscreenchange', onFullscreenChange))
onBeforeUnmount(() => {
  document.removeEventListener('fullscreenchange', onFullscreenChange)
  if (document.fullscreenElement) setLandscape(false)
})

let playOnOpen: string | undefined
watch(() => sharePhotos.open, (open) => open && videoEl.value?.pause())
watch(videoEl, (video) => {
  videoMoving.value = false
  if (!video) return
  if (!lightbox.slideshow && photo.value?.name !== playOnOpen) videoReady.value = true
  else startVideo(video)
})

function seek(timestamp: number | null) {
  if (!videoEl.value) return
  videoEl.value.currentTime = timestamp ?? 0
  videoEl.value.play()
}

function formatTime(seconds: number | null) {
  const total = Math.round(seconds ?? 0)
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, '0')}`
}
const loggedIn = computed(() => useSessionStore().isLoggedIn)
const albumName = computed(() =>
  feed.value?.feed.method === ALBUM_PHOTOS ? String(feed.value.feed.params.album) : null,
)
const writableAlbum = computed(() =>
  albums.value.some((album) => album.name === albumName.value) ||
  sharedAlbums.value.some((album) => album.name === albumName.value && album.access?.write)
    ? albumName.value
    : null,
)
const canLike = computed(
  () =>
    Boolean(albumName.value && loggedIn.value) &&
    albums.value.find((album) => album.name === albumName.value)?.shared !== false,
)
const likeLabel = computed(() =>
  photo.value?.liked ? __('Unlike') : __('Like, people in this album can see it'),
)
const albumEdit = computed(() =>
  writableAlbum.value && albumActions.value?.album === writableAlbum.value ? albumActions.value : null,
)

async function like() {
  if (!photo.value || !albumName.value) return
  const target = photo.value
  const liked = await toggleLike(albumName.value, target.name)
  target.liked = liked
  target.likes = (target.likes ?? 0) + (liked ? 1 : -1)
}
const details = ref<any>(null)
const detailsFailed = ref(false)
const retryingDetails = ref(false)

const meta = computed(() => details.value?.metadata)
const caption = ref('')
watch(meta, (value) => (caption.value = value?.description ?? ''), { immediate: true })

async function saveCaption() {
  if (!photo.value || !meta.value || caption.value.trim() === (meta.value.description ?? '')) return
  const target = meta.value
  try {
    target.description = (await editCaption(photo.value.name, caption.value)) ?? ''
  } catch {
    toast.error(__('Could not save the caption. Try again.'))
  }
}
const phone = useMediaQuery('(max-width: 639px)')
const INFO_TOP = 0.45
const infoShift = computed(() => {
  const current = photo.value
  if (!phone.value || !current) return undefined
  const base = { transition: 'transform 300ms cubic-bezier(0.05, 0.7, 0.1, 1)' }
  if (!lightbox.showInfo) return base
  const width = window.innerWidth
  const height = window.innerHeight
  const ratio = current.width && current.height ? current.width / current.height : 1
  const fitHeight = Math.min(width, height * ratio) / ratio
  const area = height * INFO_TOP
  const scale = Math.min(1, area / fitHeight)
  return { ...base, transform: `translateY(${area / 2 - height / 2}px) scale(${scale})` }
})
const lastInDrive = ref(false)
watch(details, (value) => value && (lastInDrive.value = Boolean(value.folder)))
const trashed = computed(() => Boolean(photo.value?.trashed_on))
const inDrive = computed(
  () =>
    !trashed.value &&
    (details.value
      ? Boolean(details.value.folder)
      : photo.value?.folder
        ? true
        : detailsFailed.value
          ? false
          : lastInDrive.value),
)
const confirmForever = ref(false)
const photoAlbums = computed(() =>
  [...albums.value, ...sharedAlbums.value].filter((album) => details.value?.albums?.includes(album.name)),
)
const SLIDE_MS = 4000
let slideTimer: ReturnType<typeof setTimeout> | undefined
const sizeStyle = computed(() =>
  photo.value?.width
    ? {
        aspectRatio: `${photo.value.width} / ${photo.value.height}`,
        height: '100%',
      }
    : {},
)

const takenTitle = computed(() => dayjs(photo.value?.taken).format('ddd, D MMM YYYY'))
const takenSubtitle = computed(() => {
  const time = dayjs(photo.value?.taken).format('h:mm A')
  return meta.value?.date_from_file ? `${time} · ${__('from file date')}` : time
})
const sizeLine = computed(() => {
  if (!photo.value) return ''
  const parts = photo.value.encrypted ? [__('End-to-end encrypted')] : enrolled.value ? [__('Not encrypted')] : []
  if (isVideo(photo.value) && meta.value?.duration) parts.push(formatTime(meta.value.duration))
  if (meta.value?.width) parts.push(`${meta.value.width} × ${meta.value.height}`)
  parts.push(formatBytes(details.value?.file_size || 0))
  return parts.join('  ·  ')
})

watch(
  [() => photo.value?.name, () => metadataEdits.version],
  async ([name], previous) => {
    if (name !== previous?.[0]) {
      loaded.value = Boolean(photo.value && readySource(photo.value))
      painted.value = false
      videoReady.value = false
      broken.value = false
      sharp.value = false
      details.value = null
      detailsFailed.value = false
    }
    if (!name) return
    if (lightbox.index >= rows.value.length - 3) feed.value?.loadMore()
    await loadDetails(name)
  },
  { immediate: true },
)

async function loadDetails(name: string) {
  photoPeople.value = []
  if (photo.value?.encrypted) {
    const open = photo.value
    const own = open.album && open.write && unlocked.value
    details.value = { ...open, metadata: open, albums: [], reading: own }
    if (open.edited_from && !open.album) void showOriginal(name, open.edited_from)
    if (open.own && !open.album)
      void getPhotoPeople(name).then((found) => photo.value?.name === name && (photoPeople.value = found), () => {})
    const row = own && (await getPhotoRow(name).catch(() => null))
    if (!own || photo.value?.name !== name) return
    if (row) {
      const { camera, place, latitude, longitude, people } = row as Photo & { people?: string[] }
      Object.assign(open, { camera, place, latitude, longitude, people })
    }
    details.value = { ...open, metadata: open, albums: [], reading: !row }
    return
  }
  const result = await getDetails(name, photo.value?.album).catch(() => null)
  await settled()
  if (photo.value?.name !== name) return
  detailsFailed.value = !result && !details.value
  if (!result) return
  details.value = result
  if (result.folder && loggedIn.value) {
    const found = await getPhotoPeople(name, photo.value?.album).catch(() => [])
    if (photo.value?.name === name) photoPeople.value = found
  }
}

async function showOriginal(name: string, from: string) {
  const original = await getPhotoRow(from).catch(() => null)
  if (original && original.metadata !== 'unavailable' && photo.value?.name === name && details.value)
    details.value.original = original
}

async function retryDetails() {
  if (!photo.value || retryingDetails.value) return
  retryingDetails.value = true
  try {
    await loadDetails(photo.value.name)
  } finally {
    retryingDetails.value = false
  }
}

watch(
  () => photo.value,
  async (current) => {
    encryptedClip.value = undefined
    if (!current) return
    if (current.encrypted) {
      if (current.download === 0) {
        broken.value = current.metadata === 'unavailable'
        loaded.value = true
        return
      }
      try {
        const url = await (isVideo(current) ? prepareVideo : prepareScreen)(current.name, current.album)
        if (photo.value === current && isVideo(current)) videoSource.value = url
      } catch (error) {
        if (photo.value?.name === current.name) broken.value = true
        if ((error as { status?: number }).status === 403 && current.album && albumActions.value?.album === current.album)
          albumActions.value.recheck()
        return
      }
      if (photo.value !== current) return
      prepareLive(current).then((url) => {
        if (url && photo.value === current) {
          encryptedClip.value = url
          livePlaying.value = true
        }
      }).catch(() => {
        if (photo.value === current) toast.error(__('Could not load the motion clip.'))
      })
    }
    if (isVideo(current)) return void (loaded.value = true)
    const image = new Image()
    image.src = contentUrl(current.name, current.album)
    const decoded = await image.decode().then(
      () => true,
      () => false,
    )
    await settled()
    if (photo.value?.name !== current.name) return
    broken.value = !decoded
    loaded.value = true
  },
  { immediate: true },
)

watch([() => lightbox.slideshow, () => photo.value?.name, loaded], ([playing]) => {
  clearTimeout(slideTimer)
  if (!playing || !photo.value || isVideo(photo.value) || !loaded.value) return
  slideTimer = setTimeout(async () => {
    if (lightbox.index >= rows.value.length - 1 && !feed.value?.feed.hasNext) lightbox.index = 0
    else await go(1)
  }, SLIDE_MS)
})

watch(rows, (list, previous) => {
  const current = previous?.[lightbox.index]?.name
  if (!lightbox.open || !current || list[lightbox.index]?.name === current) return
  const moved = list.findIndex((row) => row.name === current)
  if (moved >= 0) lightbox.index = moved
})

watch(
  () => rows.value.length,
  (length) => {
    if (lightbox.open && !length) close()
    else if (lightbox.index >= length) lightbox.index = length - 1
  },
)

const HERO_MS = 280
const HERO_EASE = 'cubic-bezier(0.2, 0, 0, 1)'
const stage = ref<HTMLElement>()
const hero = reactive({ transform: '', clip: '', opacity: 1, backdrop: 1, transition: '' })
let heroDone: Promise<void> = Promise.resolve()
const settled = () => heroDone
const closing = ref(false)

const fullImage = ref<HTMLImageElement>()

function fittedPhoto(width: number, height: number) {
  const photoWidth = fullImage.value?.naturalWidth || photo.value?.width
  const photoHeight = fullImage.value?.naturalHeight || photo.value?.height
  if (!photoWidth || !photoHeight) return { width, height }
  const scale = Math.min(width / photoWidth, height / photoHeight)
  return { width: photoWidth * scale, height: photoHeight * scale }
}

function outsidePhoto(x: number, y: number) {
  const current = photo.value
  const box = stage.value?.getBoundingClientRect()
  if (!current || !box) return false
  if (isVideo(current)) {
    const rect = stage.value?.querySelector('video')?.getBoundingClientRect()
    return Boolean(rect) && (x < rect!.left || x > rect!.right || y < rect!.top || y > rect!.bottom)
  }
  const { width, height } = fittedPhoto(box.width, box.height)
  return (
    Math.abs(x - (box.left + box.width / 2)) > width / 2 ||
    Math.abs(y - (box.top + box.height / 2)) > height / 2
  )
}

function tileFrame() {
  const current = photo.value
  const box = stage.value?.getBoundingClientRect()
  const tile = current && document.querySelector<HTMLElement>(`[data-photo="${CSS.escape(current.name)}"]`)
  if (!current?.width || !current.height || !box?.width || !tile) return null
  const rect = tile.getBoundingClientRect()
  if (rect.bottom < 0 || rect.top > window.innerHeight) return null
  const ratio = current.width / current.height
  const fitWidth = Math.min(box.width, box.height * ratio)
  const fitHeight = fitWidth / ratio
  const scale = Math.max(rect.width / fitWidth, rect.height / fitHeight)
  const insetX = Math.max(0, (box.width - rect.width / scale) / 2)
  const insetY = Math.max(0, (box.height - rect.height / scale) / 2)
  return {
    transform: `translate(${rect.left + rect.width / 2 - (box.left + box.width / 2)}px, ${rect.top + rect.height / 2 - (box.top + box.height / 2)}px) scale(${scale})`,
    clip: `inset(${insetY}px ${insetX}px round ${8 / scale}px)`,
  }
}

const heroTransition = `transform ${HERO_MS}ms ${HERO_EASE}, clip-path ${HERO_MS}ms ${HERO_EASE}, opacity ${HERO_MS}ms`
const reducedMotion = () => window.matchMedia('(prefers-reduced-motion: reduce)').matches

async function heroIn() {
  Object.assign(hero, { transform: '', clip: '', opacity: 1, backdrop: 1, transition: '' })
  if (reducedMotion()) return
  heroDone = new Promise((resolve) => setTimeout(resolve, HERO_MS + 40))
  await nextTick()
  const frame = tileFrame()
  Object.assign(hero, frame ? { ...frame, backdrop: 0 } : { opacity: 0, backdrop: 0 })
  requestAnimationFrame(() =>
    requestAnimationFrame(() =>
      Object.assign(hero, {
        transform: '',
        clip: 'inset(0px 0px round 0px)',
        opacity: 1,
        backdrop: 1,
        transition: heroTransition,
      }),
    ),
  )
}

function finishClose() {
  closing.value = false
  lightbox.open = false
  lightbox.slideshow = false
}

function close() {
  if (closing.value || !lightbox.open) return
  if (reducedMotion() || gestures.state.scale > 1) return finishClose()
  closing.value = true
  const frame = tileFrame()
  Object.assign(hero, { transition: heroTransition, backdrop: 0, ...(frame ?? { opacity: 0 }) })
  setTimeout(finishClose, HERO_MS)
}

const chrome = ref(true)
const actionBar = ref<HTMLElement>()
useBottomBar(actionBar, () => !lightbox.slideshow && chrome.value && !lightbox.showInfo)
useBackClose(() => lightbox.open && !closing.value, close)
useBackClose(
  () => lightbox.open && lightbox.showInfo && phone.value,
  () => (lightbox.showInfo = false),
)
const PRELOAD_LIMIT = 8 * 1024 * 1024
const dataSaver = () => Boolean((navigator as { connection?: { saveData?: boolean } }).connection?.saveData)
const neighbour = (step: number) => {
  const row = rows.value[lightbox.index + step]
  return isWaiting(row) ? undefined : row
}
const ready = reactive(new Set<string>())

function readySource(row: Photo) {
  const url = ready.has(row.name) ? contentUrl(row.name, row.album) : undefined
  return url === 'data:,' ? undefined : url
}

async function prepareNeighbour(next: Photo) {
  if (next.encrypted) {
    if (next.download === 0 || (!next.screen && next.file_size > PRELOAD_LIMIT) || dataSaver()) return
    await prepareScreen(next.name, next.album)
  }
  const image = new Image()
  image.src = contentUrl(next.name, next.album)
  await image.decode()
  ready.add(next.name)
}

const stillClass = (row: Photo) => (unsureStill(row) ? 'object-cover blur-2xl' : 'object-contain')
let heading = 1
watch(
  () => lightbox.open && loaded.value && lightbox.index,
  async (index) => {
    if (!lightbox.open || !loaded.value) return
    for (const step of [heading, -heading]) {
      if (lightbox.index !== index) return
      const next = neighbour(step)
      if (next && !isVideo(next)) await prepareNeighbour(next).catch(() => {})
    }
  },
)
const dismiss = () => (phone.value && lightbox.showInfo ? (lightbox.showInfo = false) : close())
const gestures = useViewerGestures({
  canPrevious: () => lightbox.index > 0,
  canNext: () => lightbox.index < rows.value.length - 1 || Boolean(feed.value?.feed.hasNext),
  onPrevious: () => go(-1),
  onNext: () => go(1),
  onClose: finishClose,
  onDismiss: dismiss,
  onInfo: () => (lightbox.showInfo = true),
  onTap: () =>
    phone.value && lightbox.showInfo
      ? (lightbox.showInfo = false)
      : (chrome.value = videoEl.value?.paused || !chrome.value),
  onBackdropClick: (event) => {
    if (!outsidePhoto(event.clientX, event.clientY)) return false
    dismiss()
    return true
  },
  zoomable: () => Boolean(photo.value && !isVideo(photo.value)),
  stage: () => stage.value,
  fitted: fittedPhoto,
})
watch(
  () => [photo.value?.name, lightbox.open],
  () => gestures.reset(),
)
watch(
  () => gestures.state.scale > 1.2,
  async (zoomed) => {
    const current = photo.value
    if (!zoomed || !current || (current.encrypted && current.download === 0)) return
    if (current.encrypted) await prepareView(current.name, current.album).catch(() => {})
    if (photo.value?.name === current.name) sharp.value = true
  },
)

if (import.meta.env.VITE_NATIVE)
  watch([() => lightbox.open && !lightbox.showInfo, chrome], ([open, visible]) =>
    import('../native/bars').then(({ viewerBars }) => viewerBars(open, visible)),
  )

watch(
  () => lightbox.open,
  (open) => {
    const last = rows.value[lightbox.index]?.name
    if (!open && last)
      nextTick(() => document.querySelector<HTMLElement>(`[data-photo="${last}"]`)?.focus({ preventScroll: true }))
    playOnOpen = open ? last : undefined
    if (open) heroIn()
    else if (phone.value) lightbox.showInfo = false
    if (!open && feed.value?.feed.method === 'favourites')
      feed.value.remove(rows.value.filter((row) => !row.is_favourite).map((row) => row.name))
    if (open) chrome.value = true
  },
  { immediate: true },
)

function photoAddress(name?: string | false) {
  const url = new URL(window.location.href)
  if (name) url.searchParams.set('photo', name)
  else url.searchParams.delete('photo')
  return url
}
watch(
  () => [lightbox.open && photo.value?.name, backEntry.value] as const,
  ([name]) => history.state?.photosLayer && history.replaceState(history.state, '', photoAddress(name)),
)
watch(
  addressedPhoto,
  async (name) => {
    if (!name) return
    await nextTick()
    await until(activeFeed).toBeTruthy({ timeout: 3000 })
    const handle = activeFeed.value
    if (handle) await until(() => handle.feed.loaded).toBe(true, { timeout: 8000 })
    let target = handle?.feed.rows.some((row) => row.name === name) ? handle : null
    if (!target) {
      const row = await getPhotoRow(name).catch(() => null)
      if (row) target = createStaticFeed([row])
    }
    if (addressedPhoto.value !== name) return
    addressedPhoto.value = null
    if (lightbox.open) return
    if (target) return openLightbox(target, name)
    toast.warning(__('This photo is no longer here'))
    if (history.state?.photosLayer) history.back()
  },
  { immediate: true },
)

async function toggleArchive() {
  if (!photo.value || !details.value) return
  await archive([photo.value.name], !details.value.archived)
}

async function go(step: number) {
  heading = step
  if (lightbox.index + step >= rows.value.length) {
    const current = photo.value?.name
    const source = feed.value
    await source?.loadMore()
    // Capture-date sorting can move the current photo when a page arrives.
    await nextTick()
    if (!current || source !== feed.value || current !== photo.value?.name) return
  }
  const next = lightbox.index + step
  const row = rows.value[next]
  if (!row) return
  if (isWaiting(row)) {
    const { index } = lightbox
    await openRows([row]).catch(() => {})
    if (lightbox.index !== index || rows.value[next]?.name !== row.name) return
  }
  lightbox.index = next
}

function openOriginal() {
  if (!details.value?.original) return
  lightbox.showInfo = false
  openLightbox(createStaticFeed([details.value.original]), details.value.original.name)
}

async function openCopy(name: string) {
  const previous = activeFeed.value
  notifyUploaded(true, [name])
  const row = await getPhotoRow(name).catch(() => null)
  if (!row || !lightbox.open || activeFeed.value !== previous) return
  const copy = createStaticFeed([row])
  openLightbox(copy, row.name)
  watch(
    () => lightbox.open,
    () => {
      if (activeFeed.value === copy) activeFeed.value = previous
    },
    { once: true },
  )
}

async function removeCurrent() {
  if (photo.value) await trash([photo.value.name])
}

async function deleteForever() {
  confirmForever.value = false
  if (photo.value) await removeForever([photo.value.name])
}

function stopSlideshow(event: KeyboardEvent) {
  if (!lightbox.open || !lightbox.slideshow) return
  lightbox.slideshow = false
  event.preventDefault()
  event.stopImmediatePropagation()
}

const viewing = () => lightbox.open && !lightbox.slideshow && !editing.value && !menuOpen()
useKeyboardShortcut([
  {
    combo: 'ArrowLeft',
    description: __('Previous photo'),
    group: __('Viewer'),
    enabled: viewing,
    handler: () => go(-1),
  },
  {
    combo: 'ArrowRight',
    description: __('Next photo'),
    group: __('Viewer'),
    enabled: viewing,
    handler: () => go(1),
  },
  {
    combo: 'I',
    description: __('Show or hide info'),
    group: __('Viewer'),
    enabled: viewing,
    handler: () => (lightbox.showInfo = !lightbox.showInfo),
  },
  {
    combo: 'F',
    description: __('Favourite'),
    group: __('Viewer'),
    enabled: () => viewing() && inDrive.value,
    handler: () => photo.value && toggleFavourite([photo.value]),
  },
  {
    combo: 'S',
    description: __('Start slideshow'),
    group: __('Viewer'),
    enabled: viewing,
    handler: () => (lightbox.slideshow = true),
  },
  { combo: 'Escape', description: __('Close'), group: __('Viewer'), enabled: viewing, handler: dismiss },
  {
    combo: 'Equal',
    description: __('Zoom in'),
    group: __('Viewer'),
    enabled: viewing,
    handler: () => gestures.zoomIn(),
  },
  {
    combo: 'Minus',
    description: __('Zoom out'),
    group: __('Viewer'),
    enabled: viewing,
    handler: () => gestures.zoomOut(),
  },
  {
    combo: 'Digit0',
    description: __('Fit to screen'),
    group: __('Viewer'),
    enabled: viewing,
    handler: () => gestures.zoomReset(),
  },
])

onMounted(() => {
  window.addEventListener('keydown', stopSlideshow, { capture: true })
})
onBeforeUnmount(() => {
  window.removeEventListener('keydown', stopSlideshow, { capture: true })
  clearTimeout(slideTimer)
})
</script>

<style scoped>
.viewer-action {
  display: flex;
  min-width: 4rem;
  flex-direction: column;
  align-items: center;
  gap: 0.25rem;
  border-radius: 0.5rem;
  padding: 0.25rem 0.5rem;
  font-size: 0.75rem;
  color: rgb(255 255 255 / 0.9);
}
.viewer-action:active {
  background-color: rgb(255 255 255 / 0.15);
}
.lightbox-button {
  @apply size-10 items-center justify-center rounded-full text-white/90 transition-colors hover:bg-white/15 hover:text-white;
}
@media (pointer: coarse) {
  .lightbox-button {
    width: 3rem;
    height: 3rem;
  }
  .lightbox-button > svg,
  .viewer-action > svg {
    width: 1.5rem;
    height: 1.5rem;
  }
  .viewer-action {
    min-width: 4.5rem;
    padding: 0.5rem 0.75rem;
    font-size: 0.8125rem;
  }
}
.lightbox-button > *,
.viewer-action {
  filter: drop-shadow(0 1px 2px rgb(0 0 0 / 0.7));
}
</style>
