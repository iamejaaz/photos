# PHE2 media format

Web, Android and iOS clients write the same encrypted container. The service stores opaque bytes. Keep the clients' preview checks aligned with the [shared test cases](../../mobile/android/app/src/androidTest/resources/phe2-previews.json). Run them with `node --test e2e/vault/preview.test.mjs`, `bash e2e/vault/ios-confirm.sh` on macOS and Android's `BackupRecoveryTest`. Fixtures include JPEG marker bytes for validation only.

## Layout

The ID is lowercase hex HMAC-SHA256 with the account master key over the UTF-8 string `PHE2:dedup:<digest>`. The digest is the lowercase hex SHA-256 of the original bytes. Upload as `<id>.penc`. Generate a new 32-byte file key for every encryption attempt. Use AES-256-GCM for each packet with a fresh random 12-byte nonce followed by ciphertext and a 16-byte tag.

The file starts with ASCII `PHE2` and an unsigned big-endian 32-bit length for the following preview block. The block is at most 524288 bytes and contains the 64 ASCII ID bytes, wrapped key packet, then preview packet. Original packets follow until EOF.

| Packet | Key | Plaintext | Additional authenticated data (UTF-8) |
| --- | --- | --- | --- |
| Wrapped key | Master | 32 file key bytes | `PHE2:key:<id>` |
| Preview | File | UTF-8 JSON | `PHE2:preview:<id>` |
| Original | File | 4194304 bytes except a possibly shorter final packet | `PHE2:chunk:<id>:<index>:<size>` |

Use unpadded decimal integers for the zero-based chunk index and original size in bytes. Duplicate verification requires the expected ID and size, authenticated preview, all chunks, exact EOF and a recomputed matching ID. A denied read leaves the item pending.

## Preview fields

- `name` is a nonempty string without NUL, slash or backslash.
- `mime` is a lowercase type supported by [the web reader](../../frontend/src/vault/crypto.ts). Update the Swift and Java sets together with that list.
- `size` in bytes, `width` and `height` in pixels are positive integers. `date` is an integer number of milliseconds since the Unix epoch. Integer magnitudes cannot exceed 9007199254740991.
- `duration` is a finite number in seconds, zero for stills and positive for video.
- `thumb` is canonical standard base64 of a JPEG, starting with `/9j/` and ending in decoded bytes FF D9. The preview length limit applies to the whole block.
