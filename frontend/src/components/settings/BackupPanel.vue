<template>
  <SettingsHeader :title="__('Backup')" />
  <SettingsBody>
    <div v-if="status" class="flex flex-col gap-6 pt-2">
      <ErrorMessage v-if="status.storageUnavailable" :message="status.lastError" />
      <div v-else-if="!status.signedIn" class="text-base text-ink-gray-6">
        {{ __('Backup is connecting to your account. Open this again in a moment.') }}
      </div>
      <template v-else>
        <div v-if="status.permission === 'prompt'" class="flex flex-col gap-2">
          <div class="text-p-base text-ink-gray-7">
            {{
              __(
                'To back up this phone, Frappe Photos needs access to your photos. Allow all photos when your phone asks, so every photo is backed up.',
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
              <Switch :model-value="status.includeVideos" @update:model-value="set({ includeVideos: !!$event })" />
            </SettingsRow>
            <SettingsRow v-if="canBackUp(status)" :title="ios ? __('Albums') : __('Folders')">
              <Button :aria-label="foldersTitle" @click="chooseFolders">{{ __('Choose') }}</Button>
            </SettingsRow>
            <SettingsRow
              v-if="status.canFree && status.enabled && status.permission === 'granted' && status.backedUp"
              :title="__('Free up space')"
              :description="__('Remove photos from this phone that are already backed up.')"
            >
              <Button :aria-label="__('Free up space')" @click="freeSpace">{{ __('Check') }}</Button>
            </SettingsRow>
          </div>
          <Progress v-if="status.running && status.total" :value="percent" size="lg" hint />
          <ErrorMessage
            v-if="!waiting && status.lastError && !status.running"
            :message="errorText(status.lastError)"
          />
          <ErrorMessage
            v-else-if="status.attention && !status.running"
            :message="status.attention === 1 ? status.attentionReason : __('{0} items could not be backed up. {1}', [status.attention, status.attentionReason])"
          />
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
        <div v-if="status.enabled" class="break-words text-sm text-ink-gray-5">
          {{ __('Backing up to {0} · {1}', [status.user, hostOf(status.site)]) }}
        </div>
        <FreeSpace v-if="freeing" @close="freeing = false" />
        <Dialog v-model:open="choosing" :title="foldersTitle" size="sm">
          <div class="flex flex-col gap-3">
            <Checkbox
              v-for="folder in folders"
              :key="folder.id"
              :model-value="!skipped.has(folder.id)"
              :label="folderLabel(folder)"
              @update:model-value="$event ? skipped.delete(folder.id) : skipped.add(folder.id)"
            />
          </div>
        </Dialog>
      </template>
    </div>
  </SettingsBody>
</template>

<script setup lang="ts">
import { computed, reactive, ref, watch } from 'vue'
import { useEventListener } from '@vueuse/core'
import {
  Button,
  Checkbox,
  Dialog,
  ErrorMessage,
  Progress,
  SettingsBody,
  SettingsHeader,
  SettingsRow,
  Switch,
  toast,
} from 'frappe-ui'
import dayjs from 'dayjs'

import { type BackupFolder, type BackupStatus, canBackUp, leftToBackUp, photosBackup, startBackup, useBackupStatus, waitingFor } from '../../native/backup'
import { nativePlatform } from '../../native/platform'
import { useRouter } from 'vue-router'
import { requestUnlock, unlockBackup } from '../../vault/session'
import { settings } from '../../data/dialogs'
import FreeSpace from './FreeSpace.vue'

const status = useBackupStatus()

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
const ios = nativePlatform() === 'ios'
const accessHelp = computed(() => {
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
      !value.attention &&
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
  const left = leftToBackUp(value)
  if (waiting.value === 'internet') return __("You're offline")
  if (waiting.value === 'wifi')
    return left > 0 ? __('{0} items waiting for Wi-Fi', [left]) : __('Waiting for Wi-Fi')
  if (left > 0) return __('{0} items waiting', [left])
  if (!value.lastRun) return __('Starting…')
  const checked = dayjs(value.lastRun).format('h:mm\u00a0A')
  if (upToDate.value && !finished.value) return __('Some photos backed up, checked at {0}', [checked])
  if (value.backedUp === 1) return __('1 item backed up, checked at {0}', [checked])
  if (value.backedUp) return __('{0} items backed up, checked at {1}', [value.backedUp, checked])
  return __('Up to date, checked at {0}', [checked])
})

async function set(options: Partial<Pick<BackupStatus, 'enabled' | 'wifiOnly' | 'includeVideos' | 'skippedFolders'>>) {
  const { plugin } = await photosBackup()
  if (options.enabled && !(await unlockBackup())) return
  if (options.enabled && status.value?.permission === 'prompt') {
    status.value = await plugin.requestPermission()
    if (!canBackUp(status.value)) return
  }
  status.value = await plugin.setOptions(options)
}

const choosing = ref(false)
const folders = ref<BackupFolder[]>([])
const skipped = reactive(new Set<string>())
const foldersTitle = ios ? __('Albums to back up') : __('Folders to back up')
const names: Record<string, string> = { none: __('Photos not in an album'), screenshots: __('Screenshots') }
function folderLabel({ id, name, count }: BackupFolder) {
  const title = name || names[id] || __('Phone storage')
  return count ? `${title} (${count})` : title
}
async function chooseFolders() {
  const { plugin } = await photosBackup()
  try {
    const result = await plugin.getFolders()
    folders.value =
      status.value?.permission === 'granted' || !ios
        ? result.folders
        : result.folders.filter(({ id }) => id === 'screenshots')
  } catch {
    return void toast.error(ios ? __('Could not read your albums. Try again.') : __('Could not read your folders. Try again.'))
  }
  skipped.clear()
  status.value?.skippedFolders.forEach((id) => skipped.add(id))
  choosing.value = true
}
watch(choosing, (open) => {
  const before = status.value?.skippedFolders ?? []
  if (!open && (before.length !== skipped.size || before.some((id) => !skipped.has(id))))
    void set({ skippedFolders: [...skipped] })
})

async function allow() {
  if (await unlockBackup()) status.value = await startBackup()
}

const freeing = ref(false)
async function freeSpace() {
  freeing.value = await unlockBackup()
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
const router = useRouter()
function seePhotos() {
  settings.open = false
  router.push({ name: 'photos-home' })
  void requestUnlock()
}

async function runNow() {
  if (!(await unlockBackup())) return
  const { plugin } = await photosBackup()
  await plugin.runNow({ anyNetwork: true })
}
</script>
