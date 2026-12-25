import { dialog, toast } from 'frappe-ui'

export const linkChanged = () =>
  toast.info(__('The previous link has stopped working. Share the new link with anyone who needs it.'))

export const confirmContact = (user: string) =>
  new Promise<boolean>((resolve) =>
    dialog.confirm({
      title: __('The Photos key of {0} has changed', [user]),
      message: __('Their Photos key has changed. This happens when someone sets up Photos again. Ask them if they did before you continue.'),
      icon: 'lucide-key-round',
      size: 'sm',
      confirmLabel: __('Continue'),
      cancelLabel: __('Cancel'),
      onConfirm: () => resolve(true),
      onCancel: () => resolve(false),
    }),
  )
