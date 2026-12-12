/**
 * 色调曲线：控制点 → Fritsch–Carlson 单调三次插值 → 256 级 RGBA 1D LUT。
 *
 * 单调性保证曲线不会反转亮度（spec §6.3 同类要求，1D LUT 在 Phase 3 落地）；
 * 烘焙产物上传为 256x1 RGBA8 纹理，shader 内按通道采样 .r/.g/.b。
 */

export interface CurvePoint {
  x: number
  y: number
}

export const CURVE_LUT_SIZE = 256

/** 默认两点直线 = 恒等曲线。 */
export const DEFAULT_CURVE_POINTS: CurvePoint[] = [
  { x: 0, y: 0 },
  { x: 1, y: 1 },
]

/**
 * Fritsch–Carlson 单调三次 Hermite 插值。
 * 要求控制点 x 严格递增、y 单调不减；返回 x → y 的插值函数，区间外钳到端点。
 */
export function monotoneCubic(points: CurvePoint[]): (x: number) => number {
  if (points.length < 2) throw new Error("curve needs at least 2 points")
  const ps = [...points].sort((a, b) => a.x - b.x)
  const n = ps.length
  const xs = ps.map((p) => p.x)
  const ys = ps.map((p) => p.y)

  const delta: number[] = []
  for (let i = 0; i < n - 1; i++) {
    const h = xs[i + 1] - xs[i]
    if (h <= 0) throw new Error("x values must be strictly increasing")
    delta.push((ys[i + 1] - ys[i]) / h)
  }

  // 割线初始化切线
  const m: number[] = new Array(n).fill(0)
  m[0] = delta[0]
  m[n - 1] = delta[n - 2]
  for (let i = 1; i < n - 1; i++) {
    m[i] = (delta[i - 1] + delta[i]) / 2
  }
  // 单调约束：平坦段切线归零，其余按 Fritsch–Carlson 圆条件缩放
  for (let i = 0; i < n - 1; i++) {
    if (delta[i] === 0) {
      m[i] = 0
      m[i + 1] = 0
      continue
    }
    const a = m[i] / delta[i]
    const b = m[i + 1] / delta[i]
    const s = a * a + b * b
    if (s > 9) {
      const tau = 3 / Math.sqrt(s)
      m[i] = tau * a * delta[i]
      m[i + 1] = tau * b * delta[i]
    }
  }

  return (x: number): number => {
    if (x <= xs[0]) return ys[0]
    if (x >= xs[n - 1]) return ys[n - 1]
    // 二分定位区间
    let lo = 0
    let hi = n - 1
    while (hi - lo > 1) {
      const mid = (lo + hi) >> 1
      if (xs[mid] <= x) lo = mid
      else hi = mid
    }
    const h = xs[lo + 1] - xs[lo]
    const t = (x - xs[lo]) / h
    const t2 = t * t
    const t3 = t2 * t
    const h00 = 2 * t3 - 3 * t2 + 1
    const h10 = t3 - 2 * t2 + t
    const h01 = -2 * t3 + 3 * t2
    const h11 = t3 - t2
    return h00 * ys[lo] + h10 * h * m[lo] + h01 * ys[lo + 1] + h11 * h * m[lo + 1]
  }
}

/** 恒等 1D LUT：第 i 纹素 rgb=i、a=255。 */
export function identityCurveLut(): Uint8ClampedArray {
  const out = new Uint8ClampedArray(CURVE_LUT_SIZE * 4)
  for (let i = 0; i < CURVE_LUT_SIZE; i++) {
    out[i * 4] = i
    out[i * 4 + 1] = i
    out[i * 4 + 2] = i
    out[i * 4 + 3] = 255
  }
  return out
}

/** 把控制点烘焙为 256x1 RGBA8 字节（灰度三通道相等、alpha 255）。 */
export function buildCurveLut(points: CurvePoint[]): Uint8ClampedArray {
  const f = monotoneCubic(points)
  const out = new Uint8ClampedArray(CURVE_LUT_SIZE * 4)
  for (let i = 0; i < CURVE_LUT_SIZE; i++) {
    const v = Math.min(1, Math.max(0, f(i / (CURVE_LUT_SIZE - 1))))
    const byte = Math.round(v * 255)
    out[i * 4] = byte
    out[i * 4 + 1] = byte
    out[i * 4 + 2] = byte
    out[i * 4 + 3] = 255
  }
  return out
}
