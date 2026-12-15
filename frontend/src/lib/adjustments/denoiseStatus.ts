/**
 * 降噪执行状态：后端降噪是同步长请求（适屏 ~2s、全尺寸首次十几秒），
 * 前端以非阻塞角标反馈 spinner + 已用秒数 + 分场景文案。
 * 纯函数（文案/阈值）与 composable（interval 生命周期）分离，便于无 GL 单测。
 * 设计依据：docs/superpowers/specs/2026-12-14-image-denoise-design.md §10.5
 */

export type DenoiseWaitKind = "fit-reload" | "full-tier" | "export-prep"

export interface DenoiseWaitStatus {
  active: boolean
  kind: DenoiseWaitKind | null
  elapsedMs: number
}

/** 慢等待安抚阈值：达到后追加提示。集中常量，3060 标定只改这里 */
export const SLOW_HINT_AFTER_MS = 8000

/** 场景基础文案（不含秒数与慢等待提示），与 spec §10.5 文案表逐字一致 */
export const WAIT_BASE_TEXT: Record<DenoiseWaitKind, string> = {
  "fit-reload": "降噪预览生成中",
  "full-tier": "全尺寸降噪生成中",
  "export-prep": "导出准备：全尺寸降噪生成中",
}

/** 达到 SLOW_HINT_AFTER_MS 后的安抚文案 */
export const WAIT_SLOW_TEXT: Record<DenoiseWaitKind, string> = {
  "fit-reload": "（请稍候…）",
  "full-tier": "（首次生成较慢，请稍候）",
  "export-prep": "（首次生成较慢，请稍候）",
}

/**
 * 角标整串文案（纯函数，单测主入口）：`基础文案 · Ns[ 慢等待]`。
 * 视图模板为 a11y 拆 span 时直接复用 WAIT_BASE_TEXT/WAIT_SLOW_TEXT，勿另造文案。
 */
export function statusText(kind: DenoiseWaitKind, elapsedMs: number): string {
  const seconds = Math.floor(Math.max(0, elapsedMs) / 1000)
  const text = `${WAIT_BASE_TEXT[kind]} · ${seconds}s`
  return elapsedMs >= SLOW_HINT_AFTER_MS ? `${text} ${WAIT_SLOW_TEXT[kind]}` : text
}
