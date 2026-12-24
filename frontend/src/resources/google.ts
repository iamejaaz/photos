import { call } from 'frappe-ui'

const GOOGLE = 'photos.api.google'
export interface GoogleStatus {
  connected: boolean
  account?: string | null
  available: boolean
  can_set_up: boolean
}
export const googleStatus = () => call(`${GOOGLE}.status`) as Promise<GoogleStatus>
export const connectGoogle = (native = false) => call(`${GOOGLE}.connect`, { native }) as Promise<string>
export const finishGoogle = (nonce: string, handoff: string) =>
  call(`${GOOGLE}.finish_connect`, { nonce, handoff }) as Promise<string>
export const disconnectGoogle = () => call(`${GOOGLE}.disconnect`)
export const startGooglePicking = () =>
  call(`${GOOGLE}.start_picking`) as Promise<{ id: string; url: string; poll_seconds: number }>
export const googlePickingDone = (sessionId: string) =>
  call(`${GOOGLE}.picking_done`, { session_id: sessionId }) as Promise<boolean>
export const importGooglePicked = (sessionId: string) =>
  call(`${GOOGLE}.import_picked`, { session_id: sessionId })
