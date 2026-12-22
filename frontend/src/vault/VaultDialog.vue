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
        <h2 class="text-xl font-semibold">{{ creating || resetting ? __('Set a Photos password') : __('Unlock your photos') }}</h2>
        <p v-if="creating || resetting" class="text-p-base">{{ __('Use at least 12 characters. Photos remembers this device.') }}</p>
        <Button v-if="native && saved && biometric" type="button" :disabled="busy" @click="resume">
          {{ __('Unlock with biometrics') }}
        </Button>
        <label class="text-base">
          {{ recovering && !resetting ? __('Recovery key') : __('Photos password') }}
          <input v-model="secret" type="password" autocomplete="off" required minlength="12" />
        </label>
        <label v-if="!native && !saved" class="flex items-start gap-2 text-base">
          <input v-model="trust" type="checkbox" :disabled="busy" />
          {{ __('Trust this browser. Anyone using this signed-in browser can open your photos.') }}
        </label>
        <Button type="submit" variant="solid" :loading="busy">{{ creating || resetting ? __('Save password') : __('Unlock') }}</Button>
        <Button v-if="!creating && !resetting" type="button" variant="ghost" :disabled="busy" @click="recovering = !recovering; secret = ''; error = ''">
          {{ recovering ? __('Use password') : __('Use recovery key') }}
        </Button>
      </form>
    </div>
  </dialog>
</template>
<script setup lang="ts">
import { onMounted, onBeforeUnmount, ref } from 'vue'
import { Button, toast } from 'frappe-ui'
import LucideArrowLeft from '~icons/lucide/arrow-left'
import LucideLock from '~icons/lucide/lock'
import { useBackClose } from '../composables/useBackClose'
import { siteOrigin } from '../native/site'
import { getSessionUser } from '@/boot/session'
import { activate, offerRecovery, vaultStatus, closeVault, finishUnlock, provisionBackup, unlocked } from './session'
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
const trust = ref(true)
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
  } catch {
    account.value = undefined
    error.value = __('Could not confirm encryption. Check your connection and device storage, then retry.')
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
    const input = secret.value
    secret.value = ''
    if (creating.value) {
      const created = await enroll(site, status.user, current, input)
      if (!created.envelope || !current()) throw new Error()
      account.value = created
      creating.value = false
      offerRecovery.value = true
      scope = await trustScope(site, status.user, created.envelope)
      await ready(await restore(site, scope))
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
      await ready(key, native || trust.value)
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
    await ready(key, !saved.value && (native || trust.value))
  } catch {
    error.value = __('Could not unlock photos. Check your code or passphrase. Device codes expire after five minutes.')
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
