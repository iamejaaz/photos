import sodium from 'libsodium-wrappers-sumo'

export async function derive(password: string, salt: Uint8Array) {
  await sodium.ready
  return sodium.crypto_pwhash(
    32, password.normalize('NFC'), salt, 2, 64 * 1024 * 1024, sodium.crypto_pwhash_ALG_ARGON2ID13
  )
}

if (typeof self !== 'undefined' && typeof document === 'undefined') {
  self.onmessage = async ({ data }) => {
    try {
      const key = await derive(data.password, data.salt)
      self.postMessage(key, { transfer: [key.buffer] })
    } catch {
      self.postMessage(null)
    }
  }
}
