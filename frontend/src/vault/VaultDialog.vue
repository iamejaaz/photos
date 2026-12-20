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
      <template v-else-if="pending">
        <h2 class="text-xl font-semibold">{{ __('Save your recovery code') }}</h2>
        <p class="my-4 text-p-base">
          {{
            __(
              'Write this down and keep it offline. If you lose both your passphrase and this code, your encrypted photos cannot be recovered.',
            )
          }}
        </p>
        <code class="block select-all break-all rounded-8 bg-surface-gray-2 p-4 text-lg">{{
          pending.recovery
        }}</code>
        <label class="my-5 flex items-center gap-2 text-base">
          <input v-model="confirmed" type="checkbox" /> {{ __('I saved this code somewhere safe') }}
        </label>
        <Button variant="solid" :disabled="!confirmed || busy" @click="register">{{
          __('Finish setup')
        }}</Button>
      </template>
      <form v-else class="flex flex-col gap-4" @submit.prevent="submit">
        <h2 class="text-xl font-semibold">
          {{ account.envelope ? __('Unlock your photos') : __('Set up encryption') }}
        </h2>
        <p class="text-p-base text-ink-gray-7">
          {{
            account.envelope
              ? __('Use the same passphrase or recovery code on each of your devices.')
              : __(
                  'Choose a unique passphrase of at least 12 characters. Only your devices can unlock new photos, videos and thumbnails. Existing photos are unchanged.',
                )
          }}
        </p>
        <label class="text-base"
          >{{ recovery ? __('Recovery code') : __('Passphrase') }}
          <input
            v-model="secret"
            type="password"
            autocomplete="off"
            required
            :minlength="recovery ? 43 : 12"
          />
        </label>
        <label v-if="!account.envelope" class="text-base"
          >{{ __('Confirm passphrase') }}
          <input v-model="repeat" type="password" autocomplete="off" required />
        </label>
        <Button type="submit" variant="solid" :loading="busy">{{
          account.envelope ? __('Unlock') : __('Continue')
        }}</Button>
        <Button
          v-if="account.envelope"
          type="button"
          variant="ghost"
          @click="toggleRecovery"
        >
          {{ recovery ? __('Use passphrase') : __('Use recovery code') }}
        </Button>
      </form>
    </div>
  </dialog>
</template>
<script setup lang="ts">
import { onMounted, onBeforeUnmount, ref, shallowRef } from 'vue'
import { Button } from 'frappe-ui'
import LucideArrowLeft from '~icons/lucide/arrow-left'
import LucideLock from '~icons/lucide/lock'
import { useBackClose } from '../composables/useBackClose'
import { activate, backupFailed, closeVault, finishUnlock, provisionBackup, unlocked, vaultCall } from './session'
import { createVault, unlockVault } from './crypto'
type Account = { user: string; envelope: string | null }
const native = Boolean(import.meta.env.VITE_NATIVE)
const dialog = ref<HTMLDialogElement>()
const account = ref<Account>()
const secret = ref('')
const repeat = ref('')
const recovery = ref(false)
const pending = shallowRef<Awaited<ReturnType<typeof createVault>>>()
const confirmed = ref(false)
const busy = ref(false)
const error = ref('')
const loading = ref(false)
let disposed = false
async function load() {

  account.value = undefined
  confirmed.value = recovery.value = false
  loading.value = true
  error.value = ''
  try {
    if (!globalThis.crypto?.subtle) {
      error.value = __('Encryption requires HTTPS and a browser with Web Crypto support.')
      return
    }
    account.value = await vaultCall<Account>('status')
  } catch {
    error.value = __('Cannot load encryption settings. Check your secure connection and site version.')
  } finally {
    loading.value = false
  }
}

function toggleRecovery() {
  recovery.value = !recovery.value
  secret.value = error.value = ''
}

async function submit() {
  if (!account.value || busy.value) return
  error.value = ''
  busy.value = true
  try {
    if (!account.value.envelope) {
      if (secret.value !== repeat.value || secret.value.trim().length < 12) {
        error.value = __('Enter matching passphrases of at least 12 characters.')
        return
      }
      pending.value = await createVault(secret.value)
    } else {
      const key = await unlockVault(account.value.envelope, secret.value, recovery.value)
      if (!disposed) activate(key, account.value.user)
    }
    secret.value = repeat.value = ''
  } catch {
    error.value = __('Could not unlock photos. Check your passphrase or recovery code.')
  } finally {
    busy.value = false
  }
  if (unlocked.value && !disposed) ready()
}

async function register() {
  if (!pending.value || !confirmed.value || busy.value) return
  busy.value = true
  try {
    const user = await vaultCall<string>('create', {
      envelope: pending.value.envelope,
      user: account.value?.user,
    })
    const stored = await vaultCall<Account>('status')
    if (disposed) return
    if (user !== account.value?.user || user !== stored.user || stored.envelope !== pending.value.envelope)
      throw new Error()
    activate(pending.value.key, user)
    pending.value = undefined
    ready()
  } catch {
    error.value = __(
      'Setup could not be confirmed. Close and reopen Photos to check before trying again.',
    )
  } finally {
    busy.value = false
  }
}

async function ready() {
  if (native) await connect()
  if (!disposed && unlocked.value) finishUnlock()
}

async function connect() {
  try {
    await provisionBackup()
    backupFailed.value = false
  } catch {
    backupFailed.value = true
  }
}

useBackClose(() => true, closeVault)
onMounted(() => {
  dialog.value?.showModal()
  load()
})
onBeforeUnmount(() => {
  disposed = true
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
