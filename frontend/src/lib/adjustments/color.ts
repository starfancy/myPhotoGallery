/**
 * 调色管线的 TypeScript 参考实现，与 shaderChunks.ts 的 GLSL 逐阶段同构。
 *
 * 两份实现必须保持数学一致：GLSL 没有内置 smoothstep 之外的便利函数，
 * 这里也只用基础运算；常量值是两边的共享契约（测试锁定）。
 * 参考实现不含输出抖动（dither 是 GPU 端坐标噪声），最终 clamp 到 0..1。
 */
import type { AdjustmentParams } from "./types"

// Rec.709 luma 系数
export const LUMA_R = 0.2126
export const LUMA_G = 0.7152
export const LUMA_B = 0.0722

// 色温/色调增益（滑块满量程 100 时的通道系数）
export const TEMP_GAIN = 0.15
export const TEMP_GREEN = 0.05
export const TINT_GAIN = 0.15
export const TINT_CROSS = 0.04

// 分区调整满量程强度（归一化亮度单位）
export const ZONE_STRENGTH = 0.35
export const WHITE_BLACK_STRENGTH = 0.25
// 对比度满量程斜率增量
export const CONTRAST_GAIN = 0.8

export type Rgb = [number, number, number]

function clamp01(x: number): number {
  return x < 0 ? 0 : x > 1 ? 1 : x
}

/** GLSL smoothstep 的 TS 对应：e0..e1 之间三次缓动，区间外钳到 0/1。 */
export function smoothstep01(edge0: number, edge1: number, x: number): number {
  const t = Math.min(1, Math.max(0, (x - edge0) / (edge1 - edge0)))
  return t * t * (3 - 2 * t)
}

export function luma(r: number, g: number, b: number): number {
  return LUMA_R * r + LUMA_G * g + LUMA_B * b
}

/** 色温（负冷正暖）与色调（负绿正品）：RGB 通道增益。 */
function applyWhiteBalance(rgb: Rgb, temperature: number, tint: number): Rgb {
  const tk = temperature / 100
  const qk = tint / 100
  return [
    rgb[0] * (1 + TEMP_GAIN * tk + TINT_CROSS * qk),
    rgb[1] * (1 - TEMP_GREEN * Math.abs(tk) - TINT_GAIN * qk),
    rgb[2] * (1 - TEMP_GAIN * tk + TINT_CROSS * qk),
  ]
}

/** 曝光：EV 在线性值上是 2 的幂。 */
function applyExposure(rgb: Rgb, ev: number): Rgb {
  const gain = 2 ** ev
  return [rgb[0] * gain, rgb[1] * gain, rgb[2] * gain]
}

/** 高光/阴影/白色/黑色：按亮度蒙版做加性调整。 */
function applyToneZones(rgb: Rgb, p: AdjustmentParams): Rgb {
  const [r, g, b] = rgb
  const l = luma(r, g, b)
  const shadowMask = 1 - smoothstep01(0, 0.5, l)
  const highlightMask = smoothstep01(0.5, 1, l)
  const blackMask = 1 - smoothstep01(0, 0.25, l)
  const whiteMask = smoothstep01(0.75, 1, l)
  const delta =
    (p.shadows / 100) * ZONE_STRENGTH * shadowMask +
    (p.highlights / 100) * ZONE_STRENGTH * highlightMask +
    (p.blacks / 100) * WHITE_BLACK_STRENGTH * blackMask +
    (p.whites / 100) * WHITE_BLACK_STRENGTH * whiteMask
  return [r + delta, g + delta, b + delta]
}

/** 对比度：绕 0.5 枢轴缩放。 */
function applyContrast(rgb: Rgb, amount: number): Rgb {
  const k = 1 + CONTRAST_GAIN * (amount / 100)
  return [
    (rgb[0] - 0.5) * k + 0.5,
    (rgb[1] - 0.5) * k + 0.5,
    (rgb[2] - 0.5) * k + 0.5,
  ]
}

/**
 * 自然饱和度 + 饱和度。
 * vibrance 按当前彩度衰减（灰像素权重最大但灰像素绕 luma 旋转后不变），
 * saturation 对所有像素等比；先 vibrance 后 saturation，与 shader 顺序一致。
 */
function applyVibranceSaturation(rgb: Rgb, vibrance: number, saturation: number): Rgb {
  const [r, g, b] = rgb
  const l = luma(r, g, b)
  const currentChroma = Math.max(r, g, b) - Math.min(r, g, b)
  const vibWeight = 1 - currentChroma
  const vibFactor = 1 + (vibrance / 100) * vibWeight
  const satFactor = 1 + saturation / 100

  const scaleAroundLuma = (factor: number): Rgb => [
    l + (r - l) * factor,
    l + (g - l) * factor,
    l + (b - l) * factor,
  ]
  const afterVib = scaleAroundLuma(vibFactor)
  const [r2, g2, b2] = afterVib
  const l2 = luma(r2, g2, b2)
  return [
    l2 + (r2 - l2) * satFactor,
    l2 + (g2 - l2) * satFactor,
    l2 + (b2 - l2) * satFactor,
  ]
}

/**
 * 完整 T1 管线，阶段顺序与 GLSL 严格一致：
 * 白平衡 → 曝光 → 分区 → 对比度 → 自然饱和度/饱和度 → clamp。
 * 3D LUT 与输出抖动在 GPU 侧，不在此函数内。
 */
export function applyAdjustments(
  rgb: readonly [number, number, number],
  p: AdjustmentParams,
): Rgb {
  let out: Rgb = [rgb[0], rgb[1], rgb[2]] // 拷贝，保证不修改入参
  out = applyWhiteBalance(out, p.temperature, p.tint)
  out = applyExposure(out, p.exposure)
  out = applyToneZones(out, p)
  out = applyContrast(out, p.contrast)
  out = applyVibranceSaturation(out, p.vibrance, p.saturation)
  return [clamp01(out[0]), clamp01(out[1]), clamp01(out[2])]
}

// ---- Phase 3：去雾/曲线查表/晕影/颗粒（与 shaderChunks 新阶段同构）----

export const DEHAZE_CONTRAST = 0.5
export const DEHAZE_SAT = 0.4
export const DEHAZE_EV = 0.12
export const VIGNETTE_MID_BASE = 0.55
export const VIGNETTE_MID_SPAN = 0.25
export const GRAIN_MAX = 0.08
/** 颗粒亮度权重的暗部下限：暗部半幅、亮部满幅。 */
export const GRAIN_LUMA_SHADOW = 0.5

/** 去雾：微曝光 + 绕 0.5 对比度 + 绕 luma 饱和度，三者随 k 线性。 */
export function applyDehaze(rgb: Rgb, dehaze: number): Rgb {
  const k = dehaze / 100
  let out: Rgb = [rgb[0] * 2 ** (DEHAZE_EV * k), rgb[1] * 2 ** (DEHAZE_EV * k), rgb[2] * 2 ** (DEHAZE_EV * k)]
  const ck = 1 + DEHAZE_CONTRAST * k
  out = [(out[0] - 0.5) * ck + 0.5, (out[1] - 0.5) * ck + 0.5, (out[2] - 0.5) * ck + 0.5]
  const l = luma(out[0], out[1], out[2])
  const sk = 1 + DEHAZE_SAT * k
  return [l + (out[0] - l) * sk, l + (out[1] - l) * sk, l + (out[2] - l) * sk]
}

/** 在 RGBA 打包的 256 级 1D LUT 上查指定通道（0=r,1=g,2=b,3=a），输入输出均 0..1。 */
export function evalCurveLutChannel(
  lut: Uint8ClampedArray,
  channel: 0 | 1 | 2 | 3,
  x: number,
): number {
  const cx = Math.min(1, Math.max(0, x))
  const f = cx * 255
  const i = Math.min(255, Math.floor(f))
  const frac = f - i
  const a = lut[i * 4 + channel]
  const b = lut[Math.min(255, i + 1) * 4 + channel]
  return (a + (b - a) * frac) / 255
}

/** 两级曲线：先主曲线(a)再各通道(r/g/b)，与 GLSL curveStage 同构。 */
export function applyCurveSet(lut: Uint8ClampedArray, rgb: Rgb): Rgb {
  const mr = evalCurveLutChannel(lut, 3, rgb[0])
  const mg = evalCurveLutChannel(lut, 3, rgb[1])
  const mb = evalCurveLutChannel(lut, 3, rgb[2])
  return [
    evalCurveLutChannel(lut, 0, mr),
    evalCurveLutChannel(lut, 1, mg),
    evalCurveLutChannel(lut, 2, mb),
  ]
}

/** 晕影：以画面中心为圆心的径向压暗（amount 为负时变亮）。 */
export function applyVignette(
  rgb: Rgb,
  u: number,
  v: number,
  amount: number,
  midpoint: number,
): Rgb {
  const mid = VIGNETTE_MID_BASE + (midpoint / 100) * VIGNETTE_MID_SPAN
  const dx = u - 0.5
  const dy = v - 0.5
  const d = Math.sqrt(dx * dx + dy * dy)
  const mask = smoothstep01(mid * 0.6, mid, d)
  const factor = 1 - (amount / 100) * mask
  return [rgb[0] * factor, rgb[1] * factor, rgb[2] * factor]
}

/** 与 GLSL hash21 同公式的确定性 hash（浮点实现差异不要求位等同，测确定性与边界）。 */
export function grainHash21(x: number, y: number): number {
  const s = Math.sin(x * 12.9898 + y * 78.233) * 43758.5453
  return s - Math.floor(s)
}

/** 颗粒幅度：满量程 ±GRAIN_MAX，随亮度加权（w∈[0.5,1]）；零量纲为 0。 */
export function grainDelta(
  x: number,
  y: number,
  amount: number,
  lumaValue: number,
): number {
  const w = GRAIN_LUMA_SHADOW + (1 - GRAIN_LUMA_SHADOW) * lumaValue
  return (grainHash21(x, y) - 0.5) * 2 * GRAIN_MAX * (amount / 100) * w
}

// ---- Phase 4：清晰度（局部对比：当前亮度与模糊亮度之差），与 shaderChunks clarityStage 同构 ----

/** 清晰度满量程增益；TS 参考与 GLSL 逐值一致（测试锁定）。 */
export const CLARITY_GAIN = 0.5

/** 清晰度亮度增量：amount 归零恒为 0；模糊图来自换图时预计算的 512 长边亮度图。 */
export function clarityDelta(
  currentLuma: number,
  blurredLuma: number,
  amount: number,
): number {
  return (amount / 100) * CLARITY_GAIN * (currentLuma - blurredLuma)
}

/** 三通道加同一亮度增量（unsharp mask 形式的局部对比），不修改入参。 */
export function applyClarity(rgb: Rgb, blurredLuma: number, amount: number): Rgb {
  const d = clarityDelta(luma(rgb[0], rgb[1], rgb[2]), blurredLuma, amount)
  return [rgb[0] + d, rgb[1] + d, rgb[2] + d]
}
