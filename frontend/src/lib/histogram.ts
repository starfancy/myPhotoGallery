/**
 * 前端直方图计算，三个入口共用同一套 RGB 三通道各 256 桶分桶内核：
 * - computeHistogramFromUrl：URL 入口，加载 <img> → offscreen canvas → drawImage → getImageData；
 * - computeHistogramFromRGBA：对已解码 RGBA 缓冲分桶的纯函数，是另两个入口的公共内核；
 * - computeHistogramFromCanvas：canvas 入口，读 backing store 的 ImageData。
 *
 * 采样方案：getImageData → stride 采样累加。stride=4（水平/垂直方向每 4 像素
 * 采 1 个）对 512 缩图约扫 4096 个采样点，肉眼看不出与全采样的差别，计算 <5ms。
 *
 * 抽出为独立模块方便后续升级到 Web Worker：调用签名不变。
 */

export interface Histogram {
  r: Uint32Array // length 256
  g: Uint32Array
  b: Uint32Array
  /** 采样点总数，用于把桶值归一化到 [0,1]。 */
  samples: number
  /** RGB 三通道各自的均值，方便面板下方展示概要。 */
  meanR: number
  meanG: number
  meanB: number
}

export async function computeHistogramFromUrl(
  url: string,
  opts: { stride?: number; signal?: AbortSignal } = {},
): Promise<Histogram> {
  const stride = opts.stride ?? 4
  const img = await loadImage(url, opts.signal)
  return computeHistogramFromImage(img, stride)
}

function loadImage(url: string, signal?: AbortSignal): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image()
    // 同源图片；不设 crossOrigin 也能画到 canvas 并 getImageData
    img.decoding = "async"
    img.onload = () => resolve(img)
    img.onerror = () => reject(new Error("image load failed"))
    if (signal) {
      if (signal.aborted) {
        reject(new DOMException("aborted", "AbortError"))
        return
      }
      signal.addEventListener("abort", () => {
        img.src = "" // 取消下载
        reject(new DOMException("aborted", "AbortError"))
      }, { once: true })
    }
    img.src = url
  })
}

/** 对已解码 RGBA 缓冲分桶（纯函数）：stride 同时作用于 x/y 两个轴。 */
export function computeHistogramFromRGBA(
  data: Uint8ClampedArray,
  width: number,
  height: number,
  stride: number,
): Histogram {
  if (!Number.isInteger(stride) || stride <= 0) {
    throw new Error("stride must be a positive integer")
  }
  const r = new Uint32Array(256)
  const g = new Uint32Array(256)
  const b = new Uint32Array(256)
  let sumR = 0, sumG = 0, sumB = 0, samples = 0
  for (let y = 0; y < height; y += stride) {
    const rowStart = y * width * 4
    for (let x = 0; x < width; x += stride) {
      const i = rowStart + x * 4
      const rv = data[i]
      const gv = data[i + 1]
      const bv = data[i + 2]
      r[rv]++
      g[gv]++
      b[bv]++
      sumR += rv
      sumG += gv
      sumB += bv
      samples++
    }
  }
  return {
    r, g, b, samples,
    meanR: samples ? sumR / samples : 0,
    meanG: samples ? sumG / samples : 0,
    meanB: samples ? sumB / samples : 0,
  }
}

/** 从 canvas backing store 计算直方图（调色后画面的实时直方图入口）。 */
export function computeHistogramFromCanvas(
  canvas: HTMLCanvasElement,
  opts: { stride?: number } = {},
): Histogram {
  const stride = opts.stride ?? 4
  const ctx = canvas.getContext("2d", { willReadFrequently: true })
  if (!ctx) throw new Error("2d context not available")
  // 宽高取 ImageData 自身：全画布读取时与 canvas.width/height 等价，
  // 且以 backing store 实际尺寸为准（jsdom 桩件的 canvas 仍是默认 300x150）。
  const imageData = ctx.getImageData(0, 0, canvas.width, canvas.height)
  return computeHistogramFromRGBA(imageData.data, imageData.width, imageData.height, stride)
}

function computeHistogramFromImage(img: HTMLImageElement, stride: number): Histogram {
  const w = img.naturalWidth
  const h = img.naturalHeight
  // 用 OffscreenCanvas 有 GPU 到 CPU 内存拷贝更快，但兼容性一般；
  // 这里退到普通 canvas，够快也够稳。
  const canvas = document.createElement("canvas")
  canvas.width = w
  canvas.height = h
  const ctx = canvas.getContext("2d", { willReadFrequently: true })
  if (!ctx) throw new Error("2d context not available")
  ctx.drawImage(img, 0, 0)
  const data = ctx.getImageData(0, 0, w, h).data
  return computeHistogramFromRGBA(data, w, h, stride)
}

/**
 * 把直方图渲染到 canvas：三通道半透明叠加（screen 混合），
 * 让 R+G+B 都饱和的桶显示为白色，符合 Photoshop 直方图观感。
 */
export function drawHistogram(canvas: HTMLCanvasElement, hist: Histogram) {
  const w = canvas.width
  const h = canvas.height
  const ctx = canvas.getContext("2d")
  if (!ctx) return
  ctx.clearRect(0, 0, w, h)

  // 找三通道桶最大值作为竖直归一化基准；忽略 0 和 255 端的极值，
  // 否则纯黑/纯白背景会把中间调压得完全看不见。
  const maxBar = Math.max(
    peakExcludingEdges(hist.r),
    peakExcludingEdges(hist.g),
    peakExcludingEdges(hist.b),
    1,
  )

  ctx.globalCompositeOperation = "screen"
  drawChannel(ctx, hist.r, w, h, maxBar, "rgba(255, 60, 60, 0.85)")
  drawChannel(ctx, hist.g, w, h, maxBar, "rgba(60, 220, 90, 0.85)")
  drawChannel(ctx, hist.b, w, h, maxBar, "rgba(80, 130, 255, 0.9)")
  ctx.globalCompositeOperation = "source-over"
}

function peakExcludingEdges(a: Uint32Array): number {
  let m = 0
  for (let i = 1; i < 255; i++) if (a[i] > m) m = a[i]
  return m
}

function drawChannel(
  ctx: CanvasRenderingContext2D,
  bins: Uint32Array,
  w: number,
  h: number,
  maxBar: number,
  fill: string,
) {
  const step = w / 256
  ctx.beginPath()
  ctx.moveTo(0, h)
  for (let i = 0; i < 256; i++) {
    const v = Math.min(bins[i] / maxBar, 1)
    const y = h - v * (h - 2) // 顶上留 2px 空隙
    ctx.lineTo(i * step, y)
  }
  ctx.lineTo(w, h)
  ctx.closePath()
  ctx.fillStyle = fill
  ctx.fill()
}
