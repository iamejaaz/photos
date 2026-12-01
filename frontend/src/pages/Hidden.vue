<template>
  <PhotosHeader :title="__('Hidden')" mode="hidden" hide-upload>
    <template v-if="unlocked" #actions>
      <Button variant="ghost" @click="relock">
        <template #prefix><LucideLock class="size-4" /></template>
        {{ __('Lock') }}
      </Button>
    </template>
  </PhotosHeader>
  <LoadFailed v-if="checkFailed" :retrying="checking" @retry="check" />
  <div v-else-if="unlocked === null" class="flex justify-center py-24">
    <LoadingIndicator class="size-5 text-ink-gray-5" />
  </div>
  <form
    v-else-if="unlocked === false"
    class="mx-auto flex max-w-xs flex-col items-center gap-3 px-6 py-24 text-center"
    @submit.prevent="unlock"
  >
    <LucideLock class="size-6 text-ink-gray-6" />
    <div class="text-lg font-medium text-ink-gray-8">{{ __('Hidden photos are locked') }}</div>
    <template v-if="codeSentTo">
      <div class="text-base text-ink-gray-5">
        {{ __('Enter the 6 digit code we sent to {0}.', [codeSentTo]) }}
      </div>
      <TextInput
        v-model="code"
        class="w-full"
        :aria-label="__('Code')"
        inputmode="numeric"
        autocomplete="one-time-code"
        :maxlength="6"
        autofocus
      />
    </template>
    <div v-else-if="!hasPassword" class="text-base text-ink-gray-5">
      {{ __('Your account has no password yet. Get a code by email to see them.') }}
    </div>
    <template v-else>
      <div class="text-base text-ink-gray-5">{{ __('Enter your account password to see them.') }}</div>
      <Password v-model="password" class="w-full" :aria-label="__('Password')" :autofocus="!screenLock" />
    </template>
    <ErrorMessage :message="passwordError" />
    <Button v-if="codeSentTo || hasPassword" variant="solid" class="w-full" type="submit" :loading="unlocking">
      {{ __('Unlock') }}
    </Button>
    <Button v-if="screenLock" variant="ghost" class="w-full" :loading="unlocking" @click="screenUnlock">
      <template #prefix><component :is="nativePlatform() === 'ios' ? LucideScanFace : LucideFingerprint" class="size-4" /></template>
      {{ __('Use screen lock') }}
    </Button>
    <Button
      :variant="codeSentTo || hasPassword ? 'ghost' : 'solid'"
      class="w-full"
      :loading="sendingCode"
      @click="sendCode"
    >
      <template #prefix><LucideMail class="size-4" /></template>
      {{ codeSentTo ? __('Send a new code') : __('Email me a code') }}
    </Button>
    <Button v-if="codeSentTo && hasPassword" variant="ghost" class="w-full" @click="codeSentTo = ''">
      {{ __('Use password instead') }}
    </Button>
    <template v-if="!hasPassword">
      <div v-if="passwordLinkSent" class="text-base text-ink-gray-5">
        {{ __('We emailed you a link to set a password.') }}
      </div>
      <Button v-else variant="ghost" class="w-full" :loading="sendingPasswordLink" @click="sendPasswordLink">
        <template #prefix><LucideKeyRound class="size-4" /></template>
        {{ __('Set a password') }}
      </Button>
    </template>
  </form>
  <template v-else-if="unlocked">
    <div class="px-3 pt-3 text-base text-ink-gray-5 sm:px-5">
      {{
        __(
          'Hidden photos stay out of your timeline, search, memories and albums here. They are still in your Drive.',
        )
      }}
    </div>
    <PhotoGrid
      :handle="handle"
      :empty-icon="LucideEyeOff"
      :empty-title="__('Nothing hidden')"
      :empty-text="__('Select photos and choose Hide to keep them here, behind your password.')"
    />
  </template>
</template>

<script setup lang="ts">
import { errorText } from '../resources/drive'
import { onBeforeUnmount, ref } from 'vue'
import { Button, ErrorMessage, LoadingIndicator, Password, TextInput, usePageMeta } from 'frappe-ui'
import LucideEyeOff from '~icons/lucide/eye-off'
import LucideFingerprint from '~icons/lucide/fingerprint'
import LucideKeyRound from '~icons/lucide/key-round'
import LucideLock from '~icons/lucide/lock'
import LucideScanFace from '~icons/lucide/scan-face'
import LucideMail from '~icons/lucide/mail'

import { appPageMeta } from '@/platform/page-meta'
import {
  HIDDEN_PHOTOS,
  emailPasswordLink,
  emailUnlockCode,
  hiddenState,
  lockHidden,
  unlockHidden,
  unlockWithCode,
} from '../resources/hidden'
import LoadFailed from '../components/LoadFailed.vue'
import PhotoGrid from '../components/PhotoGrid.vue'
import PhotosHeader from '../components/PhotosHeader.vue'
import { nativePlatform } from '../native/platform'
import { createFeed } from '../data/feed'

const unlocked = ref<boolean | null>(null)
const password = ref('')
const passwordError = ref('')
const unlocking = ref(false)
const code = ref('')
const codeSentTo = ref('')
const sendingCode = ref(false)
const hasPassword = ref(true)
const sendingPasswordLink = ref(false)
const passwordLinkSent = ref(false)
const handle = createFeed(HIDDEN_PHOTOS)

const screenLock = ref(false)

const checkFailed = ref(false)
const checking = ref(false)

async function check() {
  checking.value = true
  try {
    const state = await hiddenState()
    unlocked.value = state.unlocked
    hasPassword.value = state.has_password
    checkFailed.value = false
    if (!import.meta.env.VITE_NATIVE) return
    screenLock.value = await (await import('../native/deviceUnlock')).screenLockAvailable()
    if (!state.unlocked && screenLock.value) screenUnlock()
  } catch {
    if (unlocked.value === null) checkFailed.value = true
  } finally {
    checking.value = false
  }
}
check()

async function screenUnlock() {
  unlocking.value = true
  passwordError.value = ''
  try {
    const { unlockWithScreenLock } = await import('../native/deviceUnlock')
    if (await unlockWithScreenLock(__('Unlock hidden photos'))) unlocked.value = true
  } catch (error) {
    passwordError.value = errorText(error) || __('Enter your password.')
  } finally {
    unlocking.value = false
  }
}
const timer = setInterval(
  () => unlocked.value && hiddenState().then((state) => (unlocked.value = state.unlocked)),
  60_000,
)
onBeforeUnmount(() => clearInterval(timer))

async function unlock() {
  unlocking.value = true
  passwordError.value = ''
  try {
    if (codeSentTo.value) await unlockWithCode(code.value)
    else await unlockHidden(password.value)
    password.value = ''
    code.value = ''
    codeSentTo.value = ''
    unlocked.value = true
  } catch (error) {
    passwordError.value = errorText(error) || __('That password is not right.')
  } finally {
    unlocking.value = false
  }
}

async function sendCode() {
  sendingCode.value = true
  passwordError.value = ''
  try {
    codeSentTo.value = (await emailUnlockCode()).email
    code.value = ''
  } catch (error) {
    passwordError.value = errorText(error) || __('Could not send the code. Try again in a bit.')
  } finally {
    sendingCode.value = false
  }
}

async function sendPasswordLink() {
  sendingPasswordLink.value = true
  passwordError.value = ''
  try {
    await emailPasswordLink()
    passwordLinkSent.value = true
  } catch (error) {
    passwordError.value = errorText(error) || __('Could not send the link. Try again in a bit.')
  } finally {
    sendingPasswordLink.value = false
  }
}

async function relock() {
  await lockHidden()
  unlocked.value = false
}

usePageMeta(() => appPageMeta(__('Hidden'), 'Photos'))
</script>
