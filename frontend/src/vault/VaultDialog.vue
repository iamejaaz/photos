<template>
  <Dialog :open="!(loading && first)" :title="title" icon="lucide-lock" size="sm" @update:open="(value) => !value && closeVault()">
    <div v-if="!unlocked" class="vault flex flex-col gap-3" @keydown="(event) => event.key !== 'Escape' && event.stopPropagation()">
      <div v-if="loading" class="flex justify-center py-6"><LoadingIndicator class="size-5 text-ink-gray-5" /></div>
      <template v-else-if="!account">
        <p class="text-base text-ink-gray-6">{{ error }}</p>
        <Button variant="solid" size="md" @click="load">{{ __('Try again') }}</Button>
      </template>
      <form v-else class="flex flex-col gap-3" @submit.prevent="submit">
        <p v-if="hint" class="text-base text-ink-gray-6">{{ hint }}</p>
        <div v-if="approving" class="vault-approval flex flex-col items-center gap-2 rounded-8 bg-surface-gray-2 p-4 text-center text-base text-ink-gray-7">
          <template v-if="approval.state === 'confirm'">
            <p>{{ __('Did {0} show this number, and did you tap Allow there?', [approval.numbers[0]?.name]) }}</p>
            <p class="text-6xl font-semibold tabular-nums text-ink-gray-9">{{ approval.numbers[0]?.number }}</p>
            <Button type="button" class="w-full" variant="solid" size="md" @click="confirming?.(true)">{{ __('Yes, open my photos') }}</Button>
            <Button type="button" class="w-full" size="md" @click="confirming?.(false)">{{ __('No') }}</Button>
          </template>
          <template v-else-if="approval.state === 'number'">
            <template v-if="approval.numbers.length > 1">
              <p>{{ __('Tap Allow on one of these devices if it shows its number.') }}</p>
              <p v-for="row in approval.numbers" :key="row.name + row.number" class="flex w-full items-center justify-between gap-3 text-left">
                <span class="truncate">{{ row.name }}</span>
                <span class="text-3xl font-semibold tabular-nums text-ink-gray-9">{{ row.number }}</span>
              </p>
            </template>
            <template v-else>
              <p class="text-6xl font-semibold tabular-nums text-ink-gray-9">{{ approval.numbers[0]?.number }}</p>
              <p>{{ __('Tap Allow on {0} if it shows this number.', [approval.numbers[0]?.name]) }}</p>
            </template>
            <p v-for="row in approval.numbers.filter((row) => row.old)" :key="row.number">
              {{ __('If {0} shows a shorter number, update Photos there and ask again.', [row.name]) }}
            </p>
          </template>
          <template v-else-if="approval.state === 'waiting'">
            <LoadingIndicator class="size-4 text-ink-gray-5" />
            <p>{{ askOn }}</p>
          </template>
          <template v-else>
            <p>{{ approval.state === 'denied' ? __('The request was denied on your other device.') : approval.state === 'refused' ? __('Your photos were not opened.') : __('The request timed out.') }}</p>
            <Button type="button" @click="askApproval">{{ __('Ask again') }}</Button>
          </template>
        </div>
        <template v-if="!(approving && approval.state === 'confirm')">
          <Button v-if="offerPasskey && !(creating && typing)" type="button" :variant="approving ? 'subtle' : 'solid'" size="md" :disabled="busy" @click="usePasskey">
            {{ creating ? __('Create a passkey') : __('Unlock with passkey') }}
          </Button>
          <Button v-if="native && saved && biometric" type="button" size="md" :disabled="busy" @click="resume">
            {{ __('Unlock with biometrics') }}
          </Button>
          <template v-if="showField">
            <p v-if="noPassword || linking" class="text-base text-ink-gray-6">{{ __('On a device where you are logged in, open Settings, then Security, and tap Link a device. Type its code here.') }}</p>
            <Password
              v-model="secret"
              size="md"
              class="vault-field w-full"
              autocomplete="off"
              :aria-label="fieldLabel"
              :placeholder="fieldLabel"
            />
            <Password
              v-if="creating || resetting"
              v-model="again"
              size="md"
              class="w-full"
              autocomplete="off"
              :aria-label="__('Type it again')"
              :placeholder="__('Type it again')"
            />
            <ErrorMessage :message="error" />
            <Button type="submit" size="md" :variant="offerPasskey && !creating ? 'subtle' : 'solid'" :disabled="!secret" :loading="busy">
              {{ creating || resetting ? __('Save password') : __('Unlock') }}
            </Button>
          </template>
          <template v-else>
            <ErrorMessage :message="error" />
            <Button type="button" variant="ghost" :disabled="busy" @click="typing = true">{{ creating ? __('Use a password instead') : __('Use a code instead') }}</Button>
          </template>
          <Button v-if="!creating && !resetting && !noPassword && !linking" type="button" variant="ghost" :disabled="busy" @click="recovering = !recovering; secret = ''; error = ''">
            {{ recovering ? __('Use password') : __('Use recovery code') }}
          </Button>
          <Button v-if="!creating && !resetting && !noPassword && !recovering" type="button" variant="ghost" :disabled="busy" @click="linking = !linking; secret = ''; error = ''">
            {{ linking ? __('Use password') : __('Use a code from another device') }}
          </Button>
        </template>
      </form>
    </div>
  </Dialog>
</template>
<script setup lang="ts">
import { computed, nextTick, onMounted, onBeforeUnmount, ref, shallowRef, watch } from 'vue'
import { Button, Dialog, ErrorMessage, LoadingIndicator, Password, toast } from 'frappe-ui'
import { useBackClose } from '../composables/useBackClose'
import { hasMedia } from '../resources/photos'
import { openSettings } from '../data/dialogs'
import { offline } from '../native/offline'
import { siteOrigin } from '../native/site'
import { getSessionUser } from '@/boot/session'
import { asked, activate, confirmLater, currentKey, lock, vaultStatus, closeVault, finishUnlock, provisionBackup, settling, unlocked, unreachable } from './session'
import { createPasskey, supportsPasskeys, unlockPasskey, usedPasskey } from './passkey'
import { enroll } from './setup'
import { privateCall } from './transport'
import { changePassword, openLink, opensAccount, unlockVault, type VaultKey } from './crypto'
import { takeDevice, remember, restore, trustScope, trustStatus } from './trust'
import { requestApproval, type Compared, type Device } from './approval'

const native = Boolean(import.meta.env.VITE_NATIVE)
const site = siteOrigin()
const account = ref<Awaited<ReturnType<typeof vaultStatus>>>()
const secret = ref('')
const again = ref('')
const linking = ref(false)
const creating = ref(false)
const recovering = ref(false)
const resetting = ref(false)
let recovered: VaultKey | undefined
const saved = ref(false)
const biometric = ref(false)
const canPasskey = supportsPasskeys()
const busy = ref(false)
const error = ref('')
const loading = ref(true)
const first = ref(true)
const typing = ref(false)
const changed = ref(false)
const noPassword = computed(() => !creating.value && !resetting.value && Boolean(account.value) && !account.value?.password)
const offerPasskey = computed(() =>
  !recovering.value && !resetting.value && canPasskey && (creating.value || Boolean(account.value?.passkeys?.length)))
const approval = ref<{ state: 'off' | 'waiting' | 'number' | 'confirm' | 'refused' | 'denied' | 'expired'; numbers: Compared[]; devices: Device[] }>({ state: 'off', numbers: [], devices: [] })
const approving = computed(() => approval.value.state !== 'off' && !creating.value && !resetting.value && !recovering.value && !linking.value)
const askOn = computed(() =>
  approval.value.devices.length === 1
    ? __('Open Photos on {0} and tap Allow.', [approval.value.devices[0].name])
    : __('Open Photos on a device where you are logged in and tap Allow.'))
const showField = computed(() =>
  creating.value ? !(offerPasskey.value && !typing.value) : typing.value || Boolean(secret.value) || !noPassword.value || !approving.value)
const fieldLabel = computed(() =>
  noPassword.value
    ? __('Device code or recovery code')
    : linking.value
      ? __('Device code')
      : recovering.value && !resetting.value
        ? __('Recovery code')
        : __('Photos password'))
const title = computed(() =>
  loading.value ? __('Photos')
    : !account.value ? __('Could not open your photos')
    : creating.value ? __('Protect your photos')
    : resetting.value ? __('Set a new password')
    : __('Unlock your photos'))
const hint = computed(() => {
  if (resetting.value) return __('Choose a new Photos password of at least 12 characters. Your other devices will ask for it.')
  if (recovering.value) return __('Enter the recovery code you saved. You will choose a new Photos password next.')
  if (changed.value && !creating.value && !linking.value && approval.value.state !== 'confirm') return __('Your Photos password was changed on another device. Enter the new one.')
  if (approving.value) return ''
  if (!creating.value) return ''
  if (!showField.value) return __('Only you can see your photos. A passkey unlocks them with your fingerprint or face. If you lose it and have no recovery code or other device, nobody can open your photos.')
  return __('Only you can see your photos. Choose a Photos password of at least 12 characters. It is separate from your login. If you forget it and have no recovery code or other device, nobody can open your photos.')
})
const focusField = () => nextTick(() => document.querySelector<HTMLInputElement>('.vault-field input')?.focus())
watch([loading, recovering, resetting, typing, linking], focusField)
let scope = ''
let disposed = false
const current = () => !disposed && site === siteOrigin() && account.value?.user === getSessionUser()

async function openEarly() {
  const user = getSessionUser()
  if (!user) return
  const opened = await takeDevice(site, user)
  if (!opened) return
  if (disposed || unlocked.value || site !== siteOrigin() || user !== getSessionUser()) return void opened.key.fill(0)
  activate(opened.key, user, '')
  settling.value = false
  return opened.scope
}

async function load() {
  loading.value = true
  error.value = ''
  try {
    if (!globalThis.crypto?.subtle) {
      error.value = __('Encryption requires HTTPS and a browser with Web Crypto support.')
      return
    }
    const [opened, answer] = await Promise.allSettled([openEarly(), vaultStatus()])
    const early = opened.status === 'fulfilled' && opened.value
    const status = answer.status === 'fulfilled' ? answer.value : undefined
    if (early) {
      if (!disposed && status?.envelope && unlocked.value && early === (await trustScope(site, status.user, status.envelope))) {
        account.value = status
        scope = early
        return await ready(currentKey())
      }
      if (!disposed && unlocked.value && answer.status === 'rejected' && unreachable(answer.reason)) {
        confirmLater(early)
        return finishUnlock()
      }
      lock()
    }
    if (answer.status === 'rejected') throw answer.reason
    if (disposed) return
    account.value = answer.value
    creating.value = !status.envelope
    if (!status.envelope) {
      if (!asked() && !(await hasMedia().catch(() => true)) && !asked()) closeVault()
      return
    }
    scope = await trustScope(site, status.user, status.envelope)
    const device = await trustStatus(scope)
    biometric.value = device.biometric
    saved.value = device.saved
    changed.value = device.changed
    if (!saved.value) void askApproval()
    if (saved.value && current()) await resume()
    else if (status.passkeys?.length && usedPasskey(status.user) && canPasskey && current()) await usePasskey()
  } catch {
    account.value = undefined
    error.value = __('Check your connection and try again.')
  } finally {
    loading.value = first.value = settling.value = false
  }
}

async function resume() {
  if (busy.value || !current()) return
  busy.value = true
  error.value = ''
  try {
    await ready(await restore(site, scope))
  } catch {
    saved.value = native && (await trustStatus(scope)).saved
    error.value = __('Could not unlock automatically. Use your Photos password or recovery code.')
    void askApproval()
  } finally {
    busy.value = false
  }
}

let asking = false
const confirming = shallowRef<(ok: boolean) => void>()

async function askApproval() {
  const status = account.value
  if (asking || !status?.envelope || !current()) return
  asking = true
  approval.value = { state: 'waiting', numbers: [], devices: [] }
  try {
    const result = await requestApproval(
      status.user,
      scope,
      (update) => (approval.value = { ...approval.value, ...update, state: update.numbers ? 'number' : update.devices?.length ? 'waiting' : 'off' }),
      () => current() && !unlocked.value,
    )
    if (typeof result === 'string') approval.value = { state: approval.value.state === 'off' ? 'off' : result, numbers: [], devices: approval.value.devices }
    else if (unlocked.value) result.key.fill(0)
    else {
      approval.value = { ...approval.value, state: 'confirm', numbers: [result.from] }
      const allowed = await new Promise<boolean>((resolve) => (confirming.value = resolve))
      confirming.value = undefined
      if (unlocked.value || !allowed || !(await opensAccount(result.key, status.envelope, status.sharing))) {
        result.key.fill(0)
        approval.value = { state: unlocked.value ? 'off' : 'refused', numbers: [], devices: [] }
      } else await ready(result.key, true)
    }
  } catch {
    approval.value = { state: 'off', numbers: [], devices: [] }
  } finally {
    asking = false
  }
}

async function setup(password: string | undefined, passkey?: Awaited<ReturnType<typeof createPasskey>>) {
  const created = await enroll(site, account.value!.user, current, password, passkey)
  if (!created.envelope || !current()) throw new Error()
  account.value = created
  creating.value = false
  scope = await trustScope(site, created.user, created.envelope)
  await ready(await restore(site, scope))
  toast.success(
    passkey
      ? __('Passkey saved. Keep a recovery code too, in case you lose it.')
      : __('Photos password saved. Keep a recovery code too, in case you forget it.'),
    {
      duration: 10000,
      action: { label: __('Get code'), onClick: () => openSettings('security') },
    },
  )
}

let tried = 0

async function usePasskey() {
  const status = account.value
  if (!status || !current() || busy.value) return
  busy.value = true
  error.value = ''
  try {
    if (creating.value) {
      const password = secret.value || undefined
      if (password && password.trim().length < 12) {
        error.value = __('Use at least 12 characters.')
        return
      }
      const passkey = await createPasskey(status.user)
      try {
        if (current()) await setup(password, passkey)
      } finally {
        passkey.clear()
      }
    } else if (status.passkeys?.length) {
      const key = await unlockPasskey(status.user, status.passkeys, tried)
      await ready(key, !saved.value)
    }
  } catch {
    tried++
    error.value = creating.value
      ? __('Passkey was not created. Try again or use a password.')
      : __('Passkey unavailable. Use your Photos password or recovery code.')
  } finally {
    busy.value = false
  }
}

async function submit() {
  const status = account.value
  if (!status || busy.value || !current()) return
  const input = secret.value
  if ((creating.value || resetting.value) && input.trim().length < 12) {
    error.value = __('Use at least 12 characters.')
    return
  }
  if ((creating.value || resetting.value) && input !== again.value) {
    error.value = __('The two passwords are not the same.')
    return
  }
  busy.value = true
  error.value = ''
  const saving = creating.value || resetting.value
  try {
    secret.value = ''
    if (creating.value) {
      await setup(input)
      again.value = ''
      return
    }
    if (!status.envelope) return
    if (recovered) {
      const envelope = await changePassword(recovered, status.envelope, input)
      if (!current()) return
      await privateCall('photos.api.vault.rewrap', { user: status.user, previous: status.envelope, envelope })
      if (!current()) return
      account.value = { ...status, envelope }
      scope = await trustScope(site, status.user, envelope)
      const key = recovered
      again.value = ''
      recovered = undefined
      resetting.value = recovering.value = false
      await ready(key, true)
      if (unlocked.value) toast.success(__('Photos password saved'))
      return
    }
    const link = /^link-[a-zA-Z0-9_-]{22}$/.test(input.trim())
    if (recovering.value || (!status.password && !link)) {
      try {
        recovered = await unlockVault(status.envelope, input, true)
      } catch (e) {
        if (recovering.value || status.password) throw e
      }
      if (recovered) {
        if (!current()) return recovered.fill(0)
        resetting.value = true
        return
      }
    }
    const pass = async () => {
      const key = await unlockVault(status.envelope!, input)
      if (!status.password) void privateCall('photos.api.vault.saved_password', { envelope: status.envelope }).catch(() => {})
      return key
    }
    const key = link
      ? await openLink(scope, input.trim().slice(5), (link_id) =>
          privateCall<string>('photos.api.device_link.claim', { link_id, user: status.user })).catch(pass)
      : await pass()
    await ready(key, !saved.value)
  } catch {
    secret.value = input
    error.value = saving
      ? __('Could not save your Photos password. Check your connection and try again.')
      : __('Could not unlock Photos. Check your Photos password or recovery code.')
    focusField()
  } finally {
    busy.value = false
  }
}

async function ready(key: VaultKey, save = false) {
  if (!current()) return key.fill(0)
  if (save) {
    try {
      await remember(site, scope, key, current)
    } catch {
      if (current()) toast.error(__('Could not remember this device. Keep your recovery code for next time.'))
    }
  }
  if (!current()) return key.fill(0)
  await import('./albums').then(({ useSharing }) => useSharing(key, account.value?.sharing)).catch(() => {})
  if (!current()) return key.fill(0)
  activate(key, account.value!.user, account.value!.envelope!)
  if (native) void provisionBackup()
  if (!disposed && unlocked.value) {
    finishUnlock()
    void import('./albums').then(({ registerSharing }) => registerSharing(key)).catch(() => {
      if (unlocked.value) toast.warning(__('Could not register this device for encrypted album sharing.'))
    })
    void import('./copies').then(({ retireCopies }) => retireCopies(key)).catch(() => {})
  }
}

useBackClose(() => !(loading.value && first.value), closeVault)
onMounted(load)
watch(offline, (now) => !now && !account.value && !loading.value && load())
onBeforeUnmount(() => {
  disposed = true
  confirming.value?.(false)
  settling.value = false
  recovered?.fill(0)
})
</script>
