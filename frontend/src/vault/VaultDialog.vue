<template>
  <Dialog :open="true" :title="title" icon="lucide-lock" size="sm" @update:open="(value) => !value && closeVault()">
    <div v-if="!unlocked" class="vault flex flex-col gap-3" @keydown="(event) => event.key !== 'Escape' && event.stopPropagation()">
      <div v-if="loading" class="flex justify-center py-6"><LoadingIndicator class="size-5 text-ink-gray-5" /></div>
      <template v-else-if="!account">
        <p class="text-base text-ink-gray-6">{{ error }}</p>
        <Button variant="solid" size="md" @click="load">{{ __('Try again') }}</Button>
      </template>
      <form v-else class="flex flex-col gap-3" @submit.prevent="submit">
        <p class="text-base text-ink-gray-6">{{ hint }}</p>
        <Button v-if="offerPasskey && !(creating && typing)" type="button" variant="solid" size="md" :disabled="busy" @click="usePasskey">
          {{ creating ? __('Create a passkey') : __('Unlock with passkey') }}
        </Button>
        <Button v-if="native && saved && biometric" type="button" size="md" :disabled="busy" @click="resume">
          {{ __('Unlock with biometrics') }}
        </Button>
        <template v-if="showField">
          <Password
            v-model="secret"
            size="md"
            class="vault-field w-full"
            autocomplete="off"
            :aria-label="fieldLabel"
            :placeholder="fieldLabel"
          />
          <ErrorMessage :message="error" />
          <Button type="submit" size="md" :variant="offerPasskey && !creating ? 'subtle' : 'solid'" :disabled="!secret" :loading="busy">
            {{ creating || resetting ? __('Save password') : __('Unlock') }}
          </Button>
        </template>
        <template v-else>
          <ErrorMessage :message="error" />
          <Button type="button" variant="ghost" :disabled="busy" @click="typing = true">{{ __('Use a password instead') }}</Button>
        </template>
        <Button v-if="!creating && !resetting && !noPassword" type="button" variant="ghost" :disabled="busy" @click="recovering = !recovering; secret = ''; error = ''">
          {{ recovering ? __('Use password') : __('Use recovery code') }}
        </Button>
      </form>
    </div>
  </Dialog>
</template>
<script setup lang="ts">
import { computed, nextTick, onMounted, onBeforeUnmount, ref, watch } from 'vue'
import { Button, Dialog, ErrorMessage, LoadingIndicator, Password, toast } from 'frappe-ui'
import { useBackClose } from '../composables/useBackClose'
import { siteOrigin } from '../native/site'
import { getSessionUser } from '@/boot/session'
import { activate, vaultStatus, closeVault, finishUnlock, provisionBackup, unlocked } from './session'
import { createPasskey, supportsPasskeys, unlockPasskey, usedPasskey } from './passkey'
import { enroll } from './setup'
import { privateCall } from './transport'
import { changePassword, openLink, unlockVault, type VaultKey } from './crypto'
import { remember, restore, trustScope, trustStatus } from './trust'

const native = Boolean(import.meta.env.VITE_NATIVE)
const site = siteOrigin()
const account = ref<Awaited<ReturnType<typeof vaultStatus>>>()
const secret = ref('')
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
const typing = ref(false)
const noPassword = computed(() => !creating.value && !resetting.value && Boolean(account.value) && !account.value?.password)
const offerPasskey = computed(() =>
  !recovering.value && !resetting.value && canPasskey && (creating.value || Boolean(account.value?.passkeys?.length)))
const showField = computed(() => !(creating.value && offerPasskey.value && !typing.value))
const fieldLabel = computed(() =>
  noPassword.value ? __('Recovery code or device code') : recovering.value && !resetting.value ? __('Recovery code') : __('Photos password'))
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
    return offerPasskey.value
      ? __('Use your passkey. If this device has none, open Photos on a device that is already unlocked, go to Settings, then Security, and enter the recovery code or device code from there.')
      : __('This account has no Photos password. Open Photos on a device that is already unlocked, go to Settings, then Security, and enter the recovery code or device code from there.')
  if (!creating.value) return __('Enter your Photos password to see your photos on this device.')
  if (!showField.value) return __('Your photos are encrypted on this device before they are uploaded, so nobody else can see them. A passkey unlocks them with your fingerprint or face.')
  return __('Your photos are encrypted on this device before they are uploaded, so nobody else can see them. Choose a Photos password of at least 12 characters. It is separate from your login.')
})
const focusField = () => nextTick(() => document.querySelector<HTMLInputElement>('.vault-field input')?.focus())
watch([loading, recovering, resetting, typing], focusField)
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
    if (saved.value && current()) await resume()
    else if (status.passkeys?.length && usedPasskey(status.user) && canPasskey && current()) await usePasskey()
  } catch {
    account.value = undefined
    error.value = __('Check your connection and try again.')
  } finally {
    loading.value = false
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
  } finally {
    busy.value = false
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
  busy.value = true
  error.value = ''
  const saving = creating.value || resetting.value
  try {
    secret.value = ''
    if (creating.value) {
      await setup(input)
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
  recovered?.fill(0)
})
</script>
