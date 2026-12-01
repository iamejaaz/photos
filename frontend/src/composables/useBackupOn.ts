import { onBeforeUnmount, ref } from 'vue'

export function useBackupOn() {
  const backingUp = ref(false)
  let stop: (() => void) | null = null
  if (import.meta.env.VITE_NATIVE)
    import('../native/backup').then(async ({ photosBackup }) => {
      const { plugin } = await photosBackup()
      backingUp.value = Boolean((await plugin.getStatus().catch(() => null))?.enabled)
      const handle = await plugin.addListener('status', (status) => (backingUp.value = status.enabled))
      stop = () => handle.remove()
    })
  onBeforeUnmount(() => stop?.())
  return backingUp
}
