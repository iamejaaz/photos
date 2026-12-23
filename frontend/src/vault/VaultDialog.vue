<template>
  <dialog
    @keydown.stop
    ref="dialog"
    :aria-label="__('Unlock photos')"
    class="vault bg-surface-modal text-ink-gray-9"
    @cancel.prevent="closeVault"
  >
    <Button variant="ghost" class="!absolute right-3 top-3" :aria-label="__('Close')" @click="closeVault">
      <template #icon><LucideX class="size-4" /></template>
    </Button>
    <div v-if="!unlocked" class="flex flex-col items-center gap-3 px-6 pb-6 pt-10 text-center">
      <div class="flex size-14 items-center justify-center rounded-full bg-surface-gray-2">
        <LucideLock class="size-6 text-ink-gray-6" />
      </div>
      <LoadingIndicator v-if="loading" class="my-6 size-5 text-ink-gray-5" />
      <template v-else-if="!account">
        <h2 class="text-lg font-medium text-ink-gray-8">{{ __("Couldn't open your photos") }}</h2>
        <p class="text-base text-ink-gray-5">{{ error }}</p>
        <Button variant="solid" size="md" class="mt-2 w-full" @click="load">{{ __('Try again') }}</Button>
      </template>
      <form v-else class="flex w-full flex-col gap-3" @submit.prevent="submit">
        <h2 class="text-lg font-medium text-ink-gray-8">{{ creating ? __('Set up Photos') : resetting ? __('Set a new password') : __('Unlock your photos') }}</h2>
        <p class="text-base text-ink-gray-5">{{ hint }}</p>
        <Button v-if="offerPasskey" type="button" variant="solid" size="md" :disabled="busy" @click="usePasskey">
          {{ creating ? __('Create a passkey') : __('Unlock with passkey') }}
        </Button>
        <Button v-if="native && saved && biometric" type="button" size="md" :disabled="busy" @click="resume">
          {{ __('Unlock with biometrics') }}
        </Button>
        <Password
          v-model="secret"
          size="md"
          class="vault-field w-full text-left"
          autocomplete="off"
          :aria-label="fieldLabel"
          :placeholder="fieldLabel"
        />
        <ErrorMessage class="text-left" :message="error" />
        <Button type="submit" size="md" :variant="offerPasskey ? 'subtle' : 'solid'" :disabled="!secret" :loading="busy">
          {{ creating || resetting ? __('Save password') : __('Unlock') }}
        </Button>
        <Button v-if="!creating && !resetting" type="button" variant="ghost" :disabled="busy" @click="recovering = !recovering; secret = ''; error = ''">
          {{ recovering ? __('Use password') : __('Use recovery code') }}
        </Button>
      </form>
    </div>
  </dialog>
</template>
<script setup lang="ts">
import { computed, nextTick, onMounted, onBeforeUnmount, ref, watch } from 'vue'
import { Button, ErrorMessage, LoadingIndicator, Password, toast } from 'frappe-ui'
import LucideLock from '~icons/lucide/lock'
import LucideX from '~icons/lucide/x'
import { useBackClose } from '../composables/useBackClose'
import { siteOrigin } from '../native/site'
import { getSessionUser } from '@/boot/session'
import { activate, offerRecovery, vaultStatus, closeVault, finishUnlock, provisionBackup, unlocked } from './session'
import { createPasskey, supportsPasskeys, unlockPasskey, usedPasskey } from './passkey'
import { enroll } from './setup'
import { privateCall } from './transport'
import { changePassword, openLink, unlockVault, type VaultKey } from './crypto'
import { remember, restore, trustScope, trustStatus } from './trust'

const native = Boolean(import.meta.env.VITE_NATIVE)
const site = siteOrigin()
const dialog = ref<HTMLDialogElement>()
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
const offerPasskey = computed(() =>
  !recovering.value && !resetting.value && canPasskey && (creating.value || Boolean(account.value?.passkeys?.length)))
const fieldLabel = computed(() => recovering.value && !resetting.value ? __('Recovery code') : __('Photos password'))
const hint = computed(() => {
  if (resetting.value) return __('Choose a new Photos password of at least 12 characters. Your other devices will ask for it.')
  if (recovering.value) return __('Enter the recovery code you saved. You will choose a new Photos password next.')
  if (!creating.value) return __('Enter your Photos password to see your photos on this device.')
  return offerPasskey.value
    ? __('Your photos are encrypted on this device before they are uploaded. Create a passkey, or choose a Photos password of at least 12 characters. It is separate from your login.')
    : __('Your photos are encrypted on this device before they are uploaded. Choose a Photos password of at least 12 characters. It is separate from your login.')
})
const focusField = () => nextTick(() => dialog.value?.querySelector<HTMLInputElement>('.vault-field input')?.focus())
watch([loading, recovering, resetting], focusField)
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
  offerRecovery.value = true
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
    if (recovering.value) {
      recovered = await unlockVault(status.envelope, input, true)
      if (!current()) return recovered.fill(0)
      resetting.value = true
      return
    }
    const pass = () => unlockVault(status.envelope!, input)
    const key = /^link-[a-zA-Z0-9_-]{22}$/.test(input.trim())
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
onMounted(() => {
  dialog.value?.showModal()
  load()
})
onBeforeUnmount(() => {
  disposed = true
  recovered?.fill(0)
  dialog.value?.close()
})
</script>

<style scoped>
.vault {
  width: min(calc(100% - 2rem), 24rem);
  max-width: 100%;
  border-radius: 1rem;
  max-height: 100dvh;
  padding: var(--inset-top, 0px) 0 var(--inset-bottom, 0px);
  margin: auto;
  overscroll-behavior: contain;
}
.vault::backdrop {
  background: rgb(0 0 0 / 55%);
}
</style>
