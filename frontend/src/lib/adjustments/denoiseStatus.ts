/**
 * 降噪执行状态：后端降噪是同步长请求（适屏 ~2s、全尺寸首次十几秒），
 * 前端以非阻塞角标反馈 spinner + 已用秒数 + 分场景文案。
 * 纯函数（文案/阈值）与 composable（interval 生命周期）分离，便于无 GL 单测。
 * 设计依据：docs/superpowers/specs/2026-12-14-image-denoise-design.md §10.5
 */

import { ref } from "vue"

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

/** 计时节拍：整数秒展示；spinner 由 CSS 自转，不依赖该节拍 */
const TICK_MS = 1000

/**
 * 降噪等待状态 composable。
 * - begin() 返回代次 token；end(token) 仅在 token 仍是最新代次时收口，
 *   旧请求先结束不会清掉新角标（对齐 spec §12 代次语义，与视图 sourceLoadToken 同构）
 * - 不在内部注册 onUnmounted：脱离组件的单测可直接调用；视图在自己的
 *   onUnmounted 里显式 dispose()
 * - interval 每秒只负责触发 Vue 重渲染；elapsedMs 由 getter 实时取 Date.now() 差值，
 *   任意时刻读取（含 fake timers 非整秒推进后）都是精确值，inactive 时恒为 0
 */
export function useDenoiseStatus() {
  const status = ref<DenoiseWaitStatus>({ active: false, kind: null, elapsedMs: 0 })
  let generation = 0
  let timer: number | null = null

  function clearTimer(): void {
    if (timer !== null) {
      window.clearInterval(timer)
      timer = null
    }
  }

  /** 状态快照：起点自包含，elapsedMs 实时计算，interval 节拍之间读取也不残留上一整秒旧值 */
  function snapshot(
    active: boolean,
    kind: DenoiseWaitKind | null,
    start: number,
  ): DenoiseWaitStatus {
    return {
      active,
      kind,
      get elapsedMs(): number {
        return active ? Date.now() - start : 0
      },
    }
  }

  function begin(kind: DenoiseWaitKind): number {
    generation += 1
    const token = generation
    clearTimer()
    const start = Date.now()
    status.value = snapshot(true, kind, start)
    timer = window.setInterval(() => {
      // 防御：interval 触发前若已被新代次取代，绝不写旧状态
      if (token !== generation) return
      status.value = snapshot(true, kind, start)
    }, TICK_MS)
    return token
  }

  function end(token: number): void {
    if (token !== generation) return
    generation += 1
    clearTimer()
    status.value = snapshot(false, null, 0)
  }

  function dispose(): void {
    generation += 1
    clearTimer()
    status.value = snapshot(false, null, 0)
  }

  return { status, begin, end, dispose }
}
