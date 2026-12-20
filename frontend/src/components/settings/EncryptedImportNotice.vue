<template>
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

<script setup lang="ts">
import { SettingsBody, SettingsHeader } from 'frappe-ui'
</script>
