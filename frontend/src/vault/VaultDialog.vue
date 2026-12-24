<template>
  <Dialog :open="!(loading && first)" :title="title" icon="lucide-lock" size="sm" @update:open="(value) => !value && closeVault()">
    <div v-if="!unlocked" class="vault flex flex-col gap-3" @keydown="(event) => event.key !== 'Escape' && event.stopPropagation()">
      <div v-if="loading" class="flex justify-center py-6"><LoadingIndicator class="size-5 text-ink-gray-5" /></div>
      <template v-else-if="!account">
        <p class="text-base text-ink-gray-6">{{ error }}</p>
        <Button variant="solid" size="md" @click="load">{{ __('Try again') }}</Button>
      </template>
      <form v-else class="flex flex-col gap-3" @submit.prevent="submit">
        <p class="text-base text-ink-gray-6">{{ hint }}</p>
        <div v-if="approving" class="vault-approval flex flex-col items-center gap-2 rounded-8 bg-surface-gray-2 p-4 text-center text-base text-ink-gray-7">
          <template v-if="approval.state === 'number'">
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
          </template>
          <template v-else-if="approval.state === 'waiting'">
            <LoadingIndicator class="size-4 text-ink-gray-5" />
            <p>{{ __('Open Photos on a device where you are already logged in. It will ask you to allow this one.') }}</p>
            <p v-if="approval.devices.length" class="text-ink-gray-5">{{ lastOpen }}</p>
          </template>
          <template v-else>
            <p>{{ approval.state === 'denied' ? __('The request was denied on your other device.') : __('The request timed out.') }}</p>
            <Button type="button" @click="askApproval">{{ __('Ask again') }}</Button>
          </template>
        </div>
        <Button v-if="offerPasskey && !(creating && typing)" type="button" :variant="approving ? 'subtle' : 'solid'" size="md" :disabled="busy" @click="usePasskey">
          {{ creating ? __('Create a passkey') : __('Unlock with passkey') }}
        </Button>
        <Button v-if="native && saved && biometric" type="button" size="md" :disabled="busy" @click="resume">
          {{ __('Unlock with biometrics') }}
        </Button>
        <template v-if="showField">
          <div v-if="noPassword || linking" class="flex flex-col gap-1 text-base text-ink-gray-6">
            <p class="font-medium text-ink-gray-8">{{ offerPasskey && !linking ? __('No passkey on this device?') : __('Get a code from another device') }}</p>
            <ol class="list-decimal pl-5">
              <li>{{ __('Open Photos on a device where you are already logged in.') }}</li>
              <li>{{ __('Go to Settings, then Security, and tap Link a device.') }}</li>
              <li>{{ __('Type the code it shows here.') }}</li>
            </ol>
          </div>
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
      </form>
    </div>
  </Dialog>
</template>
<script setup lang="ts">
import { computed, nextTick, onMounted, onBeforeUnmount, ref, watch } from 'vue'
import { Button, Dialog, ErrorMessage, LoadingIndicator, Password, toast } from 'frappe-ui'
import { useBackClose } from '../composables/useBackClose'
import { openSettings } from '../data/dialogs'
import { siteOrigin } from '../native/site'
import { getSessionUser } from '@/boot/session'
import { activate, vaultStatus, closeVault, finishUnlock, provisionBackup, settling, unlocked } from './session'
import { createPasskey, supportsPasskeys, unlockPasskey, usedPasskey } from './passkey'
import { enroll } from './setup'
import { privateCall } from './transport'
import { changePassword, openLink, unlockVault, type VaultKey } from './crypto'
import { remember, restore, trustScope, trustStatus } from './trust'
import { requestApproval, type Device } from './approval'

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
const noPassword = computed(() => !creating.value && !resetting.value && Boolean(account.value) && !account.value?.password)
const offerPasskey = computed(() =>
  !recovering.value && !resetting.value && canPasskey && (creating.value || Boolean(account.value?.passkeys?.length)))
const approval = ref<{ state: 'off' | 'waiting' | 'number' | 'denied' | 'expired'; numbers: { name: string; number: number }[]; devices: Device[] }>({ state: 'off', numbers: [], devices: [] })
const approving = computed(() => approval.value.state !== 'off' && !creating.value && !resetting.value && !recovering.value)
const askOn = computed(() =>
  approval.value.devices.length === 1
    ? __('Open Photos on {0} and tap Allow.', [approval.value.devices[0].name])
    : __('Open Photos on a device where you are already logged in and tap Allow.'))
const showField = computed(() =>
  creating.value ? !(offerPasskey.value && !typing.value) : typing.value || !noPassword.value || !approving.value)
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
    : !account.value ? __("Couldn't open your photos")
    : creating.value ? __('Protect your photos')
    : resetting.value ? __('Set a new password')
    : __('Unlock your photos'))
const hint = computed(() => {
  if (resetting.value) return __('Choose a new Photos password of at least 12 characters. Your other devices will ask for it.')
  if (recovering.value) return __('Enter the recovery code you saved. You will choose a new Photos password next.')
  if (noPassword.value)
    return !approving.value
      ? __('This device needs a code from a device where you are already logged in.')
      : offerPasskey.value
        ? __('Approve this device from another one, or use your passkey.')
        : __('Approve this device from one where you are already logged in.')
  if (!creating.value)
    return approving.value
      ? __('Allow this device from another one, or type your Photos password.')
      : __('Enter your Photos password to see your photos on this device.')
  if (!showField.value) return __('Your photos are encrypted on this device before they are uploaded, so nobody else can see them. A passkey unlocks them with your fingerprint or face.')
  return __('Your photos are encrypted on this device before they are uploaded, so nobody else can see them. Choose a Photos password of at least 12 characters. It is separate from your login.')
})
const focusField = () => nextTick(() => document.querySelector<HTMLInputElement>('.vault-field input')?.focus())
watch([loading, recovering, resetting, typing, linking], focusField)
let scope = ''
let disposed = false
const current = () => !disposed && site === siteOrigin() && account.value?.user === getSessionUser()

async function load() {
  loading.value = true
  error.value = ''
  try {
    if (!globalThis.crypto?.subtle) {
      error.value = __('Encryption requires HTTPS and a browser with Web Crypto support.')
      return
    }
    let status = await vaultStatus()
    if (disposed) return
    account.value = status
    creating.value = !status.envelope
    if (!status.envelope) return
    scope = await trustScope(site, status.user, status.envelope)
    const device = await trustStatus(scope)
    biometric.value = device.biometric
    saved.value = device.saved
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

async function askApproval() {
  const status = account.value
  if (asking || !status?.envelope || !current()) return
  asking = true
  approval.value = { state: 'waiting', numbers: [], devices: [] }
  try {
    const result = await requestApproval(
      status.user,
      scope,
      (update) => (approval.value = { ...approval.value, ...update, state: update.numbers ? 'number' : approval.value.state }),
      () => current() && !unlocked.value,
    )
    if (typeof result === 'string') approval.value = { state: result, numbers: [], devices: approval.value.devices }
    else if (unlocked.value) result.fill(0)
    else await ready(result, true)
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
      toast.success(__('Photos password saved. Keep a recovery code too, in case you forget it.'), {
        duration: 10000,
        action: { label: __('Get code'), onClick: () => openSettings('security') },
      })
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
    const pass = () => unlockVault(status.envelope!, input)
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
  activate(key, account.value!.user, account.value!.envelope!)
  if (native) await provisionBackup()
  if (!disposed && unlocked.value) {
    finishUnlock()
    void import('./albums').then(({ registerSharing }) => registerSharing(key)).catch(() => {
      if (unlocked.value) toast.warning(__('Could not register this device for encrypted album sharing.'))
    })
    void import('./copies').then(({ retireCopies }) => retireCopies(key)).catch(() => {})
  }
}

useBackClose(() => true, closeVault)
onMounted(load)
onBeforeUnmount(() => {
  disposed = true
  settling.value = false
  recovered?.fill(0)
})
</script>
