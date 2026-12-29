const MOOV = 0x6d6f6f76
const TKHD = 0x746b6864

type Sliced = { size: number; slice(from: number, to: number): Pick<Blob, 'arrayBuffer'> }

export async function videoTurn(file: Sliced) {
  for (let at = 0; at + 16 <= file.size; ) {
    const head = new DataView(await file.slice(at, at + 16).arrayBuffer())
    const size = head.getUint32(0) === 1 ? Number(head.getBigUint64(8)) : head.getUint32(0)
    if (size < 8) return
    if (head.getUint32(4) === MOOV) return headerTurn(new DataView(await file.slice(at, at + size).arrayBuffer()))
    at += size
  }
}

function headerTurn(moov: DataView) {
  for (let at = 8; at + 96 <= moov.byteLength; at++) {
    if (moov.getUint32(at) !== TKHD) continue
    const matrix = at + (moov.getUint8(at + 4) ? 56 : 44)
    if (!moov.getUint32(matrix + 36)) continue
    const across = moov.getInt32(matrix + 4)
    return across > 0 ? 1 : across < 0 ? 3 : 0
  }
}

export async function turnImage(src: string, turn: number) {
  const image = new Image()
  image.src = src
  await image.decode()
  const canvas = document.createElement('canvas')
  canvas.width = image.height
  canvas.height = image.width
  const context = canvas.getContext('2d')!
  context.translate(canvas.width / 2, canvas.height / 2)
  context.rotate((turn * Math.PI) / 2)
  context.drawImage(image, -image.width / 2, -image.height / 2)
  const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/jpeg', 0.85))
  return URL.createObjectURL(blob!)
}
