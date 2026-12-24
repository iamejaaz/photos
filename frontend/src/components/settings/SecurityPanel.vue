<template>
  <SettingsHeader :title="__('Security')" />
  <SettingsBody>
    <SettingsRow v-if="native"
      :title="__('Biometric unlock')"
      :description="__('Require biometrics to unlock encrypted photos when Photos starts. Background backup continues independently.')"
    >
      <Switch :model-value="enabled" :disabled="busy || !available || !unlocked" @update:model-value="change" />
    </SettingsRow>
    <p v-if="!unlocked" class="text-p-base text-ink-gray-6">{{ __('Unlock Photos first.') }}</p>
    <p v-else-if="native && !busy && !available" class="text-p-base text-ink-gray-6">
      {{ __('Set up biometrics in your device settings and unlock Photos on this device first.') }}
    </p>
    <div v-if="unlocked" class="flex flex-col items-start gap-3 py-4 text-p-base">
      <Button v-if="canAdd" :disabled="busy" @click="addPasskey">{{ __('Create a passkey') }}</Button>
      <p>{{ __('Link another logged-in device without sharing your recovery code.') }}</p>
      <Button :disabled="busy" @click="show('link')">{{ __('Link a device') }}</Button>
      <Button v-if="!changing" :class="{ invisible: hasPassword === null }" :disabled="busy" @click="changing = true">
        {{ hasPassword ? __('Change Photos password') : __('Set a Photos password') }}
      </Button>
      <form v-else class="flex w-full max-w-sm flex-col gap-2" @submit.prevent="changePhotosPassword">
        <p>{{ __('Choose a Photos password of at least 12 characters. Your other devices will ask for it or for your passkey once.') }}</p>
        <Password v-model="newPassword" autocomplete="off" :aria-label="__('New Photos password')" :placeholder="__('New Photos password')" />
        <Password v-model="newPasswordAgain" autocomplete="off" :aria-label="__('Type it again')" :placeholder="__('Type it again')" />
        <ErrorMessage :message="passwordError" />
        <div class="flex gap-2">
          <Button type="submit" variant="solid" :loading="busy" :disabled="!newPassword">{{ __('Save password') }}</Button>
          <Button type="button" :disabled="busy" @click="cancelChange">{{ __('Cancel') }}</Button>
        </div>
      </form>
      <p v-if="!saved && (!code || code.startsWith('link-'))">{{ __('Keep a recovery code somewhere safe. If you lose all your devices, Photos cannot restore your encrypted files without it.') }}</p>
      <Button v-if="!code || code.startsWith('link-')" :disabled="busy" @click="show('recovery')">{{ __('Show recovery code') }}</Button>
      <template v-if="code">
        <p>{{ code.startsWith('link-') ? __('Type this on your other device within five minutes.') : __('Anyone with this code can open your photos.') }}</p>
        <code class="select-all break-all rounded-8 bg-surface-gray-2 p-3">{{ code }}</code>
        <Button v-if="code.startsWith('link-')" @click="copy">{{ __('Copy code') }}</Button>
        <template v-if="!code.startsWith('link-')">
          <Button @click="save">{{ native ? __('Save recovery code') : __('Download recovery code') }}</Button>
          <Button v-if="!saved" variant="ghost" @click="confirmSaved">{{ __('I saved my recovery code') }}</Button>
        </template>
        <Button @click="hide">{{ __('Hide') }}</Button>
      </template>
      <template v-if="devices.length">
        <p class="font-medium text-ink-gray-8">{{ __('Devices that opened your photos') }}</p>
        <ul class="flex w-full flex-col gap-1">
          <li v-for="row in devices" :key="row.device" class="flex items-center justify-between gap-3">
            <form v-if="renaming && row.device === deviceId()" class="flex min-w-0 flex-1 gap-2" @submit.prevent="rename">
              <TextInput v-model="newName" class="min-w-0 flex-1" :aria-label="__('Device name')" :placeholder="row.name" />
              <Button type="submit" :loading="busy">{{ __('Save') }}</Button>
            </form>
            <span v-else class="min-w-0 truncate">
              {{ row.name }}
              <span v-if="row.first" class="text-ink-gray-5">{{ __('since {0}', [dayjs(row.first).format('D MMM YYYY')]) }}</span>
            </span>
            <span class="flex shrink-0 items-center gap-2 text-ink-gray-5">
              {{ row.device === deviceId() ? __('this device') : lastActive(row.ago) }}
              <Button v-if="row.device === deviceId() && !renaming" variant="ghost" @click="renaming = true; newName = row.name">
                {{ __('Rename') }}
              </Button>
            </span>
          </li>
        </ul>
      </template>
    </div>
  </SettingsBody>
</template>

<script setup lang="ts">
import { changePassword, createLink, recoveryCode } from '../../vault/crypto'
import { privateCall } from '../../vault/transport'
import { ref, watch, onBeforeUnmount } from 'vue'
import dayjs from 'dayjs'
import { Button, ErrorMessage, Password, SettingsHeader, SettingsBody, SettingsRow, Switch, TextInput, toast } from 'frappe-ui'
import { getSessionUser } from '@/boot/session'
import { siteOrigin } from '../../native/site'
import { photosShell } from '../../native/shell'
import { createPasskey, supportsPasskeys, usedPasskey } from '../../vault/passkey'
import { activate, provisionBackup, vaultCall, vaultStatus, activeEnvelope, currentKey, unlocked } from '../../vault/session'
import { forgetDevice, remember, trustScope, trustStatus, changeBiometrics } from '../../vault/trust'
import { deviceId, lastActive, listDevices, registerDevice, renameDevice, type Device } from '../../vault/approval'

const native = Boolean(import.meta.env.VITE_NATIVE)
const code = ref('')
const devices = ref<Device[]>([])
const loadDevices = () =>
  unlocked.value &&
  registerDevice(getSessionUser())
    .catch(() => {})
    .then(() => listDevices(getSessionUser()))
    .then(
      (rows) =>
        (devices.value = rows.sort(
          (a, b) => Number(b.device === deviceId()) - Number(a.device === deviceId()) || a.ago - b.ago,
        )),
      () => {},
    )
watch(unlocked, loadDevices, { immediate: true })
const refresh = setInterval(() => document.visibilityState === 'visible' && loadDevices(), 15000)
const renaming = ref(false)
const newName = ref('')
async function rename() {
  busy.value = true
  try {
    await renameDevice(getSessionUser(), newName.value)
    await loadDevices()
    renaming.value = false
  } catch {
    toast.error(__('Could not rename this device.'))
  } finally {
    busy.value = false
  }
}
let epoch = 0
let timer: ReturnType<typeof setTimeout>
function hide() {
  epoch++
  code.value = ''
  clearTimeout(timer)
}
document.addEventListener('visibilitychange', hide)
onBeforeUnmount(() => {
  clearInterval(refresh)
  hide()
  document.removeEventListener('visibilitychange', hide)
})

async function show(kind: 'link' | 'recovery') {
  if (busy.value || !unlocked.value) return
  hide()
  busy.value = true
  const attempt = epoch
  try {
    const key = currentKey()
    const user = getSessionUser()
    const envelope = activeEnvelope()
    if (!user || key !== currentKey()) throw new Error()
    const bound = await trustScope(siteOrigin(), user, envelope)
    let text: string
    if (kind === 'link') {
      const link = await createLink(key, bound)
      if (attempt !== epoch || key !== currentKey()) return
      await privateCall('photos.api.device_link.offer', { user, link_id: link.id, packet: link.packet })
      text = 'link-' + link.code
    } else {
      text = await recoveryCode(key, envelope)
    }
    if (attempt !== epoch || key !== currentKey()) return
    code.value = text
    timer = setTimeout(hide, kind === 'link' ? 300000 : 60000)
  } catch {
    toast.error(kind === 'link' ? __('Could not link this device.') : __('Cannot display this code. For older accounts, use your original code or link another device.'))
  } finally {
    busy.value = false
  }
}

const busy = ref(false)
const available = ref(false)
const enabled = ref(false)
let scope = ''
const saved = ref(false)
const canAdd = ref(false)

async function addPasskey() {
  const user = getSessionUser()
  if (!user || busy.value || !unlocked.value) return
  busy.value = true
  hide()
  try {
    const master = currentKey()
    const envelope = activeEnvelope()
    const credential = await createPasskey(user)
    try {
      const passkey = await credential.wrap(master)
      if (currentKey() !== master || envelope !== activeEnvelope()) return
      await privateCall('photos.api.vault.add_passkey', { user, envelope, passkey })
      canAdd.value = false
      toast.success(__('Passkey added'))
    } finally {
      credential.clear()
    }
  } catch {
    toast.error(__('Could not add a passkey. Your current unlock method still works.'))
  } finally {
    busy.value = false
  }
}

const changing = ref(false)
const hasPassword = ref<boolean | null>(null)
const newPassword = ref('')
const newPasswordAgain = ref('')
const passwordError = ref('')
function cancelChange() {
  changing.value = false
  newPassword.value = newPasswordAgain.value = passwordError.value = ''
}

async function changePhotosPassword() {
  const user = getSessionUser()
  if (!user || busy.value || !unlocked.value) return
  if (newPassword.value.trim().length < 12) return (passwordError.value = __('Use at least 12 characters.'))
  if (newPassword.value !== newPasswordAgain.value) return (passwordError.value = __('The two passwords are not the same.'))
  busy.value = true
  passwordError.value = ''
  hide()
  try {
    const key = currentKey()
    const previous = activeEnvelope()
    const envelope = await changePassword(key, previous, newPassword.value)
    if (key !== currentKey() || previous !== activeEnvelope()) return
    await privateCall('photos.api.vault.rewrap', { user, previous, envelope, keep_passkey: true })
    const site = siteOrigin()
    const bound = await trustScope(site, user, envelope)
    await forgetDevice(site)
    activate(key, user, envelope)
    if (saved.value) localStorage.setItem('photos.recoverySaved:' + bound, '1')
    scope = bound
    await remember(site, bound, key, () => unlocked.value && getSessionUser() === user).catch(() =>
      toast.warning(__('Could not remember this device. It will ask for your new password next time.')),
    )
    if (native) await provisionBackup()
    hasPassword.value = true
    cancelChange()
    toast.success(__('Photos password saved'))
  } catch {
    passwordError.value = __('Could not save your Photos password. Check your connection and try again.')
  } finally {
    busy.value = false
  }
}

async function copy() {
  try {
    await navigator.clipboard.writeText(code.value)
    toast.success(__('Code copied'))
  } catch {
    toast.error(__('Could not copy. Select the code and copy it.'))
  }
}

async function save() {
  if (!unlocked.value || !code.value || code.value.startsWith('link-')) return
  try {
    currentKey()
    if (native) {
      const { plugin } = await photosShell()
      if (unlocked.value && code.value && !code.value.startsWith('link-')) await plugin.shareText({ text: code.value })
      return
    }
    const link = document.createElement('a')
    link.href = URL.createObjectURL(new Blob([code.value], { type: 'text/plain' }))
    link.download = 'Photos recovery code.txt'
    link.click()
    setTimeout(() => URL.revokeObjectURL(link.href), 1000)
  } catch {
    toast.error(__('Could not save your recovery code.'))
  }
}

function confirmSaved() {
  if (!scope || !unlocked.value) return
  localStorage.setItem('photos.recoverySaved:' + scope, '1')
  void vaultCall('saved_recovery').catch(() => {})
  saved.value = true
  hide()
}

watch(unlocked, async (open) => {
  available.value = false
  hide()
  canAdd.value = saved.value = false
  scope = ''
  if (!open) return
  busy.value = true
  try {
    const user = getSessionUser()
    const envelope = activeEnvelope()
    if (!user) return
    const bound = await trustScope(siteOrigin(), user, envelope)
    if (!unlocked.value || envelope !== activeEnvelope()) return
    scope = bound
    saved.value = !!localStorage.getItem('photos.recoverySaved:' + bound)
    if (native) {
      const status = await trustStatus(scope)
      enabled.value = status.saved && status.biometric
      available.value = status.available && status.saved
    }
    if (supportsPasskeys()) {
      const account = await vaultStatus()
      if (scope !== bound) return
      canAdd.value = account.envelope === envelope && !usedPasskey(user)
      hasPassword.value = Boolean(account.password)
    } else hasPassword.value = Boolean((await vaultStatus()).password)
  } catch {
    toast.error(__('Could not check unlock settings.'))
  } finally {
    if (hasPassword.value === null) hasPassword.value = true
    busy.value = false
  }
}, { immediate: true })

async function change(value: boolean) {
  if (busy.value || !available.value || !unlocked.value) return
  busy.value = true
  try {
    await changeBiometrics(scope, currentKey(), value)
    enabled.value = value
  } catch {
    toast.error(__('Could not change biometric unlock.'))
  } finally {
    busy.value = false
  }
}
</script>
