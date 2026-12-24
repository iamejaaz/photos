import { call } from 'frappe-ui'
import { formatBytes } from '../format'

const ACCOUNT = 'photos.api.account'

export const deleteLibrary = () => call(`${ACCOUNT}.delete_library`)
export const deleteAccount = () => call(`${ACCOUNT}.delete_account`)
export const accountDeletionStatus = () =>
  call(`${ACCOUNT}.account_deletion_status`) as Promise<'Pending Verification' | 'Pending Approval' | null>

export interface Storage {
  used: number
  quota: number
  photos: number
  videos: number
  largest?: boolean
}
export const getStorage = () => call(`${ACCOUNT}.storage`) as Promise<Storage>
export const spaceText = ({ used, quota }: Storage) =>
  quota ? __('{0} of {1} used', [formatBytes(used), formatBytes(quota)]) : __('{0} used', [formatBytes(used)])
export function storageText(usage: Storage) {
  const { photos, videos } = usage
  const space = spaceText(usage)
  const counts = [
    photos && (photos === 1 ? __('1 photo') : __('{0} photos', [photos])),
    videos && (videos === 1 ? __('1 video') : __('{0} videos', [videos])),
  ].filter(Boolean)
  if (counts.length === 2) return __('{0}, {1} and {2}', [space, ...counts])
  return counts.length ? __('{0}, {1}', [space, counts[0]]) : space
}
