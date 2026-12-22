<template>
  <dialog
    @keydown.stop
    ref="dialog"
    aria-labelledby="vault-heading"
    class="vault bg-surface-base text-ink-gray-9"
    @cancel.prevent="closeVault"
  >
    <header class="sticky top-0 z-10 flex items-center gap-2 border-b bg-surface-base p-3">
      <Button variant="ghost" :aria-label="__('Back')" @click="closeVault">
        <template #icon><LucideArrowLeft class="size-5" /></template>
      </Button>
      <h1 id="vault-heading" class="min-w-0 flex-1 truncate text-lg font-semibold">
        {{ __('Photos') }}
      </h1>
    </header>
    <div v-if="error" role="alert" class="p-4 text-base text-ink-red-4">{{ error }}</div>
    <div v-if="!unlocked" class="mx-auto max-w-md px-6 py-12">
      <LucideLock class="mb-5 size-7" />
      <p v-if="loading">{{ __('Loading…') }}</p>
      <Button v-else-if="!account" @click="load">{{ __('Retry') }}</Button>
      <form v-else class="flex flex-col gap-4" @submit.prevent="submit">
        <template v-if="pending">
          <h2 class="text-xl font-semibold">{{ __('Save your recovery code') }}</h2>
          <p class="text-p-base">
            {{ __('Photos encrypts new photos, videos and thumbnails on your device. Older files are unchanged.') }}
          </p>
          <code class="block select-all break-all rounded-8 bg-surface-gray-2 p-4 text-lg">{{ pending.recovery }}</code>
          <p class="text-p-base">
            {{ __('Keep this code in a password manager or somewhere safe. You’ll need it on new devices. If you lose it, we can’t restore access.') }}
          </p>
          <label class="flex items-center gap-2 text-base">
            <input v-model="confirmed" type="checkbox" required /> {{ __('I saved this code somewhere safe') }}
          </label>
        </template>
        <template v-else>
          <h2 class="text-xl font-semibold">{{ __('Unlock your photos') }}</h2>
          <Button v-if="native && saved && biometric" type="button" :disabled="busy" @click="resume">
            {{ __('Unlock with biometrics') }}
          </Button>
          <label class="text-base">
            {{ __('Recovery code or Photos passphrase') }}
            <input v-model="secret" type="password" autocomplete="off" required minlength="12" />
          </label>
        </template>
        <label v-if="!android && available && (!saved || error)" class="flex items-start gap-2 text-base">
          <input v-model="trust" type="checkbox" :disabled="busy" />
          {{ native ? __('Use biometrics to unlock Photos on this device') : __('Trust this browser. Anyone using this signed-in browser can open your photos.') }}
        </label>
        <p v-if="android && !saved" class="text-p-base text-ink-gray-6">
          {{ __('This phone will remember your key while signed in. You can require biometrics in Settings → Security.') }}
        </p>
        <Button type="submit" variant="solid" :disabled="!!pending && !confirmed" :loading="busy">
          {{ pending ? __('Continue') : __('Unlock') }}
        </Button>
      </form>
    </div>
  </dialog>
</template>
<script setup lang="ts">
import { onMounted, onBeforeUnmount, ref, shallowRef } from 'vue'
import { Button, toast } from 'frappe-ui'
import LucideArrowLeft from '~icons/lucide/arrow-left'
import LucideLock from '~icons/lucide/lock'
import { useBackClose } from '../composables/useBackClose'
import { siteOrigin } from '../native/site'
import { getSessionUser } from '@/boot/session'
import { activate, vaultStatus, closeVault, finishUnlock, provisionBackup, unlocked, vaultCall } from './session'
import { createVault, unlockVault, type VaultKey } from './crypto'
import { android, remember, restore, trustScope, trustStatus } from './trust'

const native = Boolean(import.meta.env.VITE_NATIVE)
const site = siteOrigin()
const dialog = ref<HTMLDialogElement>()
const account = ref<Awaited<ReturnType<typeof vaultStatus>>>()
const secret = ref('')
const pending = shallowRef<Awaited<ReturnType<typeof createVault>>>()
const confirmed = ref(false)
const available = ref(false)
const saved = ref(false)
const biometric = ref(false)
const trust = ref(false)
const busy = ref(false)
const error = ref('')
const loading = ref(true)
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
    const status = await vaultStatus()
    if (disposed) return
    if (!status.envelope) pending.value = await createVault()
    if (disposed) return pending.value?.key.fill(0)
    scope = await trustScope(site, status.user, status.envelope ?? pending.value!.envelope)
    const device = await trustStatus(scope)
    account.value = status
    biometric.value = device.biometric
    available.value = device.available
    saved.value = !!status.envelope && device.saved
    if (saved.value && current()) await resume()
  } catch {
    pending.value?.key.fill(0)
    pending.value = undefined
    error.value = __('Cannot load encryption settings. Check your secure connection and site version.')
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
    error.value = __('Could not unlock automatically. Use your recovery code or Photos passphrase.')
  } finally {
    busy.value = false
  }
}

async function submit() {
  const status = account.value
  if (!status || busy.value || !current()) return
  busy.value = true
  error.value = ''
  try {
    if (pending.value) {
      if (!confirmed.value) return
      const { key, envelope } = pending.value
      const user = await vaultCall<string>('create', { envelope, user: status.user })
      const stored = await vaultStatus()
      if (user !== status.user || user !== stored.user || stored.envelope !== envelope) throw new Error()
      pending.value = undefined
      await ready(key, android ? !saved.value : trust.value)
    } else if (status.envelope) {
      const input = secret.value
      const pass = () => unlockVault(status.envelope!, input)
      const key = /^[a-zA-Z0-9_-]{43}$/.test(input.trim())
        ? await unlockVault(status.envelope, input, true).catch(pass)
        : await pass()
      secret.value = ''
      await ready(key, android ? !saved.value : trust.value)
    }
  } catch {
    error.value = pending.value
      ? __('Setup could not be confirmed. Close and reopen Photos to check before trying again.')
      : __('Could not unlock photos. Check your passphrase or recovery code.')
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
  activate(key, account.value!.user)
  if (native) await provisionBackup()
  if (!disposed && unlocked.value) finishUnlock()
}

useBackClose(() => true, closeVault)
onMounted(() => {
  dialog.value?.showModal()
  load()
})
onBeforeUnmount(() => {
  disposed = true
  pending.value?.key.fill(0)
  dialog.value?.close()
})
</script>

<style scoped>
.vault {
  width: min(100%, 32rem);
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
input[type='password'] {
  @apply mt-2 block w-full rounded-8 border bg-surface-base p-3 text-lg;
}
</style>
