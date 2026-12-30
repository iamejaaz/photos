import load from 'libheif-js/libheif-wasm/libheif-bundle.mjs'

self.onmessage = async ({ data }: MessageEvent<ArrayBuffer>) => {
  try {
    const lib = load()
    const images = new lib.HeifDecoder().decode(new Uint8Array(data))
    const image = images.find((item: { is_primary(): boolean }) => item.is_primary()) ?? images[0]
    if (!image) throw new Error('Unsupported media')
    const width = image.get_width(), height = image.get_height()
    const pixels = new ImageData(width, height)
    await new Promise<void>((resolve, reject) =>
      image.display(pixels, (shown: ImageData | null) => (shown ? resolve() : reject(new Error('Unsupported media')))))
    const canvas = new OffscreenCanvas(width, height)
    canvas.getContext('2d')!.putImageData(pixels, 0, 0)
    self.postMessage({ width, height, blob: await canvas.convertToBlob({ type: 'image/jpeg', quality: 0.92 }) })
  } catch (error) {
    self.postMessage({ error: String(error) })
  }
}
