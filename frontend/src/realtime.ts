import { subscribe as subscribeWeb } from '@/platform/realtime'

import { getSocket } from './native/socket'

export function subscribe<T>(event: string, handler: (payload: T) => void): () => void {
  if (!import.meta.env.VITE_NATIVE) return subscribeWeb(event, handler)
  const socket = getSocket()
  const listener = (payload: unknown) => handler(payload as T)
  socket?.on(event, listener)
  return () => socket?.off(event, listener)
}
