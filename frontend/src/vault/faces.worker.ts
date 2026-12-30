import { env, InferenceSession, Tensor } from 'onnxruntime-web/wasm'
import wasm from 'onnxruntime-web/ort-wasm-simd-threaded.wasm?url'

env.wasm.numThreads = 1
env.wasm.wasmPaths = { wasm: new URL(wasm, self.location.href).href }

const side = 640
const target = [38.2946, 51.6963, 73.5318, 51.5014, 56.0252, 71.7366, 41.5493, 92.3655, 70.7299, 92.2041]
let detector: InferenceSession
let embedder: InferenceSession

function input(ctx: OffscreenCanvasRenderingContext2D, size: number, rgb: boolean) {
  const count = size * size
  const pixels = ctx.getImageData(0, 0, size, size).data
  const data = new Float32Array(3 * count)
  for (let c = 0; c < 3; c++) {
    for (let i = 0; i < count; i++) {
      const v = pixels[4 * i + (rgb ? c : 2 - c)]
      data[c * count + i] = rgb ? v / 127.5 - 1 : v
    }
  }
  return new Tensor('float32', data, [1, 3, size, size])
}

function align(source: OffscreenCanvas, points: number[]) {
  const mean = (p: number[], i: number) => (p[i] + p[i+2] + p[i+4] + p[i+6] + p[i+8]) / 5
  const x = mean(points, 0), y = mean(points, 1)
  const u = mean(target, 0), v = mean(target, 1)
  let a = 0, b = 0, norm = 0
  for (let i = 0; i < 10; i += 2) {
    const dx = points[i] - x, dy = points[i+1] - y
    a += dx * (target[i] - u) + dy * (target[i+1] - v)
    b += dx * (target[i+1] - v) - dy * (target[i] - u)
    norm += dx * dx + dy * dy
  }
  if (!norm) throw new Error('Invalid landmarks')
  a /= norm
  b /= norm
  const ctx = new OffscreenCanvas(112, 112).getContext('2d')!
  ctx.setTransform(a, b, -b, a, u - a*x + b*y, v - b*x - a*y)
  ctx.drawImage(source, 0, 0)
  return input(ctx, 112, true)
}

async function faces(jpeg: Blob) {
  const image = await createImageBitmap(jpeg)
  const canvas = new OffscreenCanvas(side, side)
  const ctx = canvas.getContext('2d')!
  const scale = side / Math.max(image.width, image.height)
  const wide = image.width * scale, high = image.height * scale
  ctx.drawImage(image, 0, 0, wide, high)
  image.close()
  const out = await detector.run({ [detector.inputNames[0]]: input(ctx, side, false) })
  const candidates = []
  for (const stride of [8, 16, 32]) {
    const values = (name: string) => out[name + '_' + stride].data as Float32Array
    const cls = values('cls'), obj = values('obj'), box = values('bbox'), landmarks = values('kps')
    for (let i = 0; i < cls.length; i++) {
      const score = Math.sqrt(cls[i] * obj[i])
      if (!(score >= 0.85)) continue
      const col = i % (side / stride), row = Math.floor(i / (side / stride))
      const width = Math.exp(box[4*i+2]) * stride, height = Math.exp(box[4*i+3]) * stride
      if (width < 48) continue
      const points = Array.from(landmarks.subarray(i*10, i*10+10), (p, j) => (p + (j % 2 ? row : col)) * stride)
      const left = (col + box[4*i]) * stride - width / 2, top = (row + box[4*i+1]) * stride - height / 2
      candidates.push({ score, points, width, box: [left / wide, top / high, width / wide, height / high] })
    }
  }
  const found: typeof candidates = []
  const result = []
  for (const face of candidates.sort((a, b) => b.score - a.score)) {
    const [x, y] = face.points
    if (found.some(f => Math.hypot(f.points[0]-x, f.points[1]-y) < f.width * 0.35)) continue
    found.push(face)
    const output = await embedder.run({ [embedder.inputNames[0]]: align(canvas, face.points) })
    const vector = output[embedder.outputNames[0]].data as Float32Array
    const norm = Math.hypot(...vector)
    if (vector.length !== 512 || !norm) throw new Error('Invalid face profile')
    const eyes = Math.abs(face.points[0] - face.points[2]) / face.width
    result.push({ vector: vector.map(value => value / norm), box: face.box, clear: face.width >= 64 && eyes >= 0.25 })
  }
  return result
}

self.onmessage = async ({ data }) => {
  try {
    if (data.detector) {
      detector = await InferenceSession.create(data.detector)
      embedder = await InferenceSession.create(data.embedder)
      self.postMessage(true)
    } else {
      self.postMessage(await faces(data))
    }
  } catch (error) {
    self.postMessage({ error: String(error) })
  }
}
