/**
 * 色调曲线：控制点 → Fritsch–Carlson 三次插值 → 256 级 RGBA 1D LUT。
 *
 * Phase 3B：四通道（主/R/G/B）打包进单张 256x1 RGBA8 纹理——
 * r/g/b 纹素为通道曲线、a 纹素为主曲线，shader 内两级采样（先 .a 后 .r/.g/.b）。
 * 控制点仅要求 x 严格递增；y 允许非单调（反转类特效），圆条件抑制过冲、字节 clamp 兜底。
 */

export interface CurvePoint {
  x: number
  y: number
}

export type CurveChannel = "master" | "r" | "g" | "b"

export interface CurveSet {
  master: CurvePoint[]
  r: CurvePoint[]
  g: CurvePoint[]
  b: CurvePoint[]
}

export const CURVE_LUT_SIZE = 256
export const CURVE_CHANNELS: CurveChannel[] = ["master", "r", "g", "b"]
/** 单通道控制点上限：过多点没有编辑价值且拖慢插值，编辑器与纯函数共同遵守。 */
export const CURVE_POINT_LIMIT = 16

/** 默认两点直线 = 恒等曲线。 */
export const DEFAULT_CURVE_POINTS: CurvePoint[] = [
  { x: 0, y: 0 },
  { x: 1, y: 1 },
]

/** 四通道各自独立的默认两点直线（逐点拷贝，禁止共享引用）。 */
export function createDefaultCurveSet(): CurveSet {
  const make = (): CurvePoint[] => DEFAULT_CURVE_POINTS.map((p) => ({ ...p }))
  return { master: make(), r: make(), g: make(), b: make() }
}

const CURVE_EPS = 1e-12

/** 是否恰为默认两点直线。 */
export function isDefaultCurve(points: CurvePoint[]): boolean {
  return (
    points.length === 2 &&
    Math.abs(points[0].x) < CURVE_EPS &&
    Math.abs(points[0].y) < CURVE_EPS &&
    Math.abs(points[1].x - 1) < CURVE_EPS &&
    Math.abs(points[1].y - 1) < CURVE_EPS
  )
}

/** 四通道是否全部默认。 */
export function isDefaultCurveSet(set: CurveSet): boolean {
  return CURVE_CHANNELS.every((ch) => isDefaultCurve(set[ch]))
}

/**
 * Fritsch–Carlson 三次 Hermite 插值。
 * 要求控制点 x 严格递增；y 不要求单调（圆条件抑制过冲，区间外钳到端点）。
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
  // 圆条件缩放（平坦段切线归零）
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

/** 恒等 1D LUT：第 i 纹素 rgba 四通道均为 i（alpha 承载主曲线，不再恒 255）。 */
export function identityCurveLut(): Uint8ClampedArray {
  const out = new Uint8ClampedArray(CURVE_LUT_SIZE * 4)
  for (let i = 0; i < CURVE_LUT_SIZE; i++) {
    out[i * 4] = i
    out[i * 4 + 1] = i
    out[i * 4 + 2] = i
    out[i * 4 + 3] = i
  }
  return out
}

/** 单通道控制点 → 256 个字节，输出 clamp 0..1 后四舍五入。 */
function bakeChannel(points: CurvePoint[]): number[] {
  const f = monotoneCubic(points)
  const bytes: number[] = []
  for (let i = 0; i < CURVE_LUT_SIZE; i++) {
    const v = Math.min(1, Math.max(0, f(i / (CURVE_LUT_SIZE - 1))))
    bytes.push(Math.round(v * 255))
  }
  return bytes
}

/**
 * 四通道烘焙为 256x1 RGBA8：r/g/b = 通道曲线字节，a = 主曲线字节。
 * 默认 CurveSet 的烘焙结果与 identityCurveLut() 字节相等。
 */
export function buildCurveSetLut(set: CurveSet): Uint8ClampedArray {
  const r = bakeChannel(set.r)
  const g = bakeChannel(set.g)
  const b = bakeChannel(set.b)
  const master = bakeChannel(set.master)
  const out = new Uint8ClampedArray(CURVE_LUT_SIZE * 4)
  for (let i = 0; i < CURVE_LUT_SIZE; i++) {
    out[i * 4] = r[i]
    out[i * 4 + 1] = g[i]
    out[i * 4 + 2] = b[i]
    out[i * 4 + 3] = master[i]
  }
  return out
}
