const table = Uint32Array.from({ length: 256 }, (_, n) => {
  let c = n
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
  return c >>> 0
})

async function crc32(blob: Blob) {
  let crc = 0xffffffff
  const reader = blob.stream().getReader()
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    for (let i = 0; i < value.length; i++) crc = table[(crc ^ value[i]) & 0xff] ^ (crc >>> 8)
  }
  return (crc ^ 0xffffffff) >>> 0
}

function unique(name: string, used: Set<string>, clip?: Blob) {
  const dot = name.lastIndexOf('.')
  const [stem, ext] = dot > 0 ? [name.slice(0, dot), name.slice(dot)] : [name, '']
  const names = (base: string) =>
    clip ? [base + ext, base + (clip.type === 'video/quicktime' ? '.mov' : '.mp4')] : [base + ext]
  let next = names(stem)
  for (let n = 2; next.some((entry) => used.has(entry.toLowerCase())); n++) next = names(`${stem} (${n})`)
  next.forEach((entry) => used.add(entry.toLowerCase()))
  return next
}

function stamp(value: Date) {
  const at = new Date(Math.min(Math.max(+value, +new Date(1980, 0)), +new Date(2107, 11, 31, 23, 59, 58)))
  return {
    time: (at.getHours() << 11) | (at.getMinutes() << 5) | (at.getSeconds() >> 1),
    date: ((at.getFullYear() - 1980) << 9) | ((at.getMonth() + 1) << 5) | at.getDate(),
  }
}

export const ZIP_LIMIT = 3.5 * 1024 ** 3

export type ZipFile = { name: string; blob: Blob; date: Date; clip?: Blob }

export async function zipFiles(files: ZipFile[]) {
  const utf8 = new TextEncoder()
  const used = new Set<string>()
  const parts: BlobPart[] = []
  const central: Uint8Array[] = []
  const entries = files.flatMap(({ name, blob, date, clip }) => {
    const [still, motion] = unique(name.replace(/[\\/]/g, '_'), used, clip)
    return clip ? [{ name: still, blob, date }, { name: motion, blob: clip, date }] : [{ name: still, blob, date }]
  })
  let offset = 0
  for (const file of entries) {
    const name = utf8.encode(file.name)
    const { time, date } = stamp(file.date)
    const crc = await crc32(file.blob)
    const size = file.blob.size
    const local = new DataView(new ArrayBuffer(30))
    local.setUint32(0, 0x04034b50, true)
    local.setUint16(4, 20, true)
    local.setUint16(6, 0x0800, true)
    local.setUint16(10, time, true)
    local.setUint16(12, date, true)
    local.setUint32(14, crc, true)
    local.setUint32(18, size, true)
    local.setUint32(22, size, true)
    local.setUint16(26, name.length, true)
    parts.push(local.buffer, name, file.blob)
    const entry = new DataView(new ArrayBuffer(46))
    entry.setUint32(0, 0x02014b50, true)
    entry.setUint16(4, 20, true)
    entry.setUint16(6, 20, true)
    entry.setUint16(8, 0x0800, true)
    entry.setUint16(12, time, true)
    entry.setUint16(14, date, true)
    entry.setUint32(16, crc, true)
    entry.setUint32(20, size, true)
    entry.setUint32(24, size, true)
    entry.setUint16(28, name.length, true)
    entry.setUint32(42, offset, true)
    central.push(new Uint8Array(entry.buffer), name)
    offset += 30 + name.length + size
  }
  const directory = central.reduce((total, part) => total + part.length, 0)
  const end = new DataView(new ArrayBuffer(22))
  end.setUint32(0, 0x06054b50, true)
  end.setUint16(8, entries.length, true)
  end.setUint16(10, entries.length, true)
  end.setUint32(12, directory, true)
  end.setUint32(16, offset, true)
  return new Blob([...parts, ...central, end.buffer], { type: 'application/zip' })
}
