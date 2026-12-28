<template>
  <SettingsHeader :title="__('Security')" />
  <SettingsBody>
    <SettingsRow v-if="lock" :title="__('App lock')" :description="lockHelp">
      <Select
        class="w-36"
        :aria-label="__('App lock')"
        :model-value="String(lock.delay)"
        :options="lockOptions"
        :disabled="lockBusy || (!lock.available && lock.delay < 0)"
        @update:model-value="changeLock(Number($event))"
      />
    </SettingsRow>
    <SettingsRow v-if="phones" :title="__('Phones')" :description="phonesHelp">
      <Button :disabled="signingOut" @click="askingPhones = true">{{ __('Sign out all') }}</Button>
    </SettingsRow>
    <Dialog v-model:open="askingPhones" :title="native ? __('Sign out all other phones?') : __('Sign out all phones?')" size="sm">
      <div class="flex flex-col gap-3 text-p-base text-ink-gray-7">
        <p>{{ __('Photos asks for your login again on them. Photos and keys already saved on them may stay there.') }}</p>
        <p>{{ __('Their browsers may still be logged in to this site.') }}</p>
        <p>{{ __('If a phone was lost or stolen, change your login password too.') }}</p>
      </div>
      <template #actions>
        <div class="flex justify-end gap-2">
          <Button :disabled="signingOut" @click="askingPhones = false">{{ __('Cancel') }}</Button>
          <Button variant="solid" theme="red" :loading="signingOut" @click="signOutPhones">{{ __('Sign out') }}</Button>
        </div>
      </template>
    </Dialog>
    <div v-if="!unlocked" class="flex flex-col items-start gap-3">
      <p class="text-p-base text-ink-gray-6">{{ enrolled === false ? __('Encryption is not set up yet.') : __('Unlock Photos first.') }}</p>
      <Button :disabled="settling" @click="requestUnlock()">{{ enrolled === false ? __('Set up encryption') : __('Unlock photos') }}</Button>
    </div>
    <template v-else>
      <SettingsRow
        v-if="native"
        :title="__('Biometric unlock')"
        :description="busy || available ? __('Keep the key to your photos behind your fingerprint or face. The phone passcode does not open it.') : __('Set up a fingerprint or face on this phone first.')"
      >
        <Switch :model-value="enabled" :disabled="busy || !available" @update:model-value="change" />
      </SettingsRow>
      <SettingsRow v-if="canAdd" :title="__('Passkey')" :description="__('Unlock your photos with your fingerprint or face.')">
        <Button :disabled="busy" :aria-label="__('Create a passkey')" @click="addPasskey">{{ __('Create') }}</Button>
      </SettingsRow>
      <SettingsRow :title="__('Photos password')" :description="__('Unlocks your photos on a new device.')">
        <Button
          v-if="!changing"
          :class="{ invisible: hasPassword === null }"
          :disabled="busy"
          :aria-label="hasPassword ? __('Change Photos password') : __('Set a Photos password')"
          @click="changing = true"
        >
          {{ hasPassword ? __('Change') : __('Set') }}
        </Button>
      </SettingsRow>
      <form v-if="changing" class="flex w-full max-w-sm flex-col gap-2 pb-4" @submit.prevent="changePhotosPassword">
        <Password v-model="newPassword" autocomplete="off" :aria-label="__('New Photos password')" :placeholder="__('New password, at least 12 characters')" />
        <Password v-model="newPasswordAgain" autocomplete="off" :aria-label="__('Type it again')" :placeholder="__('Type it again')" />
        <ErrorMessage :message="passwordError" />
        <p class="text-p-sm text-ink-gray-6">{{ __('Your other devices will ask you to unlock once.') }}</p>
        <div class="flex gap-2">
          <Button type="submit" variant="solid" :loading="busy" :disabled="!newPassword">{{ __('Save password') }}</Button>
          <Button type="button" :disabled="busy" @click="cancelChange">{{ __('Cancel') }}</Button>
        </div>
      </form>
      <SettingsRow :title="__('Link a device')" :description="__('Open your photos on another device with a code.')">
        <Button v-if="!linkCode" :disabled="busy" @click="show('link')">{{ __('Link') }}</Button>
        <Button v-else @click="hide">{{ __('Hide') }}</Button>
      </SettingsRow>
      <div v-if="linkCode" class="flex flex-col items-start gap-3 pb-4 text-p-base text-ink-gray-7">
        <code class="w-full select-all break-all rounded-8 bg-surface-gray-2 p-3">{{ code }}</code>
        <p>{{ __('Type this on your other device within five minutes. If asked, choose Use a code from another device.') }}</p>
        <Button @click="copy">{{ __('Copy code') }}</Button>
      </div>
      <SettingsRow :title="__('Recovery code')" :description="__('Opens your photos if you lose your devices and your password.')">
        <div class="flex items-center gap-3">
          <span v-if="unsaved && !saved" class="text-base text-ink-gray-5">{{ __('Not saved yet') }}</span>
          <Button v-if="!code || linkCode" :disabled="busy" :aria-label="__('Show recovery code')" @click="show('recovery')">{{ __('Show') }}</Button>
          <Button v-else @click="hide">{{ __('Hide') }}</Button>
        </div>
      </SettingsRow>
      <div v-if="code && !linkCode" class="flex flex-col items-start gap-3 pb-4 text-p-base text-ink-gray-7">
        <code class="w-full select-all break-all rounded-8 bg-surface-gray-2 p-3">{{ code }}</code>
        <p>{{ __('Keep it safe. Anyone with this code can open your photos.') }}</p>
        <p>{{ __('Hides after a minute or when you leave this page.') }}</p>
        <div class="flex flex-wrap gap-2">
          <Button @click="copy">{{ __('Copy code') }}</Button>
          <Button @click="save">{{ native ? __('Save recovery code') : __('Download recovery code') }}</Button>
          <Button v-if="!saved" variant="ghost" @click="confirmSaved">{{ __('I saved my recovery code') }}</Button>
        </div>
      </div>
      <SettingsRow :title="__('Key numbers')" :description="__('Compare them with a friend to be sure you share with the right person.')">
        <Button @click="toggleNumbers">{{ numbers ? __('Hide') : __('Show') }}</Button>
      </SettingsRow>
      <ul v-if="numbers" class="flex flex-col gap-3 pb-4 text-p-base">
        <li v-for="row in numbers" :key="row.user" class="flex flex-col">
          <span class="break-all text-ink-gray-6">{{ row.user === getSessionUser() ? __('You') : row.user }}</span>
          <span class="select-all tabular-nums text-ink-gray-8">{{ row.number }}</span>
        </li>
      </ul>
      <div v-if="devices.length" class="flex flex-col gap-3 py-4 text-p-base">
        <p class="font-medium text-ink-gray-8">{{ __('Devices that opened your photos') }}</p>
        <ul class="flex w-full flex-col gap-1">
          <li v-for="row in devices" :key="row.device" class="flex items-center justify-between gap-3">
            <form v-if="renaming && row.device === deviceId()" class="flex min-w-0 flex-1 gap-2" @submit.prevent="rename">
              <TextInput v-model="newName" class="min-w-0 flex-1" :aria-label="__('Device name')" :placeholder="row.name" />
              <Button type="submit" :loading="busy">{{ __('Save') }}</Button>
            </form>
            <span v-else class="min-w-0">
              <span class="block truncate">{{ row.name }}</span>
              <span v-if="row.first" class="block text-sm text-ink-gray-5">{{ __('since {0}', [dayjs(row.first).format('D MMM YYYY')]) }}</span>
            </span>
            <span class="flex shrink-0 items-center gap-2 text-ink-gray-5">
              {{ row.device === deviceId() ? __('this device') : lastActive(row.ago) }}
              <Button v-if="row.device === deviceId() && !renaming" variant="ghost" @click="renaming = true; newName = row.name">
                {{ __('Rename') }}
              </Button>
              <Button
                v-else-if="row.device !== deviceId() && row.linked !== undefined"
                variant="ghost"
                :aria-label="__('Sign out {0}', [row.name])"
                @click="leaving = row; asking = true"
              >
                {{ __('Sign out') }}
              </Button>
            </span>
          </li>
        </ul>
      </div>
      <Dialog
        v-model:open="asking"
        :title="leaving?.linked === false ? __('This device cannot be signed out from here') : __('Sign out {0}?', [leaving?.name ?? ''])"
        size="sm"
      >
        <p v-if="leaving?.linked === false" class="text-p-base text-ink-gray-7">
          {{ __('If it is a phone, use Sign out all next to Phones. If it is a browser, change your login password and log out all sessions.') }}
        </p>
        <div v-else class="flex flex-col gap-3 text-p-base text-ink-gray-7">
          <p>{{ __('It is signed out right away. Photos and keys already saved on it may stay there.') }}</p>
          <p v-if="leaving?.app">{{ __('Its browser may still be logged in to this site.') }}</p>
          <p v-if="leaving?.backup_unlinked">{{ __('Its backup may keep running until Photos is opened on it.') }}</p>
          <p>{{ __('If it was lost or stolen, change your login password too.') }}</p>
        </div>
        <template #actions>
          <div class="flex justify-end gap-2">
            <Button :disabled="signingOut" @click="asking = false">{{ leaving?.linked === false ? __('Close') : __('Cancel') }}</Button>
            <Button v-if="leaving?.linked" variant="solid" theme="red" :loading="signingOut" @click="signOutDevice">{{ __('Sign out') }}</Button>
          </div>
        </template>
      </Dialog>
    </template>
  </SettingsBody>
</template>

<script setup lang="ts">
import { changePassword, createLink, keyNumber, recoveryCode } from '../../vault/crypto'
import { savedContacts } from '../../vault/contacts'
import { privateCall } from '../../vault/transport'
import { computed, ref, watch, onBeforeUnmount } from 'vue'
import dayjs from 'dayjs'
import { Button, Dialog, ErrorMessage, Password, Select, SettingsHeader, SettingsBody, SettingsRow, Switch, TextInput, call, toast } from 'frappe-ui'
import { getSessionUser } from '@/boot/session'
import { siteOrigin } from '../../native/site'
import { photosShell, type PhotosShellPlugin } from '../../native/shell'
import { createPasskey, supportsPasskeys, usedPasskey } from '../../vault/passkey'
import { activate, provisionBackup, vaultCall, vaultStatus, activeEnvelope, currentKey, enrolled, requestUnlock, settling, unlocked } from '../../vault/session'
import { forgetDevice, remember, trustScope, trustStatus, changeBiometrics } from '../../vault/trust'
import { deviceId, lastActive, listDevices, registerDevice, removeDevice, renameDevice, type Device } from '../../vault/approval'

const native = Boolean(import.meta.env.VITE_NATIVE)
const code = ref('')
const linkCode = computed(() => code.value.startsWith('link-'))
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
const numbers = ref<{ user: string; number: string }[]>()
watch(unlocked, () => (numbers.value = undefined))
async function toggleNumbers() {
  if (numbers.value) return (numbers.value = undefined)
  try {
    const { ownKeyNumber } = await import('../../vault/albums')
    const me = getSessionUser()
    const people = savedContacts().filter(([user]) => user !== me)
    numbers.value = [
      { user: me, number: await ownKeyNumber() },
      ...(await Promise.all(people.map(async ([user, key]) => ({ user, number: await keyNumber(key) })))),
    ]
  } catch {
    toast.error(__('Could not show the key numbers. Try again.'))
  }
}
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
const phones = ref(0)
const askingPhones = ref(false)
const phonesHelp = computed(() =>
  native
    ? phones.value === 1 ? __('1 other phone is signed in to the app.') : __('{0} other phones are signed in to the app.', [phones.value])
    : phones.value === 1 ? __('1 phone is signed in to the app.') : __('{0} phones are signed in to the app.', [phones.value]))
const loadPhones = () =>
  call('photos.api.native.signed_in_phones').then((count: number) => (phones.value = count), () => {})
void loadPhones()
async function signOutPhones() {
  signingOut.value = true
  try {
    await call('photos.api.native.sign_out_phones')
    askingPhones.value = false
    toast.success(__('Signed out'))
    await loadPhones()
    void loadDevices()
  } catch {
    toast.error(__('Could not sign out the phones. Try again.'))
  } finally {
    signingOut.value = false
  }
}
const leaving = ref<Device | null>(null)
const asking = ref(false)
const signingOut = ref(false)
async function signOutDevice() {
  const row = leaving.value
  if (!row || signingOut.value) return
  signingOut.value = true
  try {
    await removeDevice(getSessionUser(), row.device)
    toast.success(__('Signed out {0}', [row.name]))
    asking.value = false
    await loadDevices()
  } catch {
    toast.error(__('Could not sign out this device.'))
  } finally {
    signingOut.value = false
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

async function watchLink(user: string, id: string, attempt: number, deadline: number) {
  while (attempt === epoch) {
    await new Promise((resolve) => setTimeout(resolve, 3000))
    if (attempt !== epoch) return
    const waiting = await privateCall<boolean>('photos.api.device_link.status', { user, link_id: id }).catch(() => true)
    if (waiting || attempt !== epoch) continue
    hide()
    if (Date.now() < deadline) toast.success(__('Code used'))
  }
}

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
    let linkId = ''
    const started = Date.now()
    if (kind === 'link') {
      const link = await createLink(key, bound)
      if (attempt !== epoch || key !== currentKey()) return
      await privateCall('photos.api.device_link.offer', { user, link_id: link.id, packet: link.packet })
      text = 'link-' + link.code
      linkId = link.id
    } else {
      text = await recoveryCode(key, envelope)
    }
    if (attempt !== epoch || key !== currentKey()) return
    code.value = text
    const deadline = started + 300000
    timer = setTimeout(hide, kind === 'link' ? deadline - Date.now() : 60000)
    if (linkId) void watchLink(user, linkId, attempt, deadline)
  } catch {
    toast.error(kind === 'link' ? __('Could not link this device.') : __('Cannot display this code. For older accounts, use your original code or link another device.'))
  } finally {
    busy.value = false
  }
}

const lock = ref<Awaited<ReturnType<PhotosShellPlugin['appLock']>>>()
const lockBusy = ref(false)
const lockOptions = [
  { label: __('Off'), value: '-1' },
  { label: __('Right away'), value: '0' },
  { label: __('After 5 minutes'), value: '300' },
]
const lockHelp = computed(() => {
  if (!lock.value?.available) return __('Set a passcode on this phone first.')
  const help = __('Ask for your face, fingerprint or phone passcode when you come back to Photos.')
  return lock.value.blocksScreenshots ? `${help} ${__('Also blocks screenshots.')}` : help
})

async function loadLock() {
  if (!native) return
  const { plugin } = await photosShell()
  lock.value = await plugin.appLock()
}

async function changeLock(delay: number) {
  lockBusy.value = true
  try {
    const { plugin } = await photosShell()
    await plugin.setAppLock({ delay, title: __('Change app lock') })
  } catch {
    toast.error(__('Could not change app lock.'))
  } finally {
    await loadLock()
    lockBusy.value = false
  }
}
void loadLock()

const busy = ref(false)
const available = ref(false)
const enabled = ref(false)
let scope = ''
const saved = ref(false)
const unsaved = ref(false)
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

const recoveryFile = () =>
  [
    __('Photos recovery code'),
    __('Opens your photos if you lose your devices and your password.'),
    '',
    code.value,
    '',
    __('Site: {0}', [siteOrigin()]),
    __('Account: {0}', [getSessionUser() ?? '']),
  ].join('\n')

async function save() {
  if (!unlocked.value || !code.value || code.value.startsWith('link-')) return
  try {
    currentKey()
    if (native) {
      const { plugin } = await photosShell()
      if (unlocked.value && code.value && !code.value.startsWith('link-')) await plugin.shareText({ text: recoveryFile() })
      return
    }
    const link = document.createElement('a')
    link.href = URL.createObjectURL(new Blob([recoveryFile()], { type: 'text/plain' }))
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
  canAdd.value = saved.value = unsaved.value = false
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
    const account = await vaultStatus()
    if (scope !== bound) return
    canAdd.value = supportsPasskeys() && account.envelope === envelope && !usedPasskey(user)
    hasPassword.value = Boolean(account.password)
    if (account.recovery_saved) saved.value = true
    else if (account.recovery_saved === false) {
      if (saved.value) void vaultCall('saved_recovery').catch(() => {})
      const shows = await recoveryCode(currentKey(), envelope).then(() => true, () => false)
      if (scope === bound) unsaved.value = shows
    }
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
