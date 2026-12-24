import { onBeforeUnmount, ref } from 'vue'

import { readString, writeString } from '@/utils/localStorage'

const KEY = 'photos-backup-on'

export function useBackupOn() {
  const backingUp = ref(Boolean(readString(KEY, '')))
  const set = (on: boolean) => {
    backingUp.value = on
    writeString(KEY, on ? '1' : '')
  }
  let stop: (() => void) | null = null
  if (import.meta.env.VITE_NATIVE)
    import('../native/backup').then(async ({ photosBackup }) => {
      const { plugin } = await photosBackup()
      set(Boolean((await plugin.getStatus().catch(() => null))?.enabled))
      const handle = await plugin.addListener('status', (status) => set(status.enabled))
      stop = () => handle.remove()
    })
  onBeforeUnmount(() => stop?.())
  return backingUp
}
