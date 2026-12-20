<template>
  <dialog
    @keydown.stop
    ref="dialog"
    aria-labelledby="vault-heading"
    class="vault bg-surface-base text-ink-gray-9"
    @cancel.prevent="back"
  >
    <header class="sticky top-0 z-10 flex items-center gap-2 border-b bg-surface-base p-3">
      <Button variant="ghost" :aria-label="__('Back')" @click="back">
        <template #icon><LucideArrowLeft class="size-5" /></template>
      </Button>
      <h1 id="vault-heading" class="min-w-0 flex-1 truncate text-lg font-semibold">
        {{ chosen?.meta?.name || __('Encrypted photos') }}
      </h1>
      <Button v-if="chosen && original" @click="save">{{ native ? __('Save') : __('Download') }}</Button>
      <template v-else-if="unlocked && !chosen">
        <Button :disabled="upload.active" @click="lockView">{{ __('Lock') }}</Button>
        <Button variant="solid" @click="pickAndUpload()">{{ __('Upload') }}</Button>
      </template>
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
                  'Choose a unique passphrase of at least 12 characters. Only your devices can unlock new photos and thumbnails. Existing photos are unchanged.',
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
    <div v-else-if="chosen" class="flex h-[80dvh] flex-col items-center justify-center gap-3 p-3">
      <img
        class="min-h-0 max-w-full object-contain"
        :src="original && !unsupported ? original : thumb(chosen)"
        :alt="chosen.meta?.name"
        @error="unsupported = true"
      />
      <p v-if="unsupported">{{ __('Preview only. Download the original to open this format.') }}</p>
      <p v-else-if="!original && !error">{{ __('Decrypting original…') }}</p>
      <p v-if="saved">{{ __('Saved to device') }}</p>
    </div>
    <template v-else>
      <div class="flex items-center justify-between gap-3 px-4 py-3 text-base text-ink-gray-7">
        <span>{{
          native
            ? __('Lock hides your photos. Enabled backups continue on this phone.')
            : __('Newest uploads first. Lock before leaving this device.')
        }}</span>
        <Button variant="ghost" :disabled="loading" @click="refresh">{{ __('Refresh') }}</Button>
      </div>
      <Button v-if="backupFailed" class="mx-4 mb-3" @click="connect">{{
        __('Retry unlocking phone backup')
      }}</Button>
      <p v-if="upload.active" class="px-4 py-2">
        {{ __('Uploading {0} of {1}', [upload.done, upload.total]) }}
      </p>
      <p v-else-if="upload.items.some((item) => item.status === 'failed')" role="alert" class="p-4">
        {{ __('Some photos failed. Close this view to review uploads and retry.') }}
      </p>
      <div class="grid grid-cols-3 gap-1 p-1 sm:grid-cols-5 lg:grid-cols-7">
        <button
          v-for="row in rows"
          :key="row.name"
          class="aspect-square overflow-hidden bg-surface-gray-2"
          @click="row.meta ? view(row) : retry(row)"
        >
          <img v-if="row.meta" class="size-full object-cover" :src="thumb(row)" :alt="row.meta.name" />
          <span v-else-if="row.failed">{{ __('Retry preview') }}</span>
        </button>
      </div>
      <div class="p-8 text-center text-base text-ink-gray-6">
        <p v-if="loading">{{ __('Loading…') }}</p>
        <Button v-else-if="more" @click="next">{{ __('Load more') }}</Button>
        <p v-else-if="!rows.length && !error">{{ __('Upload a photo to start your encrypted library.') }}</p>
      </div>
    </template>
  </dialog>
</template>

<script setup lang="ts">
import { onMounted, onBeforeUnmount, ref, shallowRef } from 'vue'
import { Button } from 'frappe-ui'
import LucideArrowLeft from '~icons/lucide/arrow-left'
import LucideLock from '~icons/lucide/lock'
import { useBackClose } from '../composables/useBackClose'
import { onUploaded, pickAndUpload, upload } from '../data/uploads'
import { photosBackup } from '../native/backup'
import {
  activate,
  backupFailed,
  closeVault,
  currentKey,
  lock,
  provisionBackup,
  unlocked,
  vaultCall,
} from './session'
import { base64, createVault, decryptOriginal, decryptPreview, unlockVault, type Preview } from './crypto'

type Row = { name: string; title: string; meta?: Preview; failed?: boolean }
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
let offset = 0
const loading = ref(false)
const rows = ref<Row[]>([])
const more = ref(false)
const chosen = ref<Row>()
const original = ref('')
const saved = ref(false)
const unsupported = ref(false)
const thumb = (row: Row) => 'data:image/jpeg;base64,' + row.meta?.thumb
let controller = new AbortController()
let disposed = false
let viewRequest: AbortController | undefined

async function load() {
  if (unlocked.value) return refresh()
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
      'Setup could not be confirmed. Close and reopen Encrypted photos to check before trying again.',
    )
  } finally {
    busy.value = false
  }
}

function ready() {
  if (native) connect()
  refresh()
}

async function connect() {
  try {
    await provisionBackup()
    backupFailed.value = false
  } catch {
    backupFailed.value = true
  }
}

function refresh() {
  controller.abort()
  controller = new AbortController()
  offset = 0
  rows.value = []
  error.value = ''
  next()
}

async function next() {
  const { signal } = controller
  loading.value = true
  try {
    const page = await vaultCall<Row[]>('library', { start: offset })
    if (signal.aborted) return
    offset += page.length
    more.value = page.length === 48
    const start = rows.value.length
    const existing = new Set(rows.value.map((row) => row.name))
    rows.value.push(...page.filter((row) => !existing.has(row.name)))
    const queue = rows.value.slice(start)
    await Promise.all(
      Array.from({ length: 4 }, async () => {
        while (queue.length && !signal.aborted) await retry(queue.shift()!)
      }),
    )
  } catch {
    if (!signal.aborted) error.value = __('Could not load photos. Refresh to retry.')
  } finally {
    if (!signal.aborted) loading.value = false
  }
}

async function bytes(url: string, signal: AbortSignal) {
  const response = await fetch(url, { cache: 'no-store', signal })
  if (!response.ok) throw new Error()
  return response.arrayBuffer()
}

async function retry(row: Row) {
  row.failed = false
  const { signal } = controller
  try {
    const data = await bytes(
      '/api/method/photos.api.vault.preview?node=' + encodeURIComponent(row.name),
      signal,
    )
    row.meta = await decryptPreview(currentKey(), row.title, data)
  } catch {
    if (!signal.aborted) row.failed = true
  }
}

async function view(row: Row) {
  error.value = ''
  chosen.value = row
  const { signal } = (viewRequest = new AbortController())
  try {
    const data = await bytes(
      '/api/suite/drive/nodes/' + encodeURIComponent(row.name) + '/content?download=1',
      signal,
    )
    const result = await decryptOriginal(currentKey(), row.title, data)
    if (signal.aborted) return
    if (result.byteLength !== row.meta!.size) throw new Error()
    original.value = URL.createObjectURL(new Blob([result], { type: row.meta!.mime }))
  } catch {
    if (!signal.aborted)
      error.value = __('Could not open the original. Check the connection or file integrity.')
  }
}

async function save() {
  if (!chosen.value?.meta || !original.value) return
  const { name, mime } = chosen.value.meta
  if (native) {
    const request = viewRequest
    try {
      const { plugin } = await photosBackup()
      const data = base64(await (await fetch(original.value)).arrayBuffer())
      if (request?.signal.aborted) return
      await plugin.saveVaultPhoto({ name, mime, data })
      saved.value = true
    } catch {
      error.value = __('Unable to save this photo to your device.')
    }
  } else {
    const link = document.createElement('a')
    link.href = original.value
    link.download = name
    link.click()
  }
}

function clearView() {
  viewRequest?.abort()
  if (original.value) URL.revokeObjectURL(original.value)
  original.value = ''
  chosen.value = undefined
  unsupported.value = saved.value = false
  error.value = ''
}

function back() {
  if (chosen.value) clearView()
  else closeVault()
}

function lockView() {
  controller.abort()
  rows.value = []
  lock()
  load()
}

useBackClose(() => true, back)

onMounted(() => {
  dialog.value?.showModal()
  load()
})
onBeforeUnmount(
  onUploaded(() => {
    if (!upload.active && unlocked.value && !chosen.value) refresh()
  }),
)
onBeforeUnmount(() => {
  disposed = true
  controller.abort()
  clearView()
  dialog.value?.close()
})
</script>

<style scoped>
.vault {
  width: min(100%, 72rem);
  max-width: 100%;
  height: 100dvh;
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
