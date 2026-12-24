import { dialog } from 'frappe-ui'

export const confirmContact = (user: string) =>
  new Promise<boolean>((resolve) =>
    dialog.confirm({
      title: __('Share with {0}?', [user]),
      message: __('Their Photos key has changed. This happens when someone sets up Photos again. Ask them if they did before you share.'),
      icon: 'lucide-key-round',
      size: 'sm',
      confirmLabel: __('Share'),
      cancelLabel: __('Cancel'),
      onConfirm: () => resolve(true),
      onCancel: () => resolve(false),
    }),
  )
