<template>
  <SettingsHeader :title="__('Your data')" />
  <SettingsBody>
    <div class="flex flex-col divide-y divide-outline-gray-1 pt-2">
      <SettingsRow v-if="storage" :title="__('Storage')" :description="storage">
        <Button v-if="largest" @click="openLargest">{{ __('Large files') }}</Button>
      </SettingsRow>
      <SettingsRow
        v-if="!enrolled || plain"
        :title="enrolled ? __('Download unencrypted photos') : __('Download your photos')"
        :description="enrolled ? __('Encrypted photos are in Export.') : __('One zip file with all your photos and videos.')"
      >
        <Button @click="startExport(exportLibrary)">{{ __('Download') }}</Button>
      </SettingsRow>
      <SettingsRow
        :title="__('Delete unencrypted photos')"
        :description="__('Also deletes albums and people. Encrypted photos are kept.')"
      >
        <Button theme="red" :loading="deletingLibrary" @click="confirm = 'library'">
          {{ __('Delete photos') }}
        </Button>
      </SettingsRow>
      <SettingsRow
        v-if="pending !== undefined"
        :title="__('Delete your account')"
        :description="
          pending === 'Pending Approval'
            ? __('Waiting for approval.')
            : pending
              ? __('Check your email to confirm.')
              : __('Deletes your account and all your photos. We email you a link to confirm.')
        "
      >
        <Button theme="red" :disabled="Boolean(pending)" @click="confirm = 'account'">
          {{ pending ? __('Requested') : __('Delete account') }}
        </Button>
      </SettingsRow>
    </div>
    <Dialog
      :open="Boolean(confirm)"
      :title="confirm === 'account' ? __('Delete your account?') : __('Delete unencrypted photos?')"
      size="md"
      @update:open="(open) => !open && (confirm = null)"
    >
      <div class="flex flex-col gap-3 text-base text-ink-gray-7">
        <p>
          {{
            confirm === 'account'
              ? __(
                  'After approval, deletion includes your personal library and its recovery keys. Shared copies and server backups may remain.',
                )
              : __(
                  'Deletes your unencrypted photos, videos, albums, people and memories. Encrypted photos are kept.',
                )
          }}
        </p>
        <p class="font-medium text-ink-gray-9">{{ __('This cannot be undone.') }}</p>
        <TextInput
          v-model="typed"
          :placeholder="__('Type DELETE to confirm')"
          autocapitalize="characters"
          autocomplete="off"
          autofocus
        />
      </div>
      <template #actions>
        <div class="flex justify-end gap-2">
          <Button @click="confirm = null">{{ __('Cancel') }}</Button>
          <Button
            variant="solid"
            theme="red"
            :disabled="typed.trim().toUpperCase() !== 'DELETE'"
            @click="run"
          >
            {{ confirm === 'account' ? __('Delete account') : __('Delete photos') }}
          </Button>
        </div>
      </template>
    </Dialog>
  </SettingsBody>
</template>

<script setup lang="ts">
import { onBeforeUnmount, ref, watch } from 'vue'
import { useRouter } from 'vue-router'
import { Button, Dialog, SettingsBody, SettingsHeader, SettingsRow, TextInput, toast } from 'frappe-ui'

import { subscribe } from '../../realtime'
import {
  accountDeletionStatus,
  deleteAccount,
  deleteLibrary,
  getStorage,
  storageText,
} from '../../resources/account'
import { errorText } from '../../resources/drive'
import { exportLibrary } from '../../resources/export'
import { settings } from '../../data/dialogs'
import { startExport } from '../../data/imports'
import { enrolled } from '../../vault/session'

const confirm = ref<'library' | 'account' | null>(null)
const typed = ref('')
const deletingLibrary = ref(false)
const pending = ref<string | null | undefined>(undefined)

const storage = ref('')
const largest = ref(false)
const plain = ref(false)
const router = useRouter()
function openLargest() {
  settings.open = false
  router.push({ name: 'photos-large-files' })
}

accountDeletionStatus()
  .then((status) => (pending.value = status ?? null))
  .catch(() => (pending.value = null))
getStorage()
  .then((usage) => {
    storage.value = storageText(usage)
    plain.value = usage.photos + usage.videos > 0
    largest.value = Boolean(usage.largest && usage.used)
  })
  .catch(() => {})
watch(confirm, () => (typed.value = ''))

const onDeleted = ({ failed = 0 }: { failed?: number } = {}) => {
  deletingLibrary.value = false
  if (failed) return toast.warning(__('{0} items could not be deleted. Try again.', [failed]))
  toast.success(__('Your unencrypted photos were deleted. Encrypted photos were kept.'))
  window.location.reload()
}
onBeforeUnmount(subscribe('photos_library_deleted', onDeleted))

async function run() {
  const kind = confirm.value
  confirm.value = null
  try {
    if (kind === 'library') {
      deletingLibrary.value = true
      await deleteLibrary()
      toast.success(__('Deleting your unencrypted photos. This can take a few minutes.'))
    } else {
      await deleteAccount()
      pending.value = 'Pending Verification'
      toast.success(__('Deletion requested'))
    }
  } catch (error) {
    deletingLibrary.value = false
    toast.error(errorText(error))
  }
}
</script>
