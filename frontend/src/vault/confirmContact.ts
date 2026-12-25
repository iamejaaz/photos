import { dialog, toast } from 'frappe-ui'
import { keyNumber } from './crypto'

export const linkChanged = () =>
  toast.info(__('The previous link has stopped working. Share the new link with anyone who needs it.'))

export async function confirmContact(user: string, key: string) {
  const number = await keyNumber(key)
  return new Promise<boolean>((resolve) =>
    dialog.confirm({
      title: __('The Photos key of {0} has changed', [user]),
      message: __('Their Photos key has changed. This happens when someone sets up Photos again. Ask them if they did before you continue. Their Settings, Security page should show the key number {0}.', [number]),
      icon: 'lucide-key-round',
      size: 'sm',
      confirmLabel: __('Continue'),
      cancelLabel: __('Cancel'),
      onConfirm: () => resolve(true),
      onCancel: () => resolve(false),
    }),
  )
}
