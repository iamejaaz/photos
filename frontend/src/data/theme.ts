import { type Component, computed } from 'vue'
import LucideCheck from '~icons/lucide/check'
import LucideMonitor from '~icons/lucide/monitor'
import LucideMoon from '~icons/lucide/moon'
import LucideSun from '~icons/lucide/sun'

import { switchTheme, themeMode } from '@/utils/setupTheme'

const themes = (): [string, string, Component][] => [
  ['Light', __('Light'), LucideSun],
  ['Dark', __('Dark'), LucideMoon],
  ['Automatic', __('Automatic'), LucideMonitor],
]
const chosen = (value: string) => themeMode.value === value.toLowerCase()

export const themeOptions = computed(() =>
  themes().map(([value, label, icon]) => ({
    label,
    icon: chosen(value) ? LucideCheck : icon,
    onClick: () => switchTheme(value),
  })),
)
export const themeLabel = computed(() => themes().find(([value]) => chosen(value))?.[1] ?? '')
