<template>
  <div v-if="settings" class="divide-y divide-outline-gray-1">
    <div v-if="expired" class="flex items-center gap-2 pb-3 text-base text-ink-red-7" role="alert">
      <LucideLink2Off class="size-4 shrink-0" />
      {{ __('This link expired on {0}. People who have it can no longer open the album.', [expiredOn]) }}
    </div>
    <SettingsRow
      v-if="enrolled === false"
      :title="__('Let people add photos')"
      :description="__('Anyone with the link can upload. They are asked for their name.')"
    >
      <Switch v-model="form.allow_uploads" @update:model-value="save()" />
    </SettingsRow>
    <SettingsRow :title="__('Allow downloads')" :description="encrypted ? __('When off, visitors see small previews only, so photos look blurry when opened, and videos do not play.') : __('Show download and export buttons.')">
      <Switch v-model="form.allow_download" @update:model-value="save()" />
    </SettingsRow>
    <SettingsRow :title="__('Link expires')" :description="__('After this, the link stops working.')">
      <div class="flex items-center gap-1">
        <DatePicker
          v-model="form.link_expires_on"
          :placeholder="__('Never')"
          :min="today"
          class="w-36"
          @update:model-value="save()"
        />
        <Button
          v-if="form.link_expires_on"
          variant="ghost"
          :aria-label="__('Clear')"
          @click="((form.link_expires_on = ''), save())"
        >
          <template #icon><LucideX class="size-4" /></template>
        </Button>
      </div>
    </SettingsRow>
    <SettingsRow
      :title="__('Password')"
      :description="
        settings.has_password ? __('A password is set.') : __('Ask for a password before showing the album.')
      "
    >
      <Button v-if="settings.has_password" :loading="saving" @click="save({ remove_password: true })">
        {{ __('Remove') }}
      </Button>
      <form v-else class="flex items-center gap-1" @submit.prevent="setPassword">
        <Password v-model="password" :placeholder="__('No password')" class="w-36" />
        <Button type="submit" :disabled="!password" :loading="saving">{{ __('Set') }}</Button>
      </form>
    </SettingsRow>
  </div>
</template>

<script setup lang="ts">
import { computed, reactive, ref } from 'vue'
import dayjs from 'dayjs'
import { Button, DatePicker, Password, SettingsRow, Switch, toast } from 'frappe-ui'
import LucideLink2Off from '~icons/lucide/link-2-off'
import LucideX from '~icons/lucide/x'

import { enrolled } from '../vault/session'
import { errorText } from '../resources/drive'
import { type LinkSettings, getLinkSettings, saveLinkSettings } from '../resources/albums'

const props = defineProps<{ album: string; encrypted?: boolean }>()

const settings = ref<LinkSettings | null>(null)
const form = reactive({ allow_uploads: false, allow_download: true, link_expires_on: '' })
const password = ref('')
const saving = ref(false)
const today = dayjs().format('YYYY-MM-DD')
const expired = computed(() => Boolean(form.link_expires_on) && form.link_expires_on < today)
const expiredOn = computed(() => dayjs(form.link_expires_on).format('D MMM YYYY'))

function show(loaded: LinkSettings) {
  Object.assign(form, {
    allow_uploads: Boolean(loaded.allow_uploads),
    allow_download: Boolean(loaded.allow_download),
    link_expires_on: loaded.link_expires_on?.slice(0, 10) ?? '',
  })
  settings.value = loaded
}

getLinkSettings(props.album)
  .then(show)
  .catch(() => toast.error(__('Could not load link settings. Try again.')))

async function save(extra: Record<string, unknown> = {}) {
  saving.value = true
  try {
    show(
      await saveLinkSettings(props.album, {
        allow_uploads: form.allow_uploads,
        allow_download: form.allow_download,
        link_expires_on: form.link_expires_on ? `${form.link_expires_on} 23:59:59` : null,
        ...extra,
      }),
    )
  } catch (error) {
    toast.error(errorText(error) || __('Could not save'))
    if (settings.value) show(settings.value)
  } finally {
    saving.value = false
  }
}

async function setPassword() {
  if (!password.value) return
  await save({ password: password.value })
  password.value = ''
}
</script>
