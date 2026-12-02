type Matrix = number[]

const LUMA = [0.2126, 0.7152, 0.0722]

const scale = (slope: number, offset = 0): Matrix => [slope, 0, 0, offset, 0, slope, 0, offset, 0, 0, slope, offset]

const blend = (to: number[], amount: number): Matrix =>
  [0, 1, 2].flatMap((row) => [
    ...[0, 1, 2].map((col) => (row === col ? 1 - amount : 0) + to[row * 3 + col] * amount),
    0,
  ])

const SEPIA = [0.393, 0.769, 0.189, 0.349, 0.686, 0.168, 0.272, 0.534, 0.131]
const GRAY = [...LUMA, ...LUMA, ...LUMA]

function hueRotate(degrees: number): Matrix {
  const cos = Math.cos((degrees * Math.PI) / 180)
  const sin = Math.sin((degrees * Math.PI) / 180)
  return [
    0.213 + cos * 0.787 - sin * 0.213,
    0.715 - cos * 0.715 - sin * 0.715,
    0.072 - cos * 0.072 + sin * 0.928,
    0,
    0.213 - cos * 0.213 + sin * 0.143,
    0.715 + cos * 0.285 + sin * 0.14,
    0.072 - cos * 0.072 - sin * 0.283,
    0,
    0.213 - cos * 0.213 - sin * 0.787,
    0.715 - cos * 0.715 + sin * 0.715,
    0.072 + cos * 0.928 + sin * 0.072,
    0,
  ]
}

const STEPS: Record<string, (value: number) => Matrix> = {
  brightness: (value) => scale(value),
  contrast: (value) => scale(value, 127.5 * (1 - value)),
  saturate: (value) => blend(GRAY, 1 - value),
  grayscale: (value) => blend(GRAY, Math.min(1, value)),
  sepia: (value) => blend(SEPIA, Math.min(1, value)),
  'hue-rotate': hueRotate,
}

const IDENTITY = scale(1).join()

function matrices(filter: string) {
  return [...filter.matchAll(/([a-z-]+)\((-?[\d.]+)[a-z]*\)/g)]
    .map(([, name, value]) => STEPS[name]?.(Number(value)))
    .filter((matrix): matrix is Matrix => Boolean(matrix) && matrix.join() !== IDENTITY)
}

const BAND = 512

export function applyFilter(canvas: HTMLCanvasElement, filter: string) {
  const steps = matrices(filter)
  const ctx = canvas.getContext('2d')
  if (!steps.length || !ctx) return
  for (let top = 0; top < canvas.height; top += BAND) {
    const image = ctx.getImageData(0, top, canvas.width, Math.min(BAND, canvas.height - top))
    const data = image.data
    for (let i = 0; i < data.length; i += 4) {
      let r = data[i]
      let g = data[i + 1]
      let b = data[i + 2]
      for (const m of steps) {
        const nr = m[0] * r + m[1] * g + m[2] * b + m[3]
        const ng = m[4] * r + m[5] * g + m[6] * b + m[7]
        const nb = m[8] * r + m[9] * g + m[10] * b + m[11]
        r = nr < 0 ? 0 : nr > 255 ? 255 : nr
        g = ng < 0 ? 0 : ng > 255 ? 255 : ng
        b = nb < 0 ? 0 : nb > 255 ? 255 : nb
      }
      data[i] = r
      data[i + 1] = g
      data[i + 2] = b
    }
    ctx.putImageData(image, 0, top)
  }
}
