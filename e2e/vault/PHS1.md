# PHS1 media format

Web, Android and iOS clients write the same encrypted container. The service stores opaque bytes. Keep the clients' preview checks aligned with the [shared test cases](../../mobile/android/app/src/androidTest/resources/phs1-previews.json). Run them with `node --test e2e/vault/preview.test.mjs`, `bash e2e/vault/ios-confirm.sh` on macOS and Android's `BackupRecoveryTest`. Fixtures include JPEG marker bytes for validation only.

## Layout

The ID is lowercase hex HMAC-SHA256 with the account master key over the UTF-8 string `PHS1:dedup:<digest>`. The digest is the lowercase hex SHA-256 of the original bytes. Upload as `<id>.penc`. Generate a new 32-byte file key for every encryption attempt. Use libsodium XChaCha20-Poly1305-IETF for each key and preview packet with a fresh random 24-byte nonce followed by ciphertext and a 16-byte tag.

The file starts with ASCII `PHS1` and an unsigned big-endian 32-bit length for the following preview block. The block is at most 524288 bytes and contains the 64 ASCII ID bytes, wrapped key packet, then preview packet. The original stream follows immediately.

| Packet | Key | Plaintext | Additional authenticated data (UTF-8) |
| --- | --- | --- | --- |
| Wrapped key | Master | 32 file key bytes | `PHS1:key:<id>` |
| Preview | File | UTF-8 JSON | `PHS1:preview:<id>` |

Encrypt the original with libsodium secretstream XChaCha20-Poly1305 under the file key. Store its 24-byte header, then 4194304-byte plaintext chunks with 17 bytes of overhead each and no additional data. Only the last chunk may be shorter. Require MESSAGE for every nonfinal chunk and FINAL for the last chunk, including an exact multiple of the chunk size. Reject empty files, truncation and trailing data.

Duplicate verification requires the expected ID and size, authenticated preview, all chunks, exact EOF and a recomputed matching ID. A denied read leaves the item pending.

## Preview fields

- `name` is a nonempty string without NUL, slash or backslash.
- `mime` is a lowercase type supported by [the web reader](../../frontend/src/vault/crypto.ts). Update the Swift and Java sets together with that list.
- `size` in bytes, `width` and `height` in pixels are positive integers. `date` is an integer number of milliseconds since the Unix epoch. Integer magnitudes cannot exceed 9007199254740991.
- `duration` is a finite number in seconds, zero for stills and positive for video.
- `thumb` is canonical standard base64 of a JPEG, starting with `/9j/` and ending in decoded bytes FF D9. The preview length limit applies to the whole block.

## Account recovery

The v3 JSON envelope stores a random 16-byte salt and two independent 72-byte packets wrapping the same random 32-byte master key, all standard padded base64. For `pass`, derive a 32-byte key with libsodium Argon2id13 from the NFC-normalized UTF-8 passphrase and salt, using two operations and 64 MiB. For `recovery`, use the random 32-byte recovery code directly, displayed as unpadded URL-safe base64. Authenticate the respective packets with `PHS1:pass` and `PHS1:recovery`. For new recovery-only accounts the displayed code also serves as the passphrase, so both v3 unlock paths work with the same secret. Only the envelope goes to the server.
