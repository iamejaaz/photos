<template>
  <Dialog
    v-model:open="open"
    :title="library ? __('Share your library') : __('Share {0}', [album.title])"
    size="lg"
  >
    <div class="flex flex-col gap-4">
      <div v-if="library" class="text-base text-ink-gray-6">
        {{
          enrolled
            ? __('People you add see only photos that are not encrypted. To show encrypted photos, share an album.')
            : __('People you add see every photo in your library, now and later.')
        }}
      </div>
      <div class="flex flex-col gap-2 sm:flex-row sm:items-center">
        <Combobox
          v-model:query="query"
          :model-value="null"
          class="min-w-0 flex-1"
          :options="options"
          :loading="searching && !found.length"
          :filterable="false"
          :placeholder="__('Add people by name or email')"
          :empty-text="emptyText"
          :aria-label="__('Add people by name or email')"
        >
          <template #item-person="{ item }">
            <div class="flex min-w-0 items-center gap-2.5">
              <Avatar v-if="item.kind === 'user'" size="lg" :image="item.image ?? undefined" :label="item.label" />
              <span
                v-else
                class="flex size-7 shrink-0 items-center justify-center rounded-full bg-surface-gray-2 text-ink-gray-6"
              >
                <LucideUsers class="size-4" />
              </span>
              <span class="min-w-0">
                <span class="block truncate text-ink-gray-8">{{ item.label }}</span>
                <span class="block truncate text-p-sm text-ink-gray-5">{{ item.description }}</span>
              </span>
            </div>
          </template>
          <template #item-link="{ item }">
            <div class="flex min-w-0 items-center gap-2.5">
              <span
                class="flex size-7 shrink-0 items-center justify-center rounded-full bg-surface-gray-2 text-ink-gray-6"
              >
                <LucideGlobe class="size-4" />
              </span>
              <span class="min-w-0">
                <span class="block truncate text-ink-gray-8">{{ item.label }}</span>
                <span class="block text-p-sm text-ink-gray-5">{{ item.description }}</span>
              </span>
            </div>
          </template>
        </Combobox>
        <Select
          v-if="roles.length > 1"
          v-model="newRole"
          class="shrink-0 sm:w-40"
          :options="roles"
          :aria-label="__('What they can do')"
        />
      </div>

      <div v-if="!list" class="flex justify-center py-6"><LoadingIndicator class="size-5" /></div>
      <ul v-else class="flex flex-col divide-y divide-outline-gray-1">
        <li v-if="list.owner" class="flex items-center gap-3 py-2">
          <Avatar size="xl" :image="list.owner.user_image ?? undefined" :label="list.owner.full_name" />
          <div class="min-w-0 flex-1">
            <div class="truncate text-base font-medium text-ink-gray-8">{{ list.owner.full_name }}</div>
            <div class="truncate text-sm text-ink-gray-5">{{ list.owner.id }}</div>
          </div>
          <span class="px-2 text-base text-ink-gray-6">{{ __('Owner') }}</span>
        </li>
        <li v-for="person in people" :key="person.principal" class="flex flex-wrap items-center gap-x-3 gap-y-1 py-2">
          <Avatar v-if="person.user" size="xl" :image="person.image" :label="person.name" />
          <span
            v-else
            class="flex size-8 shrink-0 items-center justify-center rounded-full bg-surface-gray-2 text-ink-gray-6"
          >
            <LucideUsers class="size-4" />
          </span>
          <div class="min-w-0 flex-1">
            <div class="truncate text-base font-medium text-ink-gray-8">{{ person.name }}</div>
            <div class="truncate text-sm text-ink-gray-5">{{ person.user ? person.principal : __('Group') }}</div>
          </div>
          <Select
            class="order-last w-full sm:order-none sm:w-40 sm:shrink-0"
            :model-value="person.role"
            :options="rolesFor(person.role)"
            :disabled="busy === person.principal"
            :aria-label="__('What {0} can do', [person.name])"
            @update:model-value="(role: number) => setRole(person.principal, role)"
          />
          <Button
            variant="ghost"
            :aria-label="__('Remove access for {0}', [person.name])"
            :tooltip="__('Remove access')"
            :disabled="Boolean(busy)"
            :loading="busy === person.principal"
            @click="album.encrypted && role(PUBLIC) ? (removing = person) : remove(person.principal)"
          >
            <template #icon><LucideX class="size-4" /></template>
          </Button>
        </li>
        <li v-for="person in waiting" :key="'w' + person.principal" class="flex items-center gap-3 py-2">
          <Avatar size="xl" :image="person.image ?? undefined" :label="person.name" />
          <div class="min-w-0 flex-1">
            <div class="truncate text-base font-medium text-ink-gray-8">{{ person.name }}</div>
            <div class="text-sm text-ink-gray-5">{{ person.ready ? __('Has set up Photos') : __('Gets the album once they set up Photos') }}</div>
          </div>
          <Button v-if="person.ready" :disabled="Boolean(busy)" :loading="busy === person.principal" @click="shareWaiting(person)">
            {{ __('Share now') }}
          </Button>
          <Button
            variant="ghost"
            :aria-label="__('Cancel sharing with {0}', [person.name])"
            :tooltip="__('Cancel')"
            :disabled="Boolean(busy)"
            @click="cancelWaiting(person.principal)"
          >
            <template #icon><LucideX class="size-4" /></template>
          </Button>
        </li>
        <li v-if="!library && !album.encrypted" class="flex items-center gap-3 py-2">
          <span class="flex size-8 shrink-0 items-center justify-center rounded-full bg-surface-gray-2 text-ink-gray-6">
            <LucideBuilding2 class="size-4" />
          </span>
          <div class="min-w-0 flex-1">
            <div class="text-base font-medium text-ink-gray-8">{{ __('Everyone on this site') }}</div>
            <div class="text-sm text-ink-gray-5">{{ __('Anyone with an account here can see this album.') }}</div>
          </div>
          <Switch
            :model-value="Boolean(role(GENERAL))"
            :disabled="busy === GENERAL"
            :aria-label="__('Everyone on this site')"
            @update:model-value="(on: boolean) => setGeneral(GENERAL, on)"
          />
        </li>
        <li v-if="!library" class="flex flex-col gap-3 py-2">
          <div class="flex items-center gap-3">
            <span class="flex size-8 shrink-0 items-center justify-center rounded-full bg-surface-gray-2 text-ink-gray-6">
              <LucideGlobe class="size-4" />
            </span>
            <div class="min-w-0 flex-1">
              <div class="text-base font-medium text-ink-gray-8">{{ __('Anyone with the link') }}</div>
              <div class="text-sm text-ink-gray-5">{{ __('They can see this album without signing in.') }}</div>
            </div>
            <Switch
              :model-value="Boolean(role(PUBLIC))"
              :disabled="Boolean(busy)"
              :aria-label="__('Anyone with the link')"
              @update:model-value="(on: boolean) => setGeneral(PUBLIC, on)"
            />
          </div>
          <template v-if="role(PUBLIC)">
            <ShareLink v-if="url" :link="url" />
            <AlbumLinkSettings v-if="album.access?.owner" :album="album.name" :encrypted="!!album.encrypted" />
          </template>
        </li>
      </ul>
    </div>
  </Dialog>
  <Dialog
    :open="Boolean(removing)"
    :title="__('Remove {0}?', [removing?.name])"
    theme="red"
    size="sm"
    :actions="[
      { label: __('Cancel'), onClick: () => (removing = null) },
      { label: __('Remove'), variant: 'solid', theme: 'red', onClick: confirmRemove },
    ]"
    @update:open="(value) => !value && (removing = null)"
  >
    <div class="text-base text-ink-gray-6">
      {{ __('The current public link will stop working. You get a new link to send again.') }}
    </div>
  </Dialog>
</template>

<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { useDebounceFn } from '@vueuse/core'
import { Avatar, Button, Combobox, Dialog, LoadingIndicator, Select, Switch, toast } from 'frappe-ui'
import LucideBuilding2 from '~icons/lucide/building-2'
import LucideGlobe from '~icons/lucide/globe'
import LucideUsers from '~icons/lucide/users'
import LucideX from '~icons/lucide/x'

import { api, client } from '@/api'
import { GENERAL, PUBLIC, type GrantList, groupName, groupPrincipal, nodeGrants } from '@/apps/drive/client/grants'
import { DRIVE_ROLES } from '@/apps/drive/client/types'
import { albumInvites, cancelInvite, shareAlbumKey, revokeAlbumKey, type Invite } from '../vault/albums'
import { type Album, shareUrl } from '../resources/albums'
import { enrolled, unlocked } from '../vault/session'
import { errorText } from '../resources/drive'
import { finishInvites, loadAlbums } from '../data/albums'
import AlbumLinkSettings from './AlbumLinkSettings.vue'
import ShareLink from './ShareLink.vue'

const props = defineProps<{ album: Pick<Album, 'node' | 'name' | 'title' | 'access' | 'allow_plaintext_upload' | 'encrypted'>; library?: boolean }>()
const open = defineModel<boolean>({ default: false })
const emit = defineEmits<{ changed: [] }>()

const ROLES = [
  { value: DRIVE_ROLES.read, label: __('Can view'), description: __('See and download the photos') },
  { value: DRIVE_ROLES.upload, label: __('Can add photos'), description: __('Also add their own photos') },
  {
    value: DRIVE_ROLES.edit,
    label: __('Can edit'),
    description: __('Also remove photos and rename the album'),
  },
]
const MANAGE = { value: DRIVE_ROLES.manage, label: __('Can manage'), description: __('Also share the album') }
const roles = computed(() => {
  if (props.library) return ROLES.slice(0, 1)
  if (props.album.encrypted) return ROLES.slice(0, 2)
  if (enrolled.value !== false || props.album.allow_plaintext_upload === false)
    return ROLES.filter((entry) => entry.value !== DRIVE_ROLES.upload)
  return ROLES
})
const rolesFor = (role: number) => [...new Set([...roles.value, ...[...ROLES, MANAGE].filter((each) => each.value === role)])]
const shown = (role: number) =>
  [DRIVE_ROLES.manage, DRIVE_ROLES.edit, DRIVE_ROLES.upload].find((step) => role >= step) ?? DRIVE_ROLES.read

const grants = computed(() => nodeGrants(String(props.album.node)))
const list = ref<GrantList | null>(null)
const busy = ref('')
const changed = ref(false)
const newRole = ref<number>(DRIVE_ROLES.read)

const role = (principal: string) =>
  list.value?.grants.find((grant) => grant.principal === principal && grant.role > 0)?.role ?? 0
const people = computed(() =>
  (list.value?.grants ?? [])
    .filter(
      (grant) => grant.role > 0 && !grant.principal.startsWith('$LINK') && ![GENERAL, PUBLIC].includes(grant.principal),
    )
    .filter((grant) => grant.principal !== list.value?.owner?.id)
    .map((grant) => {
      const user = !grant.principal.startsWith('$')
      return {
        principal: grant.principal,
        user,
        name: user ? grant.person?.full_name || grant.principal : groupName(grant.principal),
        image: grant.person?.user_image ?? undefined,
        role: shown(grant.role),
      }
    }),
)

const waiting = ref<Invite[]>([])
async function cancelWaiting(principal: string) {
  try {
    await cancelInvite(props.album.name, principal)
    waiting.value = waiting.value.filter((row) => row.principal !== principal)
  } catch (error) {
    toast.error(errorText(error) || __('Could not save. Try again.'))
  }
}
const shareWaiting = (person: Invite) =>
  write(person.principal, () => grants.value.put(person.principal, { role: person.role, notify: true }), false, person.role)
const url = ref('')
let generation = 0
async function load() {
  const current = ++generation
  url.value = ''
  try {
    if (props.album.encrypted && props.album.access?.owner) await finishInvites()
    const [listResult, invited] = await Promise.all([
      grants.value.list(),
      props.album.encrypted && props.album.access?.owner ? albumInvites(props.album.name).catch(() => []) : [],
    ])
    if (!open.value || current !== generation) return
    list.value = listResult
    waiting.value = invited
    if (role(PUBLIC) && !props.library) {
      const link = await shareUrl(props.album.name, Boolean(props.album.encrypted))
      if (open.value && current === generation) url.value = link
    }
  } catch (error) {
    if (current !== generation) return
    toast.error(errorText(error) || __('Could not load who has access. Try again.'))
    open.value = false
  }
}

watch(unlocked, (ready) => {
  if (!ready && props.album.encrypted) open.value = false
}, { flush: 'sync' })

watch(open, (value) => {
  generation++
  url.value = ''
  if (value) {
    list.value = null
    changed.value = false
    query.value = ''
    load()
  } else if (changed.value) {
    emit('changed')
    loadAlbums().catch(() => {})
  }
})

async function write(principal: string, run: () => Promise<unknown>, removing = false, waitRole?: number) {
  if (busy.value) return
  const current = generation
  busy.value = principal
  url.value = ''
  try {
    if (props.album.encrypted) {
      if (removing) {
        await revokeAlbumKey(props.album.name, principal)
        if (principal !== PUBLIC && role(PUBLIC))
          toast.info(__('The previous link has stopped working. Share the new link with anyone who needs it.'))
      } else {
        const state = role(principal) ? 'shared' : await shareAlbumKey(props.album.name, principal, waitRole)
        if (state !== 'waiting' && !principal.startsWith('$')) await run()
      }
    } else await run()
    changed.value = true
  } catch (error) {
    toast.error(errorText(error) || __('Could not save. Try again.'))
  }
  if (open.value && current === generation) await load()
  else if (changed.value) {
    emit('changed')
    loadAlbums().catch(() => {})
  }
  busy.value = ''
}

const setRole = (principal: string, next: number) => write(principal, () => grants.value.put(principal, { role: next }))
const remove = (principal: string) => write(principal, () => grants.value.remove(principal), true)
const removing = ref<{ principal: string; name: string } | null>(null)
function confirmRemove() {
  const person = removing.value
  removing.value = null
  if (person) remove(person.principal)
}
const setGeneral = (principal: string, on: boolean) =>
  write(
    principal,
    () => on ? grants.value.put(principal, { role: DRIVE_ROLES.read }) : grants.value.remove(principal),
    !on,
  )

type Person = Awaited<ReturnType<typeof searchPeople>>[number]
const searchPeople = async (text: string) =>
  (await client.query(api.suite.people.list, text ? { q: text } : {})).rows
const query = ref('')
const found = ref<Person[]>([])
const searching = ref(false)
const searched = ref('')
let request = 0

async function search(text: string) {
  const id = ++request
  searching.value = true
  try {
    const rows = await searchPeople(text)
    if (id === request && query.value.trim().length >= MIN_QUERY) {
      found.value = rows
      searched.value = text
    }
  } catch {
    if (id === request) found.value = []
  } finally {
    if (id === request) searching.value = false
  }
}
const searchLater = useDebounceFn(search, 250)
const MIN_QUERY = 2
watch(
  () => query.value.trim(),
  (text) => {
    if (!open.value) return
    if (text.length >= MIN_QUERY) return searchLater(text)
    request++
    found.value = []
    searching.value = false
  },
)
const EMAIL = /^[^@\s]+@[^@\s]+\.[^@\s]+$/
const noAccount = computed(() => {
  const text = query.value.trim()
  return EMAIL.test(text) && searched.value === text && !found.value.length ? text : ''
})
const emptyText = computed(() => {
  if (query.value.trim().length < MIN_QUERY) return __('Type a name or email to find people')
  if (noAccount.value)
    return __('{0} has no account here. They need to sign up before you can share with them.', [noAccount.value])
  return __('No one found')
})

const options = computed(() => {
  if (noAccount.value && !props.library)
    return [
      {
        type: 'custom' as const,
        key: 'link',
        slot: 'link',
        label: __('{0} has no account here', [noAccount.value]),
        description: role(PUBLIC)
          ? __('Copy the link below and send it to them.')
          : __('Turn on Anyone with the link and send them the link.'),
        onClick: shareByLink,
      },
    ]
  const taken = new Set([list.value?.owner?.id, ...people.value.map((person) => person.principal), ...waiting.value.map((person) => person.principal)])
  return found.value
    .filter((person) => !props.album.encrypted || person.kind === 'user')
    .map((person) => ({
      principal: person.kind === 'user' ? person.email : groupPrincipal(person.name),
      label: person.kind === 'user' ? person.full_name || person.email : person.name,
      kind: person.kind,
      image: person.kind === 'user' ? person.user_image : null,
      description:
        person.kind === 'user'
          ? person.email
          : person.member_count === 1
            ? __('1 member')
            : __('{0} members', [person.member_count]),
    }))
    .filter((person) => !taken.has(person.principal))
    .map((person) => ({
      ...person,
      type: 'custom' as const,
      key: person.principal,
      slot: 'person',
      onClick: () => add(person.principal, person.kind === 'user'),
    }))
})

async function shareByLink() {
  query.value = ''
  if (!role(PUBLIC)) await setGeneral(PUBLIC, true)
}

async function add(principal: string, user: boolean) {
  query.value = ''
  await write(principal, () =>
    grants.value.put(principal, user ? { role: newRole.value, notify: true } : { role: newRole.value }),
  false, user ? newRole.value : undefined)
}
</script>
