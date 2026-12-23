import { copyName, type VaultKey } from './crypto'
import { privateCall } from './transport'

export async function retireCopies(key: VaultKey) {
  for (;;) {
    const rows = await privateCall<{ name: string; checksum: string }[]>('photos.api.legacy.copies')
    const copies: Record<string, string> = {}
    for (const row of rows) copies[row.name] = await copyName(key, row.checksum)
    if (!rows.length || !(await privateCall<number>('photos.api.legacy.retire', { copies }))) return
  }
}
