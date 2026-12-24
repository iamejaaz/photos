<template>
  <BottomSheet v-model:open="accountSheet.open">
    <div class="flex flex-col pb-[calc(1rem+var(--inset-bottom,0px))]">
      <div class="flex items-center gap-3 px-5 pb-4 pt-1">
        <Avatar size="3xl" :image="image" :label="fullName || user" />
        <div class="min-w-0">
          <div class="truncate text-lg font-semibold text-ink-gray-9">{{ fullName || user }}</div>
          <div v-if="fullName && fullName !== user" class="truncate text-base text-ink-gray-6">
            {{ user }}
          </div>
          <div class="truncate text-sm text-ink-gray-5">{{ host }}</div>
          <div v-if="storage" class="truncate text-sm text-ink-gray-5">{{ storage }}</div>
        </div>
      </div>
      <div v-if="others.length" class="border-t border-outline-gray-1 py-1">
        <div v-for="other in others" :key="other.url" class="flex items-center pr-3">
          <button
            class="flex min-w-0 flex-1 items-center gap-3 px-5 py-2.5 text-left active:bg-surface-gray-2"
            @click="switchTo(other)"
          >
            <Avatar size="xl" :image="other.image ?? undefined" :label="other.fullName || other.user" />
            <div class="min-w-0">
              <div class="truncate text-base font-medium text-ink-gray-8">
                {{ other.fullName || other.user }}
              </div>
              <div class="truncate text-sm text-ink-gray-5">{{ hostOf(other.url) }}</div>
            </div>
          </button>
          <Button variant="ghost" :aria-label="__('Remove from this phone')" @click="removing = other">
            <template #icon><LucideX class="size-4" /></template>
          </Button>
        </div>
      </div>
      <div class="border-t border-outline-gray-1 py-1">
        <ListRow
          v-if="native"
          class="px-5"
          :icon="LucidePlus"
          :label="__('Add another site')"
          @click="addSite"
        />
        <ListRow
          class="px-5"
          :icon="LucideSettings"
          :label="__('Settings')"
          @click="openPhotoSettings"
        />
        <ListRow
          class="px-5"
          :icon="LucideMessageSquareWarning"
          :label="__('Report a problem')"
          @click="openReport"
        />
        <ListRow
          class="px-5"
          :icon="LucideLogOut"
          :label="native ? __('Sign out of this site') : __('Sign out')"
          :disabled="signingOut"
          @click="native ? (confirmSignOut = true) : signOut()"
        />
      </div>
      <div
        v-if="availableUpdate"
        class="mx-5 mt-2 flex items-center gap-3 rounded-7 bg-surface-gray-2 px-3 py-2.5"
      >
        <div class="min-w-0 flex-1">
          <div class="text-base font-medium text-ink-gray-9">{{ __('Update available') }}</div>
          <div class="text-sm text-ink-gray-6">
            {{
              updateProgress === null
                ? __('Frappe Photos {0}', [availableUpdate.version_name])
                : __('Downloading {0}%', [updateProgress])
            }}
          </div>
        </div>
        <Button variant="solid" :loading="updateProgress !== null" @click="installUpdate">
          {{ __('Update') }}
        </Button>
      </div>
      <div v-if="appVersion" class="px-5 pt-2 text-center text-sm text-ink-gray-5">
        {{ __('Frappe Photos {0}', [appVersion]) }}
      </div>
    </div>
  </BottomSheet>
  <Dialog
    v-if="native"
    v-model:open="confirmSignOut"
    :title="__('Sign out of this site?')"
    :message="[__('Backup of this phone stops until you sign in again.'), reopenWarning()].join(' ').trim()"
    icon="lucide-log-out"
    theme="red"
    size="sm"
    :actions="[
      { label: __('Cancel'), onClick: () => (confirmSignOut = false) },
      { label: __('Sign out'), variant: 'solid', theme: 'red', onClick: signOut },
    ]"
  />
  <Dialog
    v-if="native"
    :open="!!removing"
    :title="__('Remove this site?')"
    :message="
      removing
        ? [
            __('This signs you out of {0} on this phone. To use it again, add the site and sign in.', [
              hostOf(removing.url),
            ]),
            reopenWarning(removing.url),
          ].join(' ').trim()
        : ''
    "
    icon="lucide-log-out"
    theme="red"
    size="sm"
    :actions="[
      { label: __('Cancel'), onClick: () => (removing = null) },
      { label: __('Remove'), variant: 'solid', theme: 'red', onClick: remove },
    ]"
    @update:open="removing = null"
  />
</template>

<script setup lang="ts">
import { forgetDevice, maySignOut, reopenWarning } from '../vault/trust'
import { computed, ref, watch } from 'vue'
import { Avatar, BottomSheet, Button, Dialog } from 'frappe-ui'
import LucideLogOut from '~icons/lucide/log-out'
import LucideMessageSquareWarning from '~icons/lucide/message-square-warning'
import LucidePlus from '~icons/lucide/plus'
import LucideSettings from '~icons/lucide/settings'
import LucideX from '~icons/lucide/x'

import { fullName, getSessionUser, imageURL, useSessionStore } from '@/boot/session'
import { mediaUrl } from '../resources/media'
import ListRow from './ListRow.vue'
import { reportProblem } from '../data/problems'
import { accountSheet, openSettings } from '../data/dialogs'
import { clearRecentSearches } from '../data/search'
import { getStorage, spaceText } from '../resources/account'
import { appVersion, availableUpdate, checkForUpdate, installUpdate, updateProgress } from '../data/appUpdate'
import type { Account } from '../native/sites'

const native = Boolean(import.meta.env.VITE_NATIVE)
const SHEET_CLOSE_MS = 350
const user = getSessionUser() ?? ''
const image = computed(() => (imageURL.value ? mediaUrl(imageURL.value) : undefined))
const hostOf = (url: string) => new URL(url).host
const host = ref(window.location.host)
const others = ref<Account[]>([])
const signingOut = ref(false)
const confirmSignOut = ref(false)
const removing = ref<Account | null>(null)
const storage = ref('')

checkForUpdate()

watch(
  () => accountSheet.open,
  async (open) => {
    if (open)
      getStorage()
        .then((usage) => (storage.value = spaceText(usage)))
        .catch(() => {})
    if (!native) return
    const [{ siteOrigin }, { savedAccounts }] = await Promise.all([
      import('../native/site'),
      import('../native/sites'),
    ])
    host.value = hostOf(siteOrigin())
    others.value = (await savedAccounts()).filter((account) => account.url !== siteOrigin())
  },
  { immediate: true },
)

async function switchTo(account: Account) {
  const { switchAccount } = await import('../native/sites')
  await switchAccount(account)
}

async function remove() {
  const account = removing.value
  removing.value = null
  if (!account) return
  const [{ forgetAccount }, { signOut }] = await Promise.all([
    import('../native/sites'),
    import('../native/auth'),
  ])
  signOut(account.url, account.clientId).catch(() => {})
  await forgetAccount(account.url)
  others.value = others.value.filter((item) => item.url !== account.url)
}

async function addSite() {
  const { startAddingSite } = await import('../native/sites')
  startAddingSite()
}

function openReport() {
  accountSheet.open = false
  setTimeout(reportProblem, SHEET_CLOSE_MS)
}

function openPhotoSettings() {
  accountSheet.open = false
  setTimeout(openSettings, SHEET_CLOSE_MS)
}

async function signOut() {
  if (!(await maySignOut('signOut', native))) return
  signingOut.value = true
  clearRecentSearches()
  if (native) {
    const { signOutOfThisSite } = await import('../native/account')
    return signOutOfThisSite()
  }
  await forgetDevice()
  await useSessionStore().logout.submit()
  window.location.href = `/login?redirect-to=${encodeURIComponent('/photos')}`
}
</script>
