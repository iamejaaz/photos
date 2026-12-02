<template>
  <SettingsHeader :title="__('Backup')" />
  <SettingsBody>
    <div v-if="status" class="flex flex-col gap-6 pt-2">
      <div v-if="!status.signedIn" class="text-base text-ink-gray-6">
        {{ __('Backup is connecting to your account. Open this again in a moment.') }}
      </div>
      <template v-else>
        <div v-if="status.permission === 'prompt'" class="flex flex-col gap-2">
          <div class="text-p-base text-ink-gray-7">
            {{
              __(
                'To back up this phone, Frappe Photos needs access to your photos and videos. Allow all photos when your phone asks, so every photo is backed up.',
              )
            }}
          </div>
          <div>
            <Button variant="solid" @click="allow">{{ __('Allow photo access') }}</Button>
          </div>
          <div v-if="status.asksNotifications" class="text-p-base text-ink-gray-6">
            {{ __('Android then asks to show notifications, so you can see backup progress.') }}
          </div>
        </div>
        <div v-else-if="status.permission !== 'granted'" class="flex flex-col gap-2">
          <div class="text-p-base text-ink-gray-7">{{ accessHelp }}</div>
          <div>
            <Button :variant="status.permission === 'denied' ? 'solid' : 'subtle'" @click="openSettings">
              {{ status.permission === 'denied' ? __('Open settings') : __('Allow all photos') }}
            </Button>
          </div>
        </div>
        <div class="flex flex-col gap-3">
          <div class="divide-y divide-outline-gray-1">
            <SettingsRow :title="__('Back up this phone')" :description="summary">
              <Switch
                :model-value="status.enabled"
                :disabled="status.permission === 'denied' && !status.enabled"
                @update:model-value="set({ enabled: !!$event })"
              />
            </SettingsRow>
            <SettingsRow :title="__('Only on Wi-Fi')" :description="__('Saves mobile data.')">
              <Switch :model-value="status.wifiOnly" @update:model-value="set({ wifiOnly: !!$event })" />
            </SettingsRow>
            <SettingsRow :title="__('Include videos')">
              <Switch
                :model-value="status.includeVideos"
                @update:model-value="set({ includeVideos: !!$event })"
              />
            </SettingsRow>
          </div>
          <Progress v-if="status.running && status.total" :value="percent" size="lg" hint />
          <div v-if="waiting" class="text-p-base text-ink-gray-6">
            {{
              waiting === 'wifi'
                ? __(
                    'You are on mobile data and Only on Wi-Fi is on. Backup starts when you join Wi-Fi, or back up now over mobile data.',
                  )
                : __('No internet connection. Backup starts again when you are back online.')
            }}
          </div>
          <ErrorMessage
            v-else-if="status.lastError && !status.running"
            :message="errorText(status.lastError)"
          />
          <div v-if="finished" class="text-base text-ink-gray-8">
            {{
              status.backedUp === 1
                ? __('The 1 item on this phone is backed up.')
                : __('All {0} items on this phone are backed up.', [status.backedUp])
            }}
          </div>
          <div v-else-if="upToDate" class="text-base text-ink-gray-8">
            {{ __('The photos you selected are backed up.') }}
          </div>
          <div class="flex flex-wrap gap-2">
            <Button v-if="upToDate" variant="solid" @click="seePhotos">{{ __('See your photos') }}</Button>
            <Button
              v-if="!status.running"
              :disabled="!status.enabled || !canBackUp(status) || waiting === 'internet'"
              @click="runNow"
            >
              {{ waiting === 'wifi' ? __('Back up now over mobile data') : __('Back up now') }}
            </Button>
          </div>
        </div>
        <div
          v-if="
            status.backedUp &&
            !status.running &&
            status.done >= status.total &&
            status.permission !== 'prompt' &&
            status.permission !== 'denied'
          "
          class="flex flex-col gap-2"
        >
          <div class="text-base font-medium text-ink-gray-8">{{ __('Free up space') }}</div>
          <div class="text-p-base text-ink-gray-6">
            {{ __('Remove backed-up photos from this phone. They stay in your library.') }}
          </div>
          <div class="flex items-center gap-3">
            <Button v-if="!freeable" :loading="checking" :disabled="status.network === 'none'" @click="check">
              {{ __('Check this phone') }}
            </Button>
            <Button v-else-if="freeable.count" :loading="freeing" @click="freeUp">{{
              __('Free up {0}', [formatBytes(freeable.bytes)])
            }}</Button>
            <span v-else class="text-base text-ink-gray-6">{{
              __('Nothing to free up.')
            }}</span>
            <span v-if="freeable?.count" class="text-base text-ink-gray-6">{{
              freeable.count === 1 ? __('1 item') : __('{0} items', [freeable.count])
            }}</span>
          </div>
        </div>
        <div v-if="status.enabled" class="break-words text-sm text-ink-gray-5">
          {{ __('Backing up to {0} · {1}', [status.user, hostOf(status.site)]) }}
        </div>
      </template>
    </div>
  </SettingsBody>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from 'vue'
import { useEventListener } from '@vueuse/core'
import {
  Button,
  ErrorMessage,
  toast,
  Progress,
  SettingsBody,
  SettingsHeader,
  SettingsRow,
  Switch,
} from 'frappe-ui'
import dayjs from 'dayjs'
import { useRouter } from 'vue-router'

import { type BackupStatus, canBackUp, photosBackup, startBackup, waitingFor } from '../../native/backup'
import { nativePlatform } from '../../native/platform'
import { formatBytes } from '../../format'
import { settings } from '../../data/dialogs'

const router = useRouter()

const status = ref<BackupStatus | null>(null)
let stop: (() => void) | undefined

photosBackup().then(async ({ plugin }) => {
  status.value = await plugin.getStatus()
  const handle = await plugin.addListener('status', (next) => (status.value = next))
  stop = () => handle.remove()
})
onBeforeUnmount(() => stop?.())

useEventListener(document, 'visibilitychange', async () => {
  if (document.visibilityState !== 'visible') return
  const { plugin } = await photosBackup()
  const before = status.value?.permission
  status.value = await plugin.getStatus()
  if ((before === 'denied' || before === 'partial') && status.value.permission === 'granted')
    status.value = await plugin.requestPermission()
})

const waiting = computed(() => (status.value ? waitingFor(status.value) : null))
const percent = computed(() =>
  status.value?.total ? Math.round((status.value.done / status.value.total) * 100) : 0,
)
const accessHelp = computed(() => {
  const ios = nativePlatform() === 'ios'
  if (status.value?.permission === 'denied')
    return ios
      ? __(
          'Frappe Photos cannot back up this phone without photo access. Open settings, tap Photos and choose Full Access.',
        )
      : __(
          'Frappe Photos cannot back up this phone without photo access. Open settings, tap Permissions, then Photos and videos, and choose Always allow all.',
        )
  return ios
    ? __(
        'Only the photos you selected are backed up. To back up every photo, open settings, tap Photos and choose Full Access.',
      )
    : __(
        'Only the photos you selected are backed up. To back up every photo, open settings, tap Permissions, then Photos and videos, and choose Always allow all.',
      )
})
const upToDate = computed(() => {
  const value = status.value
  return Boolean(
    value?.enabled &&
      canBackUp(value) &&
      !value.running &&
      value.lastRun &&
      !value.lastError &&
      !waiting.value &&
      value.done >= value.total &&
      value.backedUp,
  )
})
const finished = computed(() => upToDate.value && status.value?.permission === 'granted')
const summary = computed(() => {
  const value = status.value
  if (!value?.enabled) return __('Off')
  if (!canBackUp(value)) return __('Waiting for photo access')
  if (value.running)
    return value.total ? __('Backing up {0} of {1}', [value.done, value.total]) : __('Starting…')
  const left = value.total - value.done
  if (waiting.value === 'internet') return __('Waiting for an internet connection')
  if (waiting.value === 'wifi')
    return left > 0 ? __('{0} items waiting for Wi-Fi', [left]) : __('Waiting for Wi-Fi')
  if (left > 0) return __('{0} items waiting', [left])
  if (!value.lastRun) return __('Starting…')
  const checked = dayjs(value.lastRun).format('h:mm A')
  if (finished.value) return __('Up to date, checked at {0}', [checked])
  if (upToDate.value) return __('Selected photos backed up, checked at {0}', [checked])
  if (value.backedUp === 1) return __('1 item backed up, checked at {0}', [checked])
  if (value.backedUp) return __('{0} items backed up, checked at {1}', [value.backedUp, checked])
  return __('Up to date, checked at {0}', [checked])
})

async function set(options: Partial<Pick<BackupStatus, 'enabled' | 'wifiOnly' | 'includeVideos'>>) {
  const { plugin } = await photosBackup()
  if (options.enabled && status.value?.permission === 'prompt') {
    status.value = await plugin.requestPermission()
    if (!canBackUp(status.value)) return
  }
  status.value = await plugin.setOptions(options)
}

async function allow() {
  status.value = await startBackup()
}

async function openSettings() {
  const { plugin } = await photosBackup()
  await plugin.openSettings()
}

const hostOf = (url: string) => (url ? new URL(url).host : '')
const errorText = (error: string) =>
  /failed to connect|unable to resolve|timeout|timed out|unreachable/i.test(error)
    ? __("Can't reach {0} right now. Backup tries again by itself.", [hostOf(status.value?.site ?? '')])
    : error
const checking = ref(false)
const freeing = ref(false)
const freeable = ref<{ count: number; bytes: number } | null>(null)
watch(
  () => status.value?.backedUp,
  () => (freeable.value = null),
)

async function check() {
  checking.value = true
  try {
    const { plugin } = await photosBackup()
    freeable.value = await plugin.findFreeable()
  } catch (error) {
    toast.error((error as Error).message)
  } finally {
    checking.value = false
  }
}

async function freeUp() {
  const { plugin } = await photosBackup()
  freeing.value = true
  try {
    const freed = await plugin.freeUpSpace()
    if (!freed.count) return
    toast.success(__('Freed up {0} on this phone', [formatBytes(freed.bytes)]))
    freeable.value = null
  } catch (error) {
    toast.error((error as Error).message)
  } finally {
    freeing.value = false
  }
}

function seePhotos() {
  settings.open = false
  router.replace({ name: 'photos-home' })
}

async function runNow() {
  const { plugin } = await photosBackup()
  await plugin.runNow()
}
</script>
