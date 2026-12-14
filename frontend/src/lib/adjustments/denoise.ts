/**
 * 降噪状态与纯函数。降噪是后端渲染的预处理图源，不属于 15 槽 shader 参数，
 * 故独立于 types.ts 的 AdjustmentParams（禁止加入 ADJUSTMENT_FIELDS）。
 */
export type DenoiseStrategy = "chroma" | "nafnet"

export interface DenoiseState {
  enabled: boolean
  strategy: DenoiseStrategy
  /** 已量化到 5 档的强度 0..1；0 等同不降噪 */
  strength: number
}

export const DENOISE_STRENGTH_STEPS = [0, 0.25, 0.5, 0.75, 1] as const
export const DEFAULT_DENOISE_STRENGTH = 0.5

export function createDefaultDenoise(): DenoiseState {
  return { enabled: false, strategy: "chroma", strength: DEFAULT_DENOISE_STRENGTH }
}

/** 把任意 0..1 输入吸附到最近的强度档，并钳制越界。 */
export function quantizeStrength(raw: number): number {
  const clamped = Math.min(1, Math.max(0, raw))
  let best: number = DENOISE_STRENGTH_STEPS[0]
  let bestDist = Infinity
  for (const step of DENOISE_STRENGTH_STEPS) {
    const dist = Math.abs(step - clamped)
    if (dist < bestDist) {
      bestDist = dist
      best = step
    }
  }
  return best
}

/** 仅当开启且强度>0 时才真正切换到降噪图源。 */
export function isDenoiseActive(d: DenoiseState | null | undefined): boolean {
  return !!d && d.enabled && d.strength > 0
}

/**
 * “噪声很低”提示阈值，口径对齐后端 config.py [denoise].relnoise_hint_threshold
 * 默认值（backend/src/myphoto/core/config.py），后端无下发端点，前端钉同值。
 */
export const REL_NOISE_HINT_THRESHOLD = 0.01

/**
 * relNoise 低于阈值时提示“噪声很低”；严格小于，等于阈值不提示。
 * null/undefined（端点缓存命中省略 X-Rel-Noise 头）返回 false，
 * 视图层据此保留本会话已学到的值而不是清空。
 */
export function isLowRelNoise(
  relNoise: number | null | undefined,
  threshold: number = REL_NOISE_HINT_THRESHOLD,
): boolean {
  return relNoise !== null && relNoise !== undefined && relNoise < threshold
}
