<template>
  <ImportPanel v-if="enrolled === false" />
  <template v-else>
    <SettingsHeader :title="__('Import from Google Photos')" />
    <SettingsBody>
      <p class="text-p-base text-ink-gray-7">
        {{
          __(
            'Google Photos and Takeout imports are paused because they send unencrypted originals to the server. Download your photos first, then upload the images from this device.',
          )
        }}
      </p>
    </SettingsBody>
  </template>
</template>

<script setup lang="ts">
import { defineAsyncComponent } from 'vue'
import { enrolled } from '../../vault/session'
import { SettingsBody, SettingsHeader } from 'frappe-ui'
const ImportPanel = defineAsyncComponent(() => import('./ImportPanel.vue'))
</script>
