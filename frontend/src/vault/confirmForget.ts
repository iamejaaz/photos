import { dialog } from 'frappe-ui'

export const confirmForget = (message: string, signOut: boolean) =>
  new Promise<boolean>((resolve) =>
    dialog.confirm({
      title: signOut ? __('Sign out?') : __('Lock photos on this device?'),
      message,
      icon: signOut ? 'lucide-log-out' : 'lucide-lock',
      theme: signOut ? 'red' : undefined,
      size: 'sm',
      confirmLabel: signOut ? __('Sign out') : __('Lock'),
      cancelLabel: __('Cancel'),
      onConfirm: () => resolve(true),
      onCancel: () => resolve(false),
    }),
  )
