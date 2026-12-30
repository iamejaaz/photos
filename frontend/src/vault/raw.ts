const JPEG = [0xff, 0xd8, 0xff]

function measure(data: Uint8Array, start: number) {
  let at = start + 2, width = 0, height = 0
  while (at + 9 < data.length) {
    if (data[at] !== 0xff) return
    const mark = data[at + 1]
    if (mark === 0xff) {
      at++
      continue
    }
    const size = (data[at + 2] << 8) | data[at + 3]
    if (size < 2) return
    if (mark === 0xc0 || mark === 0xc1 || mark === 0xc2) {
      height = (data[at + 5] << 8) | data[at + 6]
      width = (data[at + 7] << 8) | data[at + 8]
    } else if (mark > 0xc2 && mark < 0xd0 && mark !== 0xc4 && mark !== 0xc8 && mark !== 0xcc) return
    at += 2 + size
    if (mark !== 0xda) continue
    if (!width || !height) return
    while ((at = data.indexOf(0xff, at)) >= 0 && at + 1 < data.length) {
      const next = data[at + 1]
      if (next === 0xd9) return { width, height, start, end: at + 2 }
      if (next === 0 || next === 0xff || (next >= 0xd0 && next <= 0xd7)) at += next === 0xff ? 1 : 2
      else break
    }
    if (at < 0) return
  }
}

function rotation(data: Uint8Array) {
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength)
  const little = view.getUint16(0) === 0x4949
  if (!little && view.getUint16(0) !== 0x4d4d) return 1
  const start = view.getUint32(4, little)
  if (start + 2 > data.length) return 1
  const count = view.getUint16(start, little)
  for (let at = start + 2, i = 0; i < count && at + 12 <= data.length; i++, at += 12)
    if (view.getUint16(at, little) === 0x0112) return view.getUint16(at + 8, little)
  return 1
}

export async function rawPhoto(file: Blob) {
  const data = new Uint8Array(await file.arrayBuffer())
  let best: ReturnType<typeof measure>
  for (let at = data.indexOf(0xff); at >= 0; at = data.indexOf(0xff, at + 1)) {
    if (data[at + 1] !== JPEG[1] || data[at + 2] !== JPEG[2]) continue
    const found = measure(data, at)
    if (!found) continue
    if (!best || found.width * found.height > best.width * best.height) best = found
    at = found.end - 1
  }
  if (!best || best.width < 480) throw new Error('Unsupported media')
  const jpeg = new Blob([data.slice(best.start, best.end)], { type: 'image/jpeg' })
  const { orientation } = await import('exifr/dist/lite.esm.mjs')
  const own = await orientation(jpeg).catch(() => undefined)
  const turn = rotation(data)
  const image = await createImageBitmap(jpeg)
  if (own || turn < 2 || turn > 8) {
    const { width, height } = image
    image.close()
    return { width, height, blob: jpeg }
  }
  const side = turn >= 5
  const canvas = document.createElement('canvas')
  canvas.width = side ? image.height : image.width
  canvas.height = side ? image.width : image.height
  const context = canvas.getContext('2d')!
  const { width: w, height: h } = image
  const moves: Record<number, [number, number, number, number, number, number]> = {
    2: [-1, 0, 0, 1, w, 0], 3: [-1, 0, 0, -1, w, h], 4: [1, 0, 0, -1, 0, h],
    5: [0, 1, 1, 0, 0, 0], 6: [0, 1, -1, 0, h, 0], 7: [0, -1, -1, 0, h, w], 8: [0, -1, 1, 0, 0, w],
  }
  context.setTransform(...moves[turn])
  context.drawImage(image, 0, 0)
  image.close()
  const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/jpeg', 0.92))
  if (!blob) throw new Error('Unsupported media')
  return { width: canvas.width, height: canvas.height, blob }
}
