<template>
  <div
    ref="container"
    class="pb-10 sm:px-5"
    :class="{ 'px-3': !square }"
    @wheel="onWheel"
    @touchstart.passive="onPinchStart"
    @touchend.passive="onPinchEnd"
    @touchcancel.passive="onPinchEnd"
  >
    <div :style="{ height: `${padTop}px` }" />
    <div v-for="line in visibleLines" :key="line.key" :ref="observeLine" :data-line="line.key">
      <h2
        v-if="line.month"
        class="pb-1 pt-6 text-xl font-semibold text-ink-gray-9"
        :class="{ 'px-3': square }"
      >
        {{ line.month }}
      </h2>
      <div class="flex gap-4" :data-month="line.monthKey">
        <div
          v-for="group in line.groups"
          :key="group.key"
          class="min-w-0"
          :class="{ 'flex-1': line.groups.length === 1 }"
        >
          <div v-if="group.label" class="group/day flex h-9 items-center pt-1" :class="{ 'px-3': square }">
            <button
              v-if="!noSelect"
              class="flex shrink-0 overflow-hidden transition-all duration-200"
              :class="
                selection.size
                  ? 'w-6 opacity-100'
                  : 'w-0 opacity-0 group-hover/day:w-6 group-hover/day:opacity-100 [@media(pointer:fine)]:w-6 [@media(pointer:fine)]:opacity-40 [@media(pointer:fine)]:group-hover/day:opacity-100'
              "
              :aria-label="__('Select all from {0}', [group.label])"
              @click.stop="toggleGroup(group)"
            >
              <SelectCheck :selected="isGroupSelected(group)" />
            </button>
            <LoadingIndicator v-if="group.key === UNREAD" class="mr-1.5 size-3.5 text-ink-gray-5" />
            <span class="text-sm font-medium text-ink-gray-7">{{ group.label }}</span>
          </div>
          <div
            v-for="(row, rowIndex) in group.rows"
            :key="rowIndex"
            :class="square ? 'mb-0.5 grid gap-0.5' : 'mb-1 flex gap-1'"
            :style="
              square
                ? { gridTemplateColumns: `repeat(${columns}, minmax(0, 1fr))`, gridAutoFlow: 'dense' }
                : undefined
            "
          >
            <div
              v-for="tile in row"
              :key="tile.photo.name"
              class="group/tile relative shrink-0 cursor-pointer overflow-hidden bg-surface-gray-2 outline-none focus-visible:z-10 focus-visible:ring focus-visible:ring-outline-gray-4"
              role="button"
              tabindex="0"
              :aria-label="closed(tile.photo) ? __('Photo is loading') : tile.photo.file_name"
              :aria-pressed="selection.size ? selection.has(tile.photo.name) : undefined"
              :style="
                square
                  ? { gridColumn: `span ${tile.span}`, gridRow: `span ${tile.span}`, aspectRatio: '1' }
                  : { width: `${tile.width}px`, height: `${tile.height}px` }
              "
              :data-photo="tile.photo.name"
              @click="onTileClick($event, tile.photo)"
              @keydown.enter.self.prevent="openTile($event, tile.photo)"
              @keydown.space.self.prevent="!noSelect && toggle(tile.photo)"
              @pointerdown="touchSelect.onPress($event, tile.photo.name)"
              @contextmenu.prevent
            >
              <div
                class="absolute inset-0 overflow-hidden transition-[transform,border-radius] duration-200"
                :class="{ 'rounded-5': selection.has(tile.photo.name) }"
                :style="
                  selection.has(tile.photo.name) ? { transform: `scale(${selectedScale(tile)})` } : undefined
                "
              >
                <span v-if="tile.photo.metadata === 'unavailable'" class="absolute inset-2 text-sm text-ink-gray-8">{{ tile.photo.file_name }}</span>
                <span
                  v-else-if="tile.photo.metadata === 'retry'"
                  class="absolute inset-0 flex items-center justify-center text-ink-gray-5"
                  :title="__('Could not load. Tap to try again.')"
                ><LucideRotateCw class="size-5" /></span>
                <img
                  v-else-if="!closed(tile.photo)"
                  :src="
                    flinging && !loadedThumbs.has(tile.photo.name)
                      ? undefined
                      : thumbnailUrl(tile.photo.name, tile.photo.album)
                  "
                  :alt="tile.photo.file_name"
                  loading="lazy"
                  decoding="async"
                  draggable="false"
                  class="size-full select-none object-cover transition-opacity duration-300 [-webkit-touch-callout:none]"
                  :class="loadedThumbs.has(tile.photo.name) ? 'opacity-100' : 'opacity-0'"
                  @load="onThumbLoad($event, tile.photo.name)"
                />
                <img
                  v-if="!tile.photo.encrypted && (sharpThumbs.has(tile.photo.name) || (needsLarge(tile) && !flinging))"
                  :src="thumbnailUrl(tile.photo.name, tile.photo.album, true)"
                  alt=""
                  loading="lazy"
                  decoding="async"
                  draggable="false"
                  class="absolute inset-0 size-full select-none object-cover transition-opacity duration-300 [-webkit-touch-callout:none]"
                  :class="sharpThumbs.has(tile.photo.name) ? 'opacity-100' : 'opacity-0'"
                  @load="onSharpLoad($event, tile.photo.name)"
                />
                <div
                  v-if="isVideo(tile.photo)"
                  class="absolute right-2 top-2 flex items-center gap-1 rounded-4 bg-black/50 px-1.5 py-0.5 text-xs font-medium text-white"
                >
                  <span v-if="tile.photo.duration">{{ formatDuration(tile.photo.duration) }}</span>
                  <LucidePlay class="size-3.5 fill-current" />
                </div>
                <span
                  v-if="badge?.(tile.photo)"
                  class="absolute bottom-2 right-2 rounded-4 bg-black/50 px-1.5 py-0.5 text-xs font-medium text-white"
                >
                  {{ badge(tile.photo) }}
                </span>
                <div
                  v-if="!badge?.(tile.photo)"
                  class="absolute bottom-2 left-2 flex items-center gap-1.5 text-white drop-shadow"
                >
                  <Avatar
                    v-if="tile.photo.own === 0"
                    size="xs"
                    :image="tile.photo.owner_image ?? undefined"
                    :label="tile.photo.owner_full_name || tile.photo.owner"
                    :title="__('From {0}', [tile.photo.owner_full_name || tile.photo.owner])"
                  />
                  <LucideStar v-if="tile.photo.is_favourite" class="size-4 fill-white" />
                  <LucideSlidersHorizontal
                    v-if="tile.photo.edited_from"
                    class="size-4"
                    role="img"
                    :aria-label="__('Edited')"
                  />
                </div>
              </div>
              <div
                class="pointer-events-none absolute inset-x-0 top-0 h-14 bg-gradient-to-b from-black/40 to-transparent transition-opacity"
                :class="
                  selection.size && !selection.has(tile.photo.name)
                    ? 'opacity-100'
                    : 'opacity-0 group-hover/tile:opacity-100'
                "
              />
              <button
                v-if="!noSelect"
                class="absolute left-2 top-2 rounded-full transition-opacity"
                :class="
                  selection.size
                    ? 'opacity-100'
                    : 'opacity-0 group-hover/tile:opacity-100 [@media(pointer:coarse)]:pointer-events-none'
                "
                :aria-label="selection.has(tile.photo.name) ? __('Deselect') : __('Select')"
                tabindex="-1"
                @click.stop="toggle(tile.photo, $event)"
              >
                <SelectCheck :selected="selection.has(tile.photo.name)" on-photo />
              </button>
            </div>
          </div>
        </div>
      </div>
    </div>
    <div :style="{ height: `${padBottom}px` }" />

    <div ref="sentinel" class="h-px" />
    <LoadFailed
      v-if="handle.feed.error && !handle.feed.rows.length"
      :retrying="handle.feed.loading"
      @retry="handle.reload()"
    />
    <div v-else-if="handle.feed.loading || settling" class="flex justify-center py-8">
      <LoadingIndicator class="size-5 text-ink-gray-5" />
    </div>
    <div v-else-if="handle.feed.error" class="flex items-center justify-center gap-3 py-6">
      <span class="text-base text-ink-gray-6">{{ __("Could not load more") }}</span>
      <Button variant="subtle" @click="handle.retryMore()">{{ __('Try again') }}</Button>
    </div>
    <div
      v-else-if="handle.feed.loaded && !handle.feed.rows.length"
      class="flex flex-col items-center justify-center gap-3 px-6 py-24 text-center"
    >
      <div class="flex size-14 items-center justify-center rounded-full bg-surface-gray-2">
        <component :is="locked ? LucideLock : emptyIcon" class="size-6 text-ink-gray-6" />
      </div>
      <div class="text-lg font-medium text-ink-gray-8">
        {{ locked ? __('Your photos are locked on this device') : emptyTitle }}
      </div>
      <div v-if="!locked" class="max-w-sm text-base text-ink-gray-5">{{ emptyText }}</div>
      <Button v-if="locked" class="mt-2" variant="solid" size="md" @click="requestUnlock()">
        {{ __('Unlock photos') }}
      </Button>
      <slot v-else name="empty-action" />
    </div>
  </div>
</template>

<script setup lang="ts">
import {
  type Component,
  computed,
  nextTick,
  onActivated,
  onBeforeUnmount,
  onDeactivated,
  onMounted,
  reactive,
  ref,
  watch,
} from 'vue'
import { useEventListener, useResizeObserver } from '@vueuse/core'
import { Avatar, Button, LoadingIndicator, shellScrollContainer, useKeyboardShortcut } from 'frappe-ui'
import LucideRotateCw from '~icons/lucide/rotate-cw'
import LucidePlay from '~icons/lucide/play'
import LucideSlidersHorizontal from '~icons/lucide/sliders-horizontal'
import LucideStar from '~icons/lucide/star'

import { type Photo, isVideo } from '../resources/photos'
import { thumbnailUrl } from '../resources/media'
import SelectCheck from './SelectCheck.vue'
import LucideLock from '~icons/lucide/lock'
import { mayBeLocked, requestUnlock, settling, unlocked } from '../vault/session'
import { UNREAD, dayGroups } from '../utils'
import { isOpening, isWaiting, late, openRows } from '../vault/media'
import { offline, slowSite, within } from '../native/offline'
import LoadFailed from './LoadFailed.vue'
import { useTouchSelect } from '../composables/useTouchSelect'
import { type FeedHandle, activeFeed, gridNav } from '../data/feed'
import { changeZoom, zoom } from '../data/prefs'
import { lightbox, openLightbox } from '../data/viewer'
import { selection } from '../data/selection'

const locked = computed(() => mayBeLocked.value && !unlocked.value && !settling.value)
const props = defineProps<{
  handle: FeedHandle
  emptyTitle: string
  emptyText: string
  emptyIcon: Component
  groupBy?: 'taken' | 'added' | 'size'
  monthHeaders?: boolean
  dense?: boolean
  noSelect?: boolean
  badge?: (photo: Photo) => string | undefined
}>()

interface Tile {
  photo: Photo
  width: number
  height: number
  span?: number
}
interface Group {
  key: string
  label: string
  month: string | null
  photos: Photo[]
  rows: Tile[][]
}
interface Line {
  key: string
  month: string | null
  groups: Group[]
  packable: boolean
  monthKey: string
}

const GAP = 4
const DAY_GAP = 16
const container = ref<HTMLElement>()
const sentinel = ref<HTMLElement>()
let visible = true
const width = ref(0)
const loadedThumbs = new Set<string>()
const sharpThumbs = new Set<string>()
let lastClicked: string | null = null

useResizeObserver(container, (entries) => {
  const next = Math.floor(entries[0].contentRect.width)
  if (next) requestAnimationFrame(() => (width.value = next))
})

const targetHeight = computed(() => (width.value < 1100 ? 180 : 220) * zoom.value)
const square = computed(() => width.value > 0 && width.value < 640)
const columns = computed(() => Math.min(8, Math.max(2, Math.round(4 / zoom.value))))

const DENSE_ROWS = 12
const groups = computed(() => {
  const rows = props.handle.feed.rows
  if (props.groupBy === 'size' && !square.value)
    return justify(rows).rows.map((tiles) => ({
      key: `row-${tiles[0].photo.name}`,
      label: '',
      month: null,
      photos: tiles.map((tile) => tile.photo),
    }))
  if (props.groupBy !== 'size' && (!props.dense || !square.value))
    return dayGroups(rows, props.groupBy, props.monthHeaders)
  const size = columns.value * DENSE_ROWS
  return Array.from({ length: Math.ceil(rows.length / size) }, (_, index) => ({
    key: `dense-${index}`,
    label: '',
    month: null,
    photos: rows.slice(index * size, (index + 1) * size),
  }))
})

const lines = computed<Line[]>(() => {
  const result: Line[] = []
  let used = 0
  for (const day of groups.value) {
    const { rows, open } = justify(day.photos)
    const group = { ...day, rows }
    const natural = !square.value && rows.length === 1 && open ? rowWidth(rows[0]) : null
    const current = result[result.length - 1]
    if (natural !== null && current?.packable && !day.month && used + DAY_GAP + natural <= width.value) {
      current.groups.push(group)
      used += DAY_GAP + natural
      continue
    }
    result.push({
      key: day.key,
      month: day.month,
      monthKey: day.key.slice(0, 7),
      groups: [group],
      packable: natural !== null,
    })
    used = natural ?? width.value
  }
  return result
})

function rowWidth(row: Tile[]) {
  return row.reduce((sum, tile) => sum + tile.width, 0) + GAP * (row.length - 1)
}

const flat = computed(() => props.handle.feed.rows)
const touchSelect = useTouchSelect({ names: () => flat.value.map((row) => row.name), selection, disabled: () => props.noSelect })

function justify(photos: Photo[]): { rows: Tile[][]; open: boolean } {
  const available = width.value
  if (!available) return { rows: [], open: false }
  const rows: Tile[][] = []
  if (square.value) {
    const heroes = columns.value >= 3 && !props.dense ? Math.floor(photos.length / 6) : 0
    let used = 0
    const tiles = photos.map((photo) => {
      const hero = used < heroes && Boolean(photo.is_favourite || (isVideo(photo) && used === 0 && !late.has(photo.name)))
      if (hero) used++
      return { photo, width: 0, height: 0, span: hero ? 2 : 1 }
    })
    return { rows: [tiles], open: false }
  }
  let current: Photo[] = []
  let ratioSum = 0
  for (const photo of photos) {
    current.push(photo)
    ratioSum += ratio(photo)
    const rowWidth = ratioSum * targetHeight.value + GAP * (current.length - 1)
    if (rowWidth >= available) {
      const height = (available - GAP * (current.length - 1)) / ratioSum
      rows.push(current.map((p) => ({ photo: p, width: ratio(p) * height, height })))
      current = []
      ratioSum = 0
    }
  }
  if (current.length) {
    const height = targetHeight.value
    rows.push(current.map((p) => ({ photo: p, width: ratio(p) * height, height })))
  }
  return { rows, open: current.length > 0 }
}

function ratio(photo: Photo) {
  if (!photo.width || !photo.height) return 1
  return Math.min(2.5, Math.max(0.6, photo.width / photo.height))
}

function formatDuration(seconds: number) {
  const total = Math.round(seconds)
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, '0')}`
}

function toggle(photo: Photo, event?: MouseEvent | KeyboardEvent) {
  if (event?.shiftKey && lastClicked) {
    const names = flat.value.map((row) => row.name)
    const [a, b] = [names.indexOf(lastClicked), names.indexOf(photo.name)].sort((x, y) => x - y)
    if (a > -1) {
      names.slice(a, b + 1).forEach((name) => selection.add(name))
      lastClicked = photo.name
      return
    }
  }
  if (selection.has(photo.name)) selection.delete(photo.name)
  else selection.add(photo.name)
  lastClicked = photo.name
}

const ZOOM_STEP = 0.2
const MOVE_MS = 220
const SETTLE_MS = 200
const MIN_SCALE = 0.9
const SHRINK_AT = 0.97
const MAX_SCALE = 1.6
const EASE = 'cubic-bezier(0.2, 0, 0, 1)'
const live = { k: 1, x: 0, y: 0 }
let gesture: { start: number; k: number; x: number; y: number; px: number; py: number } | null = null
let busy = false

function origin() {
  const rect = container.value!.getBoundingClientRect()
  return { x: rect.left - live.x, y: rect.top - live.y }
}

function fillWidth() {
  const width = container.value?.offsetWidth ?? 0
  const spare = width - live.k * width
  live.x = spare >= 0 ? spare / 2 : Math.min(0, Math.max(spare, live.x))
}

function applyLive(settle = false) {
  const el = container.value
  if (!el) return
  fillWidth()
  const identity = live.k === 1 && !live.x && !live.y
  el.style.transition = settle ? `transform ${SETTLE_MS}ms ${EASE}` : ''
  el.style.transformOrigin = '0 0'
  el.style.transform = identity ? '' : `translate(${live.x}px, ${live.y}px) scale(${live.k})`
  el.style.willChange = identity && !settle ? '' : 'transform'
}

function beginZoom(start: number, px: number, py: number) {
  if (!container.value) return
  gesture = { start, k: live.k, x: live.x, y: live.y, px, py }
}

function updateZoom(current: number) {
  if (!gesture || busy) return
  const ratio = current / gesture.start
  const k = Math.min(MAX_SCALE, Math.max(MIN_SCALE, gesture.k * ratio))
  const c = origin()
  const rx = gesture.px - c.x
  const ry = gesture.py - c.y
  const step = k / gesture.k
  live.k = k
  live.x = rx - step * (rx - gesture.x)
  live.y = ry - step * (ry - gesture.y)
  applyLive()
  const target = nextLevel(k)
  if (target !== null) commitZoom(target, current)
}

function endZoom() {
  if (!gesture) return
  const { px, py } = gesture
  gesture = null
  const el = container.value
  if (!el) return
  const c = origin()
  const layoutY = (py - c.y - live.y) / live.k
  const settleY = py - c.y - layoutY
  live.k = 1
  live.x = 0
  live.y = settleY
  applyLive(true)
  setTimeout(() => {
    if (gesture) return
    const scroller = scrollParent(el)
    const before = scroller.scrollTop
    scroller.scrollBy(0, -live.y)
    live.y += scroller.scrollTop - before
    applyLive()
    if (live.y) {
      live.y = 0
      applyLive(true)
    }
  }, SETTLE_MS)
}

function commitZoom(target: number, current: number) {
  const el = container.value
  if (!el || !gesture) return false
  const { px, py } = gesture
  const tiles = () => [...el.querySelectorAll<HTMLElement>('[data-photo]')]
  const before = new Map(tiles().map((tile) => [tile.dataset.photo!, tile.getBoundingClientRect()]))
  const anchor =
    [...before].find(([, r]) => px >= r.left && px <= r.right && py >= r.top && py <= r.bottom) ??
    [...before].sort(
      ([, a], [, b]) => Math.hypot(a.left - px, a.top - py) - Math.hypot(b.left - px, b.top - py),
    )[0]
  const previous = zoom.value
  changeZoom(target - zoom.value)
  if (zoom.value === previous || !anchor) return false
  busy = true
  nextTick(() => {
    const tile = el.querySelector<HTMLElement>(`[data-photo="${CSS.escape(anchor[0])}"]`)
    if (tile) {
      const now = tile.getBoundingClientRect()
      const c = origin()
      const layoutX = (now.left - c.x - live.x) / live.k
      const layoutY = (now.top - c.y - live.y) / live.k
      live.k = Math.min(MAX_SCALE, Math.max(MIN_SCALE, (live.k * anchor[1].width) / now.width))
      live.x = anchor[1].left - c.x - live.k * layoutX
      live.y = anchor[1].top - c.y - live.k * layoutY
      const scroller = scrollParent(el)
      const top = scroller.scrollTop
      scroller.scrollBy(0, -live.y)
      live.y += scroller.scrollTop - top
      applyLive()
    }
    for (const node of tiles()) {
      const now = node.getBoundingClientRect()
      if (now.bottom < 0 || now.top > window.innerHeight) continue
      const old = before.get(node.dataset.photo!)
      const near = old && Math.hypot(old.left - now.left, old.top - now.top) < now.height * 2
      node.animate(
        near
          ? [
              {
                transformOrigin: '0 0',
                transform: `translate(${(old.left - now.left) / live.k}px, ${(old.top - now.top) / live.k}px) scale(${old.width / now.width}, ${old.height / now.height})`,
              },
              { transformOrigin: '0 0', transform: 'none' },
            ]
          : [{ opacity: 0 }, { opacity: 1 }],
        { duration: MOVE_MS, easing: EASE },
      )
    }
    if (gesture) gesture = { ...gesture, start: current, k: live.k, x: live.x, y: live.y }
    busy = false
  })
  return true
}

function nextLevel(k: number) {
  if (square.value) {
    const count = columns.value
    if (k < SHRINK_AT && count < 8) return 4 / (count + 1)
    if (count > 2 && k >= count / (count - 1)) return 4 / (count - 1)
    return null
  }
  const level = zoom.value
  if (k < SHRINK_AT && level > 0.5) return level - ZOOM_STEP
  if (level < 1.8 && k >= (level + ZOOM_STEP) / level) return level + ZOOM_STEP
  return null
}

let wheelScale = 1
let wheelTimer: ReturnType<typeof setTimeout> | undefined

function onWheel(event: WheelEvent) {
  if (!event.ctrlKey && !event.metaKey) return
  event.preventDefault()
  if (!gesture) {
    wheelScale = 1
    beginZoom(1, event.clientX, event.clientY)
  }
  wheelScale *= Math.exp(-Math.max(-40, Math.min(40, event.deltaY)) * 0.01)
  updateZoom(wheelScale)
  clearTimeout(wheelTimer)
  wheelTimer = setTimeout(endZoom, 150)
}

const touchDistance = (touches: TouchList) =>
  Math.hypot(touches[0].clientX - touches[1].clientX, touches[0].clientY - touches[1].clientY)

function onPinchStart(event: TouchEvent) {
  if (event.touches.length !== 2) return
  beginZoom(
    touchDistance(event.touches),
    (event.touches[0].clientX + event.touches[1].clientX) / 2,
    (event.touches[0].clientY + event.touches[1].clientY) / 2,
  )
  container.value?.addEventListener('touchmove', onPinchMove, { passive: false })
}

function onPinchMove(event: TouchEvent) {
  if (!gesture || event.touches.length !== 2) return
  event.preventDefault()
  updateZoom(touchDistance(event.touches))
}

function onPinchEnd(event: TouchEvent) {
  if (!gesture || event.touches.length >= 2) return
  container.value?.removeEventListener('touchmove', onPinchMove)
  endZoom()
}

function onTileClick(event: MouseEvent, photo: Photo) {
  if (touchSelect.takeClick()) return
  openTile(event, photo)
}

const closed = (photo: Photo) => isWaiting(photo) || photo.metadata === 'retry'

async function openTile(event: MouseEvent | KeyboardEvent, photo: Photo) {
  if (selection.size) return toggle(photo, event)
  const tile = event.currentTarget as HTMLElement | null
  if (closed(photo)) {
    photo.metadata = 'waiting'
    await openRows([photo]).catch(() => {})
    if (closed(photo)) return
  }
  openLightbox(props.handle, photo.name, false, sharpestSrc(tile))
}

const OPEN_AT_ONCE = 48
let pumping = false
async function openVisible() {
  if (pumping) return
  pumping = true
  try {
    while (visible && !flinging.value) {
      const middle = view.top + view.height / 2
      const near: { photo: Photo; away: number }[] = []
      visibleLines.value.forEach((line, index) => {
        const at = rangeStart.value + index
        const top = offsets.value[at]
        const height = offsets.value[at + 1] - top
        for (const group of line.groups)
          group.photos.forEach((photo, place) => {
            if (isWaiting(photo) && !isOpening(photo.name)) near.push({ photo, away: Math.abs(top + (height * place) / group.photos.length - middle) })
          })
      })
      if (!near.length) break
      near.sort((a, b) => a.away - b.away)
      const job = openRows(near.slice(0, OPEN_AT_ONCE).map(({ photo }) => photo)).then(() => true)
      if (!(await within(job)))
        void job.then(() => {
          props.handle.sort()
          void openVisible()
        }, () => {})
      props.handle.sort()
      await nextTick()
    }
  } catch {
    return
  } finally {
    pumping = false
  }
}

function retryRows() {
  for (const row of flat.value) if (row.metadata === 'retry') row.metadata = 'waiting'
  void openVisible()
}

const LARGE_FROM = 640
const squareSize = computed(() => (width.value - 2 * (columns.value - 1)) / columns.value)

function needsLarge(tile: Tile) {
  if (isVideo(tile.photo)) return false
  const size = square.value ? squareSize.value * (tile.span ?? 1) : Math.max(tile.width, tile.height)
  return size * window.devicePixelRatio > LARGE_FROM
}

const SELECTED_MARGIN = 10

function selectedScale(tile: Tile) {
  const size = square.value ? squareSize.value * (tile.span ?? 1) : Math.min(tile.width, tile.height)
  return Math.max(0.84, 1 - (2 * SELECTED_MARGIN) / size)
}

function onThumbLoad(event: Event, name: string) {
  loadedThumbs.add(name)
  ;(event.target as HTMLElement).classList.replace('opacity-0', 'opacity-100')
}

function sharpestSrc(tile: HTMLElement | null) {
  return (
    (
      tile?.querySelector<HTMLImageElement>('img.opacity-100:last-of-type') ??
      tile?.querySelector<HTMLImageElement>('img')
    )?.currentSrc || undefined
  )
}

function onSharpLoad(event: Event, name: string) {
  sharpThumbs.add(name)
  ;(event.target as HTMLElement).classList.replace('opacity-0', 'opacity-100')
}

const OVERSCAN = 1.5
const FLING_SPEED = 3
const FLING_SETTLE_MS = 120
const MONTH_HEADER = 56
const DAY_HEADER = 36
const measured = new Map<string, number>()
const measuredVersion = ref(0)
const view = reactive({ top: 0, height: window.innerHeight })
let measureFrame = 0
const flinging = ref(false)
let lastView = { top: 0, time: 0 }
let flingTimer: ReturnType<typeof setTimeout> | undefined
let savedScroll = 0
let lastScroll = 0

function estimate(line: Line) {
  let height = line.month ? MONTH_HEADER : 0
  let tallest = 0
  for (const group of line.groups) {
    let rows = group.label ? DAY_HEADER : 0
    if (square.value) {
      const cells = group.rows[0]?.reduce((sum, tile) => sum + (tile.span ?? 1) ** 2, 0) ?? 0
      rows += Math.ceil(cells / columns.value) * (squareSize.value + 2)
    } else rows += group.rows.reduce((sum, row) => sum + (row[0]?.height ?? 0) + GAP, 0)
    tallest = Math.max(tallest, rows)
  }
  return height + tallest
}

const offsets = computed(() => {
  void measuredVersion.value
  const result = [0]
  for (const line of lines.value)
    result.push(result[result.length - 1] + (measured.get(sizeKey(line)) ?? estimate(line)))
  return result
})

const sizeKey = (line: Line) =>
  `${width.value}:${zoom.value}:${line.key}:${line.groups.map((g) => g.photos.length).join(',')}`

function lineAt(y: number) {
  const list = offsets.value
  let low = 0
  let high = list.length - 1
  while (low < high) {
    const middle = (low + high + 1) >> 1
    if (list[middle] <= y) low = middle
    else high = middle - 1
  }
  return Math.min(low, Math.max(0, lines.value.length - 1))
}

const rangeStart = computed(() => lineAt(view.top - view.height * OVERSCAN))
const rangeEnd = computed(() => lineAt(view.top + view.height * (1 + OVERSCAN)) + 1)
const range = computed(() => [rangeStart.value, rangeEnd.value])
const visibleLines = computed(() => lines.value.slice(range.value[0], range.value[1]))
const padTop = computed(() => offsets.value[range.value[0]] ?? 0)
const padBottom = computed(() => {
  const list = offsets.value
  return Math.max(0, list[list.length - 1] - (list[range.value[1]] ?? list[list.length - 1]))
})

const lineByKey = computed(() => new Map(lines.value.map((line) => [line.key, line])))
const lineObserver = new ResizeObserver((entries) => {
  let changed = false
  for (const entry of entries) {
    const key = (entry.target as HTMLElement).dataset.line
    const line = key && lineByKey.value.get(key)
    if (!line) continue
    const height = (entry.target as HTMLElement).offsetHeight
    if (height && measured.get(sizeKey(line)) !== height) {
      measured.set(sizeKey(line), height)
      changed = true
    }
  }
  if (changed && !bumpFrame)
    bumpFrame = requestAnimationFrame(() => {
      bumpFrame = 0
      measuredVersion.value++
      for (const element of observed) {
        if (element.isConnected) continue
        lineObserver.unobserve(element)
        observed.delete(element)
      }
    })
})
const observed = new Set<HTMLElement>()
let bumpFrame = 0

function observeLine(element: unknown) {
  if (!(element instanceof HTMLElement) || observed.has(element)) return
  observed.add(element)
  lineObserver.observe(element)
}

function updateView() {
  measureFrame = 0
  if (!container.value) return
  view.top = -container.value.getBoundingClientRect().top
  view.height = window.innerHeight
  const now = performance.now()
  if (Math.abs(view.top - lastView.top) / Math.max(1, now - lastView.time) > FLING_SPEED) {
    flinging.value = true
    clearTimeout(flingTimer)
    flingTimer = setTimeout(() => (flinging.value = false), FLING_SETTLE_MS)
  }
  lastView = { top: view.top, time: now }
  if (activeFeed.value === props.handle) gridNav.month = lines.value[lineAt(view.top + 80)]?.monthKey ?? ''
}

function onScroll() {
  lastScroll = shellScrollContainer.value?.scrollTop ?? lastScroll
  if (visible && !measureFrame) measureFrame = requestAnimationFrame(updateView)
}

function scrollParent(element: HTMLElement | undefined) {
  for (let node = element?.parentElement; node; node = node.parentElement) {
    if (/(auto|scroll)/.test(getComputedStyle(node).overflowY) && node.scrollHeight > node.clientHeight)
      return node
  }
  return document.scrollingElement as HTMLElement
}

let jumps = 0
async function jumpToMonth(month: string, upto = 0) {
  const jump = ++jumps
  while (visible && jump === jumps) {
    const index = lines.value.findIndex((line) => line.monthKey <= month)
    if (index > -1 && (lines.value[index].monthKey === month || !props.handle.feed.hasNext)) {
      if (!container.value) return
      const scroller = scrollParent(container.value)
      const gridTop = container.value.getBoundingClientRect().top - scroller.getBoundingClientRect().top
      scroller.scrollTo({ top: scroller.scrollTop + gridTop + offsets.value[index] })
      return
    }
    if (!props.handle.feed.hasNext || props.handle.feed.error) return
    const missing = upto - props.handle.feed.rows.length
    await props.handle.loadMore(missing > 0 ? Math.min(missing + 120, 5000) : undefined)
  }
}

function isGroupSelected(group: Group) {
  return group.photos.every((photo) => selection.has(photo.name))
}

function toggleGroup(group: Group) {
  const select = !isGroupSelected(group)
  group.photos.forEach((photo) => (select ? selection.add(photo.name) : selection.delete(photo.name)))
}

async function selectAll() {
  while (visible && props.handle.feed.hasNext) await props.handle.loadMore(5000)
  if (!visible) return
  flat.value.forEach((photo) => selection.add(photo.name))
}
useKeyboardShortcut({
  combo: 'Mod+A',
  description: __('Select all'),
  group: __('Grid'),
  enabled: () => visible && !props.noSelect && !lightbox.open && flat.value.length > 0,
  handler: selectAll,
})

let observer: IntersectionObserver | null = null
function watchEnd() {
  observer?.disconnect()
  if (!visible || !sentinel.value) return
  const container = shellScrollContainer.value
  observer = new IntersectionObserver((entries) => visible && entries[0].isIntersecting && props.handle.loadMore(), {
    root: container?.contains(sentinel.value) ? container : null,
    rootMargin: '2400px',
  })
  observer.observe(sentinel.value)
}
onMounted(() => {
  activeFeed.value = props.handle
  gridNav.jump = jumpToMonth
  document.addEventListener('scroll', onScroll, { capture: true, passive: true })
  window.addEventListener('resize', onScroll)
  updateView()
  watchEnd()
  if (!props.handle.feed.loaded) props.handle.loadMore()
})
onBeforeUnmount(() => {
  visible = false
  observer?.disconnect()
  lineObserver.disconnect()
  cancelAnimationFrame(bumpFrame)
  document.removeEventListener('scroll', onScroll, { capture: true })
  window.removeEventListener('resize', onScroll)
  cancelAnimationFrame(measureFrame)
  clearTimeout(flingTimer)
  if (gridNav.jump === jumpToMonth) gridNav.jump = null
})
watch(() => lines.value.length, onScroll)
watch([visibleLines, flinging], openVisible, { immediate: true, flush: 'post' })
useEventListener(window, 'online', retryRows)
watch(() => offline.value || slowSite.value, (now) => now || retryRows())
watch(shellScrollContainer, watchEnd, { flush: 'post' })

onDeactivated(() => {
  visible = false
  observer?.disconnect()
  document.removeEventListener('scroll', onScroll, { capture: true })
  cancelAnimationFrame(measureFrame)
  measureFrame = 0
  savedScroll = lastScroll
  shellScrollContainer.value?.scrollTo({ top: 0 })
})
onActivated(async () => {
  visible = true
  void openVisible()
  watchEnd()
  activeFeed.value = props.handle
  gridNav.jump = jumpToMonth
  document.addEventListener('scroll', onScroll, { capture: true, passive: true })
  await nextTick()
  if (savedScroll) shellScrollContainer.value?.scrollTo({ top: savedScroll })
  updateView()
})

watch(
  () => Boolean(props.handle.feed.loading || props.handle.feed.partial),
  (loading) => {
    if (!visible || loading || !sentinel.value || !props.handle.feed.hasNext) return
    const rect = sentinel.value.getBoundingClientRect()
    if (rect.top < window.innerHeight + 2400) props.handle.loadMore()
  },
)
</script>
