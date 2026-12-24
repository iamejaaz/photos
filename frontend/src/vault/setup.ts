import { createVault, recoveryCode } from './crypto'
import { remember, restore, trustScope, ownsDeviceKey } from './trust'
import { vaultCall, vaultStatus } from './session'

// Keep only the encrypted envelope in the checkpoint. If create commits but
// its reply is lost, the next status request finds the matching device key.
export async function enroll(site: string, user: string, current: () => boolean, password: string | undefined, passkey?: { wrap(key: Uint8Array): Promise<string> }) {
  const checkpoint = 'photos.pending:' + JSON.stringify([site, user])
  const run = async () => {
    const account = await vaultStatus()
    if (!current() || account.user !== user) throw new Error()
    if (account.envelope) return account
    let envelope = ownsDeviceKey(site) ? localStorage.getItem(checkpoint) : null
    if (!envelope) {
      // Never replace the last trusted key on a stale or missing server record.
      if (ownsDeviceKey(site)) throw new Error()
      const created = await createVault(password)
      try {
        envelope = created.envelope
        const scope = await trustScope(site, user, envelope)
        if (!current() || ownsDeviceKey(site)) throw new Error()
        localStorage.setItem(checkpoint, envelope)
        await remember(site, scope, created.key, current)
      } catch (e) {
        localStorage.removeItem(checkpoint)
        throw e
      } finally {
        created.key.fill(0)
      }
    }
    const scope = await trustScope(site, user, envelope)
    const local = await restore(site, scope)
    try {
      // Verify durable storage and the offline path before accepting uploads.
      await recoveryCode(local, envelope)
      if (!current()) throw new Error()
      const packet = await passkey?.wrap(local)
      if (!current()) throw new Error()
      await vaultCall('create', { user, envelope, password: Boolean(password), ...(packet && { passkey: packet }) })
      const confirmed = await vaultStatus()
      if (confirmed.user !== user || confirmed.envelope !== envelope) throw new Error()
      localStorage.removeItem(checkpoint)
      return confirmed
    } finally {
      local.fill(0)
    }
  }
  return navigator.locks ? navigator.locks.request('photos.enroll:' + site, run) : run()
}
