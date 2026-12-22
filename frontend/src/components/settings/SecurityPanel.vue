<template>
  <SettingsHeader :title="__('Security')" />
  <SettingsBody>
    <SettingsRow v-if="native"
      :title="__('Biometric unlock')"
      :description="__('Require biometrics to unlock encrypted photos when Photos starts. Background backup continues independently.')"
    >
      <Switch :model-value="enabled" :disabled="busy || !available || !unlocked" @update:model-value="change" />
    </SettingsRow>
    <p v-if="!unlocked" class="text-p-base text-ink-gray-6">{{ __('Unlock Photos first.') }}</p>
    <p v-else-if="native && !busy && !available" class="text-p-base text-ink-gray-6">
      {{ __('Set up biometrics in your device settings and unlock Photos on this device first.') }}
    </p>
    <div v-if="unlocked" class="flex flex-col items-start gap-3 py-4 text-p-base">
      <p>{{ __('Link another signed-in device without sharing your recovery code.') }}</p>
      <Button :disabled="busy" @click="show('link')">{{ __('Link a device') }}</Button>
      <p>{{ __('Keep a recovery code somewhere safe. If you lose all your devices, Photos cannot restore your encrypted files without it.') }}</p>
      <Button :disabled="busy" @click="show('recovery')">{{ __('Show recovery code') }}</Button>
      <template v-if="code">
        <p>{{ code.startsWith('link-') ? __('Use once within five minutes. Only enter this on your own device.') : __('Save privately. Anyone with this code can unlock your library.') }}</p>
        <code class="select-all break-all rounded-8 bg-surface-gray-2 p-3">{{ code }}</code>
        <Button @click="hide">{{ __('Hide') }}</Button>
      </template>
    </div>
  </SettingsBody>
</template>

<script setup lang="ts">
import { createLink, recoveryCode } from '../../vault/crypto'
import { privateCall } from '../../vault/transport'
import { ref, watch, onBeforeUnmount } from 'vue'
import { Button, SettingsHeader, SettingsBody, SettingsRow, Switch, toast } from 'frappe-ui'
import { getSessionUser } from '@/boot/session'
import { siteOrigin } from '../../native/site'
import { activeEnvelope, currentKey, unlocked } from '../../vault/session'
import { trustScope, trustStatus, changeBiometrics } from '../../vault/trust'

const native = Boolean(import.meta.env.VITE_NATIVE)
const code = ref('')
let epoch = 0
let timer: ReturnType<typeof setTimeout>
function hide() {
  epoch++
  code.value = ''
  clearTimeout(timer)
}
document.addEventListener('visibilitychange', hide)
onBeforeUnmount(() => {
  hide()
  document.removeEventListener('visibilitychange', hide)
})

async function show(kind: 'link' | 'recovery') {
  if (busy.value || !unlocked.value) return
  hide()
  busy.value = true
  const attempt = epoch
  try {
    const key = currentKey()
    const user = getSessionUser()
    const envelope = activeEnvelope()
    if (!user || key !== currentKey()) throw new Error()
    const bound = await trustScope(siteOrigin(), user, envelope)
    let text: string
    if (kind === 'link') {
      const link = await createLink(key, bound)
      if (attempt !== epoch || key !== currentKey()) return
      await privateCall('photos.api.device_link.offer', { user, link_id: link.id, packet: link.packet })
      text = 'link-' + link.code
    } else {
      text = await recoveryCode(key, envelope)
    }
    if (attempt !== epoch || key !== currentKey()) return
    code.value = text
    timer = setTimeout(hide, 60000)
  } catch {
    toast.error(kind === 'link' ? __('Could not link this device.') : __('Cannot display this code. For older accounts, use your original code or link another device.'))
  } finally {
    busy.value = false
  }
}

const busy = ref(false)
const available = ref(false)
const enabled = ref(false)
let scope = ''

watch(unlocked, async (open) => {
  available.value = false
  hide()
  if (!open || !native) return
  busy.value = true
  try {
    const user = getSessionUser()
    const envelope = activeEnvelope()
    if (!user) return
    scope = await trustScope(siteOrigin(), user, envelope)
    const status = await trustStatus(scope)
    enabled.value = status.saved && status.biometric
    available.value = status.available && status.saved
  } catch {
    toast.error(__('Could not check biometric unlock.'))
  } finally {
    busy.value = false
  }
}, { immediate: true })

async function change(value: boolean) {
  if (busy.value || !available.value || !unlocked.value) return
  busy.value = true
  try {
    await changeBiometrics(scope, currentKey(), value)
    enabled.value = value
  } catch {
    toast.error(__('Could not change biometric unlock.'))
  } finally {
    busy.value = false
  }
}
</script>
