<template>
  <SettingsHeader :title="__('Security')" />
  <SettingsBody>
    <SettingsRow
      :title="__('Biometric unlock')"
      :description="__('Require biometrics to unlock encrypted photos when Photos starts. Background backup continues independently.')"
    >
      <Switch :model-value="enabled" :disabled="busy || !available || !unlocked" @update:model-value="change" />
    </SettingsRow>
    <p v-if="!unlocked" class="text-p-base text-ink-gray-6">{{ __('Unlock Photos first.') }}</p>
    <p v-else-if="!busy && !available" class="text-p-base text-ink-gray-6">
      {{ __('Set up strong biometrics in Android settings and unlock Photos on this phone first.') }}
    </p>
  </SettingsBody>
</template>

<script setup lang="ts">
import { ref, watch } from 'vue'
import { SettingsHeader, SettingsBody, SettingsRow, Switch, toast } from 'frappe-ui'
import { siteOrigin } from '../../native/site'
import { currentKey, unlocked, vaultStatus } from '../../vault/session'
import { trustScope, trustStatus, changeBiometrics } from '../../vault/trust'

const busy = ref(false)
const available = ref(false)
const enabled = ref(false)
let scope = ''

watch(unlocked, async (open) => {
  available.value = false
  if (!open) return
  busy.value = true
  try {
    const { user, envelope } = await vaultStatus()
    if (!envelope) return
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
