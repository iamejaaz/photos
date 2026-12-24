<template>
  <Dialog v-if="request" :open="true" :title="__('Allow this device?')" icon="lucide-smartphone" size="sm" @update:open="(value) => !value && answer(false)">
    <div class="flex flex-col gap-3">
      <p class="text-base text-ink-gray-6">
        {{ __('{0} wants to open your photos. Allow it only if that device shows this number.', [request.name]) }}
      </p>
      <p class="approve-number py-2 text-center text-6xl font-semibold tabular-nums text-ink-gray-9">{{ request.number }}</p>
      <p v-if="request.old" class="text-base text-ink-gray-6">
        {{ __('If {0} shows a shorter number, update Photos there and ask again.', [request.name]) }}
      </p>
      <Button variant="solid" size="md" :loading="busy" @click="answer(true)">{{ __('Allow') }}</Button>
      <Button size="md" :disabled="busy" @click="answer(false)">{{ __('Deny') }}</Button>
    </div>
  </Dialog>
</template>

<script setup lang="ts">
import { onBeforeUnmount, ref, shallowRef } from 'vue'
import { Button, Dialog, toast } from 'frappe-ui'
import { getSessionUser } from '@/boot/session'
import { siteOrigin } from '../native/site'
import { activeEnvelope, currentKey } from './session'
import { trustScope } from './trust'
import { watchApprovals, type Request } from './approval'

const user = getSessionUser()
const request = shallowRef<Request | null>(null)
const busy = ref(false)

async function answer(allow: boolean) {
  const current = request.value
  if (!current || busy.value) return
  busy.value = true
  try {
    await current.answer(allow)
    if (allow) toast.success(__('{0} can now open your photos.', [current.name]))
  } catch (error) {
    toast.error(
      (error as Error).message === 'over'
        ? __('That request is over. Ask again from the other device.')
        : __('Could not answer the request. Try again.'),
    )
  } finally {
    busy.value = false
  }
}

onBeforeUnmount(
  watchApprovals(user, () => trustScope(siteOrigin(), user, activeEnvelope()), currentKey, (next) => (request.value = next)),
)
</script>
