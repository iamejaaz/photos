<template>
  <Dialog
    v-model:open="sharePhotos.open"
    :title="count === 1 ? (sharePhotos.video ? __('Share video') : __('Share photo')) : __('Share {0} items', [count])"
    size="sm"
  >
    <div class="flex flex-col gap-3">
      <template v-if="link">
        <ShareLink v-model:copied="copied" :link="link" />
        <div class="text-sm text-ink-gray-5">
          {{ __('You can find or stop this link under Sharing.') }}
        </div>
      </template>
      <template v-else>
        <div class="text-base text-ink-gray-6">
          {{
            count > 1
              ? __('Anyone with the link can see these photos.')
              : sharePhotos.video
                ? __('Anyone with the link can see this video.')
                : __('Anyone with the link can see this photo.')
          }}
        </div>
        <Button variant="solid" class="w-full" :loading="creating" @click="createLink">
          <template #prefix><LucideLink class="size-4" /></template>
          {{ __('Create link') }}
        </Button>
        <Button v-if="canSendFiles" class="w-full" :loading="sending" @click="sendToApps">
          <template #prefix><LucideSend class="size-4" /></template>
          {{ __('Send to apps') }}
        </Button>
      </template>
    </div>
  </Dialog>
</template>

<script setup lang="ts">
import { errorText } from '../resources/drive'
import { computed, ref, watch } from 'vue'
import { Button, Dialog, toast } from 'frappe-ui'
import LucideLink from '~icons/lucide/link'
import LucideSend from '~icons/lucide/send'

import { unlocked } from '../vault/session'
import { originalFile, stageOriginal } from '../vault/media'
import type { Photo } from '../resources/photos'
import { shareUrl, createShareLink } from '../resources/albums'
import { downloadUrl } from '../resources/media'
import { activeFeed } from '../data/feed'
import { clearSelection } from '../data/selection'
import { sharePhotos } from '../data/dialogs'
import ShareLink from './ShareLink.vue'

const MAX_SEND = 20
const count = computed(() => sharePhotos.files.length)
const link = ref('')
const copied = ref(false)
const creating = ref(false)
const sending = ref(false)
const canSendFiles =
  Boolean(import.meta.env.VITE_NATIVE) ||
  (typeof navigator.canShare === 'function' &&
    navigator.canShare({ files: [new File([], 'a.jpg', { type: 'image/jpeg' })] }))

watch(unlocked, (ready) => {
  if (!ready && sharePhotos.encrypted) sharePhotos.open = false
}, { flush: 'sync' })

let generation = 0
let prepared: File[] | undefined
watch(
  () => sharePhotos.open,
  () => {
    generation++
    link.value = ''
    copied.value = false
    prepared = undefined
  },
)

async function createLink() {
  const current = generation
  const encrypted = sharePhotos.encrypted
  creating.value = true
  try {
    const album = await createShareLink(sharePhotos.files, encrypted)
    const url = await shareUrl(album, encrypted)
    if (generation !== current || !sharePhotos.open || (encrypted && !unlocked.value)) return
    link.value = url
    clearSelection()
    await navigator.clipboard
      .writeText(link.value)
      .then(() => (copied.value = true))
      .catch(() => {})
  } catch (error) {
    toast.error(errorText(error) || __('Could not create the link'))
    if ((error as { exc_type?: string }).exc_type === 'PermissionError') sharePhotos.open = false
  } finally {
    creating.value = false
  }
}

const rowOf = (name: string) => activeFeed.value?.feed.rows.find((row) => row.name === name)

async function openOriginal(name: string) {
  const { name: title, blob } = await originalFile(rowOf(name) ?? ({ name } as Photo))
  return new File([blob], title, { type: blob.type })
}

async function sendToApps() {
  let progress: ReturnType<typeof toast.loading> | undefined
  if (count.value > MAX_SEND) {
    toast.warning(__('Pick up to {0} items to send', [MAX_SEND]))
    return
  }
  sending.value = true
  try {
    if (import.meta.env.VITE_NATIVE) {
      const { shareFiles } = await import('../native/save')
      await shareFiles(
        sharePhotos.files.map((name) => ({
          url: downloadUrl(name),
          name: rowOf(name)?.file_name ?? name,
          open: rowOf(name)?.encrypted ?? sharePhotos.encrypted ? (slot: number) => stageOriginal(rowOf(name) ?? ({ name } as Photo), slot) : undefined,
        })),
      )
      sharePhotos.open = false
      clearSelection()
      return
    }
    const total = sharePhotos.files.length
    let ready = 0
    const preparing = (done: number) =>
      total > 1 ? __('Preparing {0} of {1} to share', [Math.min(done + 1, total), total]) : __('Preparing to share')
    progress = toast.loading(preparing(0), { duration: Infinity })
    const files = (prepared ??= await Promise.all(
      sharePhotos.files.map(async (name) => {
        if (rowOf(name)?.encrypted ?? sharePhotos.encrypted) {
          const file = await openOriginal(name)
          toast.loading(preparing(++ready), { id: progress, duration: Infinity })
          return file
        }
        const response = await fetch(downloadUrl(name))
        const blob = await response.blob()
        const fileName = /filename\*?=(?:UTF-8'')?"?([^";]+)/.exec(
          response.headers.get('Content-Disposition') || '',
        )
        ready++
        toast.loading(preparing(ready), { id: progress, duration: Infinity })
        return new File([blob], decodeURIComponent(fileName?.[1] || name), { type: blob.type })
      }),
    ))
    toast.dismiss(progress)
    await navigator.share({ files })
    sharePhotos.open = false
    clearSelection()
  } catch (error) {
    const { name } = error as Error
    if (name === 'NotAllowedError') toast.info(__('Ready. Tap Send to apps again.'))
    else if (name !== 'AbortError') toast.error(__('Could not send these photos'))
  } finally {
    if (progress !== undefined) toast.dismiss(progress)
    sending.value = false
  }
}
</script>
