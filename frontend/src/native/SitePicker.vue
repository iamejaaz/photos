<template>
  <div
    class="fixed inset-0 flex flex-col items-center overflow-y-auto bg-surface-base px-6 py-10 sm:justify-center"
    :style="{ paddingTop: pan ? `calc(2.5rem + ${pan}px)` : undefined }"
  >
    <form class="flex w-full max-w-sm flex-col items-center gap-5 text-center" @submit.prevent="connect">
      <img src="/pwa/icon-192.png" alt="" class="size-16" />
      <div>
        <h1 class="text-xl font-semibold text-ink-gray-9">{{ __('Frappe Photos') }}</h1>
        <p class="mt-1 text-base text-ink-gray-6">
          {{
            cancellable
              ? __('Enter the address of another site. You stay signed in to your current one.')
              : __('Enter the address of your site to sign in.')
          }}
        </p>
      </div>
      <TextInput
        v-model="address"
        class="w-full"
        size="lg"
        placeholder="photos.example.com"
        inputmode="url"
        enterkeyhint="go"
        autocapitalize="off"
        autocorrect="off"
        autofocus
      />
      <ErrorMessage v-if="error" :message="error" />
      <p v-if="!cancellable" class="text-sm text-ink-gray-5">
        {{
          __(
            'This is the address where you open Frappe Photos in a browser. No site yet? Ask whoever set up Frappe Photos for you.',
          )
        }}
      </p>
      <Button
        variant="solid"
        size="lg"
        class="w-full"
        type="submit"
        :loading="busy"
        :disabled="!address.trim()"
      >
        {{ __('Continue') }}
      </Button>
      <p v-if="ios" class="text-balance text-sm text-ink-gray-5">
        {{ __('iOS then asks to let Frappe Photos open your site to sign in.') }}
      </p>
      <div v-if="others.length" class="flex w-full flex-col gap-2 pt-2">
        <div class="text-sm text-ink-gray-5">{{ __('Or go to a site you are signed in to') }}</div>
        <button
          v-for="other in others"
          :key="other.url"
          type="button"
          class="flex w-full items-center gap-3 rounded-6 border border-outline-gray-2 px-3 py-2.5 text-left active:bg-surface-gray-2"
          @click="switchAccount(other)"
        >
          <Avatar size="lg" :image="other.image ?? undefined" :label="other.fullName || other.user" />
          <div class="min-w-0">
            <div class="truncate text-base font-medium text-ink-gray-8">
              {{ other.fullName || other.user }}
            </div>
            <div class="truncate text-sm text-ink-gray-5">{{ hostOf(other.url) }}</div>
          </div>
        </button>
      </div>
      <Button v-if="cancellable" variant="ghost" size="lg" class="w-full" @click="cancel">
        {{ __('Cancel') }}
      </Button>
    </form>
  </div>
</template>

<script setup lang="ts">
import { ref, watch } from 'vue'
import { useEventListener } from '@vueuse/core'
import { Avatar, Button, ErrorMessage, TextInput } from 'frappe-ui'

import { isCancelledSignIn, signIn } from './auth'
import { nativePlatform } from './platform'
import { secureSite } from './site'
import { clearOfflineData } from './offline'
import { tokenStore } from './auth'
import {
  type Account,
  type Site,
  lastSiteAddress,
  markSignedOut,
  normalizeSiteUrl,
  probeSite,
  siteProblem,
  saveSite,
  savedAccounts,
  signedOutOf,
  stopAddingSite,
  switchAccount,
} from './sites'

const props = defineProps<{ site?: Site | null; notice?: string; cancellable?: boolean }>()
const address = ref(props.site?.url.replace(/^https:\/\//, '') ?? '')
const error = ref(props.notice ?? '')
const busy = ref(false)
const others = ref<Account[]>([])
const hostOf = (url: string) => new URL(url).host
const ios = nativePlatform() === 'ios'
const pan = ref(0)
useEventListener(window.visualViewport, ['resize', 'scroll'], () => {
  pan.value = window.visualViewport?.offsetTop ?? 0
})

watch(address, () => (error.value = ''))

if (!address.value && !props.cancellable) {
  lastSiteAddress().then((last) => {
    if (!address.value) address.value = last
  })
}

savedAccounts().then(async (accounts) => {
  const usable = await Promise.all(
    accounts.map(async (account) =>
      secureSite(account.url) && account.url !== props.site?.url && !props.cancellable && (await tokenStore.get(account.url))
        ? account
        : null,
    ),
  )
  others.value = usable.filter((account): account is Account => Boolean(account))
})

const messages = {
  unreachable: __('Could not reach this site. Check the address and your connection.'),
  'not-photos': __('Frappe Photos is not installed on this site.'),
  'no-client': __('This site is not set up for the Frappe Photos app yet. Ask your administrator to update Frappe Photos.'),
}

function cancel() {
  stopAddingSite()
  window.location.replace('/')
}

async function connect() {
  error.value = ''
  const url = normalizeSiteUrl(address.value)
  if (!url) {
    error.value = __('Enter a valid HTTPS site address.')
    return
  }
  busy.value = true
  try {
    const probe = await probeSite(url)
    if ('error' in probe) {
      error.value = probe.error === 'down' ? siteProblem(url, probe.status) : messages[probe.error]
      return
    }
    if (probe.site.url === props.site?.url && (await tokenStore.get(probe.site.url))) {
      window.location.replace('/')
      return
    }
    const chooseAccount =
      probe.chooseAccount && (props.cancellable || (await signedOutOf()) === probe.site.url)
    await signIn(probe.site.url, probe.site.clientId, undefined, chooseAccount)
    await clearOfflineData()
    await markSignedOut(null)
    stopAddingSite()
    await saveSite(probe.site)
    window.location.replace('/')
  } catch (e) {
    if (!isCancelledSignIn(e)) error.value = (e as Error).message
  } finally {
    busy.value = false
  }
}
</script>
