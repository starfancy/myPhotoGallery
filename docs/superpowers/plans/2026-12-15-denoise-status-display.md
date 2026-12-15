# 降噪执行状态显示 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 把降噪等待态从单行纯文本角标升级为 spinner + 已用秒数 + 分场景文案的统一非阻塞状态角标，覆盖适屏换源、100% 档全尺寸生成、导出准备三类等待。

**Architecture:** 新增纯函数 + composable 模块 `denoiseStatus.ts`（文案/阈值纯函数与 interval 生命周期分离），`FilterPreviewView.vue` 三个既有异步入口按代次 token 调 `begin/end`，模板角标保留 `data-test="source-loading"` 钩子并补 a11y 属性。纯前端，零后端改动、零新增 npm 依赖。设计依据：`docs/superpowers/specs/2026-12-14-image-denoise-design.md` §10.5、§12、§13。

**Tech Stack:** Vue 3.4 `<script setup>` + composition API、TypeScript 5.4、vitest 1.4（fake timers）、@vue/test-utils 2.4、原生 CSS `@keyframes`（项目当前无任何 spinner，本次引入第一个）。

## Global Constraints

- 工作目录：`frontend/`；定向测试 `npx vitest run src/tests/<file>.spec.ts`，全量 `npx vitest run`，类型检查 `npm run build`（内含 `vue-tsc --noEmit`）
- 零新增 npm 依赖、零后端/端点契约改动；不引入 AbortController、不做百分比进度（spec §2 非目标）
- 文案必须与 spec §10.5 文案表逐字一致；慢等待阈值常量 `SLOW_HINT_AFTER_MS = 8000`
- 必须保留 `data-test="source-loading"` 测试钩子（现有 [filter-preview-view.spec.ts:1560](../../frontend/src/tests/filter-preview-view.spec.ts#L1560) 断言依赖它）
- 仅在 `isDenoiseActive(denoise.value)` 为真时挂角标；「按住看原图」、非降噪 100% 切换、普通导出不挂
- 在 `feat/denoise` 分支本地 commit，**不要 push**（用户手动推）；commit message 用中文 conventional 前缀
- 严格 TDD：每个生产代码步骤先写失败测试，看到失败再实现

## File Structure

| 文件 | 责任 | 动作 |
| --- | --- | --- |
| `frontend/src/lib/adjustments/denoiseStatus.ts` | 等待类型、文案/阈值常量、`statusText` 纯函数、`useDenoiseStatus` composable（代次 token + 1s interval） | 新建 |
| `frontend/src/tests/denoise-status.spec.ts` | 纯函数文案矩阵 + composable fake timers 单测 | 新建 |
| `frontend/src/views/FilterPreviewView.vue` | 三处异步入口接线、角标模板/CSS/a11y、卸载 dispose | 修改 |
| `frontend/src/tests/filter-preview-view.spec.ts` | 新增「降噪执行状态角标」describe（可控延迟 fetch 助手 + 5 个视图测试） | 修改 |
| `docs/superpowers/specs/2026-12-14-image-denoise-design.md` | §10.5 composable 接口签名收紧为 token 版 | 修改（Task 2） |

---

### Task 1: `denoiseStatus.ts` 纯函数（类型 + 文案表 + `statusText`）

**Files:**

- Create: `frontend/src/lib/adjustments/denoiseStatus.ts`
- Test: `frontend/src/tests/denoise-status.spec.ts`

**Interfaces:**

- Consumes: 无（本 Task 的文件不依赖 vue；`ref`/`Ref` 随 Task 2 的 composable 引入）
- Produces: `type DenoiseWaitKind = "fit-reload" | "full-tier" | "export-prep"`；`interface DenoiseWaitStatus { active: boolean; kind: DenoiseWaitKind | null; elapsedMs: number }`；`const SLOW_HINT_AFTER_MS = 8000`；`const WAIT_BASE_TEXT: Record<DenoiseWaitKind, string>`；`const WAIT_SLOW_TEXT: Record<DenoiseWaitKind, string>`；`function statusText(kind: DenoiseWaitKind, elapsedMs: number): string`

- [ ] **Step 1: 写失败测试**

创建 `frontend/src/tests/denoise-status.spec.ts`：

```ts
import { describe, expect, it } from "vitest"
import {
  SLOW_HINT_AFTER_MS,
  statusText,
  type DenoiseWaitKind,
} from "../lib/adjustments/denoiseStatus"

describe("statusText 降噪角标文案", () => {
  it.each([
    ["fit-reload", "降噪预览生成中"],
    ["full-tier", "全尺寸降噪生成中"],
    ["export-prep", "导出准备：全尺寸降噪生成中"],
  ] as Array<[DenoiseWaitKind, string]>)(
    "%s 零秒文案为场景基础文案 + 0s",
    (kind, base) => {
      expect(statusText(kind, 0)).toBe(`${base} · 0s`)
    },
  )

  it("秒数向下取整：2500ms 显示 2s", () => {
    expect(statusText("fit-reload", 2500)).toBe("降噪预览生成中 · 2s")
  })

  it("负 elapsedMs 钳为 0s（防御性）", () => {
    expect(statusText("fit-reload", -100)).toBe("降噪预览生成中 · 0s")
  })

  it("未到慢等待阈值（7999ms）不追加提示", () => {
    expect(statusText("full-tier", SLOW_HINT_AFTER_MS - 1)).not.toContain("请稍候")
  })

  it.each([
    ["fit-reload", "（请稍候…）"],
    ["full-tier", "（首次生成较慢，请稍候）"],
    ["export-prep", "（首次生成较慢，请稍候）"],
  ] as Array<[DenoiseWaitKind, string]>)(
    "%s 到达 8s 阈值追加慢等待文案",
    (kind, slow) => {
      const text = statusText(kind, SLOW_HINT_AFTER_MS)
      expect(text).toContain("8s")
      expect(text).toContain(slow)
    },
  )
})
```

**修订说明（照此执行，忽略首行那个多余别名）：** 文件首行只写 `import { describe, expect, it } from "vitest"`——`it.each` 是 vitest 挂载在 `it` 上的方法，无需额外导入。

- [ ] **Step 2: 跑测试确认失败**

Run: `cd frontend && npx vitest run src/tests/denoise-status.spec.ts`
Expected: FAIL，报错 `Failed to resolve import "../lib/adjustments/denoiseStatus"`（文件不存在）。

- [ ] **Step 3: 最小实现**

创建 `frontend/src/lib/adjustments/denoiseStatus.ts`（本 Task 只放纯函数部分，composable 在 Task 2 追加）：

```ts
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
```

- [ ] **Step 4: 跑测试确认通过**

Run: `cd frontend && npx vitest run src/tests/denoise-status.spec.ts`
Expected: PASS（9 个测试：两个 `it.each` 各展开 3 个 + 3 个独立 it）。

- [ ] **Step 5: Commit**

```bash
git add frontend/src/lib/adjustments/denoiseStatus.ts frontend/src/tests/denoise-status.spec.ts
git commit -m "feat(editor): 降噪状态角标纯函数 statusText 与文案/阈值常量"
```

---

### Task 2: `useDenoiseStatus` composable（代次 token + interval）并回写 spec 接口

**Files:**

- Modify: `frontend/src/lib/adjustments/denoiseStatus.ts`
- Modify: `frontend/src/tests/denoise-status.spec.ts`
- Modify: `docs/superpowers/specs/2026-12-14-image-denoise-design.md`（§10.5 接口块）

**Interfaces:**

- Consumes: Task 1 的类型与常量；vue 的 `ref`
- Produces: `useDenoiseStatus(): { status: Ref<DenoiseWaitStatus>; begin(kind: DenoiseWaitKind): number; end(token: number): void; dispose(): void }`。**`begin` 返回代次 token、`end` 只收口最新代次**——这是 spec §12「只有当前代次的 finally 能收口」的落地形式，也是对 spec §10.5 草稿里 `end(): void` 的收紧

- [ ] **Step 1: 写失败测试**

在 `frontend/src/tests/denoise-status.spec.ts` 末尾追加（顶部 import 同步改为 `import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"`，并把 `useDenoiseStatus` 加进 `../lib/adjustments/denoiseStatus` 的命名导入）：

```ts
describe("useDenoiseStatus", () => {
  beforeEach(() => vi.useFakeTimers())
  afterEach(() => vi.useRealTimers())

  it("begin 后 active=true、kind 落地、计时从 0 开始", () => {
    const { status, begin } = useDenoiseStatus()
    begin("fit-reload")
    expect(status.value).toEqual({ active: true, kind: "fit-reload", elapsedMs: 0 })
  })

  it("1s 节拍更新 elapsedMs；end(token) 后清零且 interval 停止", () => {
    const { status, begin, end } = useDenoiseStatus()
    const token = begin("full-tier")
    vi.advanceTimersByTime(3500)
    expect(status.value.active).toBe(true)
    expect(status.value.elapsedMs).toBe(3500)
    end(token)
    expect(status.value).toEqual({ active: false, kind: null, elapsedMs: 0 })
    vi.advanceTimersByTime(5000)
    expect(status.value.elapsedMs).toBe(0)
  })

  it("二次 begin 重置 kind 与计时（代次取代，角标不闪烁）", () => {
    const { status, begin } = useDenoiseStatus()
    begin("fit-reload")
    vi.advanceTimersByTime(3000)
    begin("export-prep")
    expect(status.value).toEqual({ active: true, kind: "export-prep", elapsedMs: 0 })
    vi.advanceTimersByTime(1000)
    expect(status.value.elapsedMs).toBe(1000)
  })

  it("旧代次 end 不收口新角标（代次守卫）", () => {
    const { status, begin, end } = useDenoiseStatus()
    const oldToken = begin("fit-reload")
    begin("full-tier")
    end(oldToken)
    expect(status.value.active).toBe(true)
    expect(status.value.kind).toBe("full-tier")
  })

  it("dispose 清状态且后续节拍不再写入（卸载语义）", () => {
    const { status, begin, dispose } = useDenoiseStatus()
    begin("fit-reload")
    dispose()
    expect(status.value.active).toBe(false)
    vi.advanceTimersByTime(2000)
    expect(status.value.elapsedMs).toBe(0)
  })
})
```

- [ ] **Step 2: 跑测试确认失败**

Run: `cd frontend && npx vitest run src/tests/denoise-status.spec.ts`
Expected: FAIL，`useDenoiseStatus is not a function` / 导入不存在。

- [ ] **Step 3: 实现 composable**

在 `frontend/src/lib/adjustments/denoiseStatus.ts` 顶部加 vue 导入：

```ts
import { ref } from "vue"
```

文件末尾追加：

```ts
/** 计时节拍：整数秒展示；spinner 由 CSS 自转，不依赖该节拍 */
const TICK_MS = 1000

/**
 * 降噪等待状态 composable。
 * - begin() 返回代次 token；end(token) 仅在 token 仍是最新代次时收口，
 *   旧请求先结束不会清掉新角标（对齐 spec §12 代次语义，与视图 sourceLoadToken 同构）
 * - 不在内部注册 onUnmounted：脱离组件的单测可直接调用；视图在自己的
 *   onUnmounted 里显式 dispose()
 * - fake timers 下 Date.now 随 advanceTimersByTime 推进，elapsedMs 为精确差值
 */
export function useDenoiseStatus() {
  const status = ref<DenoiseWaitStatus>({ active: false, kind: null, elapsedMs: 0 })
  let generation = 0
  let timer: number | null = null
  let startedAt = 0

  function clearTimer(): void {
    if (timer !== null) {
      window.clearInterval(timer)
      timer = null
    }
  }

  function begin(kind: DenoiseWaitKind): number {
    generation += 1
    const token = generation
    clearTimer()
    startedAt = Date.now()
    status.value = { active: true, kind, elapsedMs: 0 }
    timer = window.setInterval(() => {
      // 防御：interval 触发前若已被新代次取代，绝不写旧状态
      if (token !== generation) return
      status.value = { active: true, kind, elapsedMs: Date.now() - startedAt }
    }, TICK_MS)
    return token
  }

  function end(token: number): void {
    if (token !== generation) return
    generation += 1
    clearTimer()
    status.value = { active: false, kind: null, elapsedMs: 0 }
  }

  function dispose(): void {
    generation += 1
    clearTimer()
    status.value = { active: false, kind: null, elapsedMs: 0 }
  }

  return { status, begin, end, dispose }
}
```

- [ ] **Step 4: 跑测试确认通过**

Run: `cd frontend && npx vitest run src/tests/denoise-status.spec.ts`
Expected: PASS（Task 1 的 9 个 + Task 2 的 5 个，共 14 个 it）。

- [ ] **Step 5: 回写 spec §10.5 接口签名**

在 `docs/superpowers/specs/2026-12-14-image-denoise-design.md` §10.5 的代码块中，把 composable 接口替换为 token 版（其余文字不动）：

```ts
// composable：封装 1s 节拍 interval 的生命周期
export function useDenoiseStatus(): {
  status: Ref<{ active: boolean; kind: DenoiseWaitKind | null; elapsedMs: number }>
  begin(kind: DenoiseWaitKind): number   // 返回代次 token；重复调用=代次取代：kind/计时重置，角标不闪烁
  end(token: number): void               // 仅最新代次可收口，旧请求的 finally 是空操作
  dispose(): void                        // 卸载清 interval
}
```

- [ ] **Step 6: Commit**

```bash
git add frontend/src/lib/adjustments/denoiseStatus.ts frontend/src/tests/denoise-status.spec.ts docs/superpowers/specs/2026-12-14-image-denoise-design.md
git commit -m "feat(editor): useDenoiseStatus 代次 token 计时 composable，spec 接口同步收紧"
```

---

### Task 3: 视图接入 fit-reload —— 移除 `sourceLoading`、角标模板/spinner/a11y

**Files:**

- Modify: `frontend/src/views/FilterPreviewView.vue`（imports、setup 状态、`reloadSourceImage`、模板角标、CSS、`onUnmounted`）
- Modify: `frontend/src/tests/filter-preview-view.spec.ts`（新增延迟 fetch 助手与角标 describe 的第一个测试）

**Interfaces:**

- Consumes: Task 2 的 `useDenoiseStatus`、`WAIT_BASE_TEXT`、`WAIT_SLOW_TEXT`、`SLOW_HINT_AFTER_MS`；既有 `isDenoiseActive`
- Produces: 视图内 `denoiseWait` 状态与 `denoiseWaitView` computed（Task 4 的 full-tier/export-prep 复用同一实例）

- [ ] **Step 1: 写失败测试（延迟 fetch 助手 + fit-reload 在途断言）**

在 `frontend/src/tests/filter-preview-view.spec.ts` 外层 `describe("FilterPreviewView", ...)` 内、现有 `describe("降噪图源切换")` 块**之后**，新增同级 describe。先在文件内现有 fetch 助手区（`okImageResponse` 附近）确认 `okImageResponse` 可直接复用，然后追加：

```ts
  // ---- 降噪执行状态角标（spec §10.5）：可控延迟的 denoise fetch，让在途中间态可断言 ----
  function deferredDenoiseFetch(initialRelNoise = "0.004") {
    let release: () => void = () => {}
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const fetchFn = vi.fn(async (url: string) => {
      if (url === "/api/luts") {
        return {
          ok: true,
          json: async () => [
            { group: "synthetic", items: [{ slug: "warm", label: "暖色调", sort_order: 0 }] },
          ],
        }
      }
      if (String(url).includes("/cube")) {
        return { ok: true, text: async () => "LUT_3D_SIZE 1\n0.1 0.2 0.3" }
      }
      if (String(url).includes("/denoise")) {
        await gate
        return okImageResponse(initialRelNoise)
      }
      return okImageResponse(null)
    })
    return { fetchFn, release }
  }

  describe("降噪执行状态角标", () => {
    it("fit-reload 在途：spinner+场景文案+秒数递增+8s 慢提示，完成后角标消失", async () => {
      vi.useFakeTimers()
      try {
        const imageUrls: string[] = []
        recordingImage(imageUrls)
        stubUrl()
        const { fetchFn, release } = deferredDenoiseFetch()
        vi.stubGlobal("fetch", fetchFn)
        const w = mount(FilterPreviewView)
        await flushPromises()
        const panel = await openAdjustPanel(w)

        panel.vm.$emit("update:denoise", { ...DENOISE_ON })
        await flushPromises() // 卡在 gate 上：角标应已挂载、旧画面保留

        const badge = w.get('[data-test="source-loading"]')
        expect(badge.attributes("role")).toBe("status")
        expect(badge.find(".fp-spinner").exists()).toBe(true)
        expect(badge.text()).toContain("降噪预览生成中")
        expect(badge.text()).toContain("0s")

        vi.advanceTimersByTime(3000)
        await flushPromises()
        expect(badge.text()).toContain("3s")
        expect(badge.text()).not.toContain("请稍候")

        vi.advanceTimersByTime(5000)
        await flushPromises()
        expect(badge.text()).toContain("8s")
        expect(badge.text()).toContain("请稍候")

        release()
        await flushPromises()
        expect(w.find('[data-test="source-loading"]').exists()).toBe(false)
      } finally {
        // 本文件无全局 afterEach 恢复定时器，必须就地还原（对齐既有直方图测试的 try/finally）
        vi.useRealTimers()
        vi.unstubAllGlobals()
      }
    })
  })
```

- [ ] **Step 2: 跑测试确认失败**

Run: `cd frontend && npx vitest run src/tests/filter-preview-view.spec.ts -t "状态角标"`
Expected: FAIL——在途时找不到 `[data-test="source-loading"]`（旧角标在 fetch 立即 resolve 的测试里转瞬即逝，且无 `.fp-spinner`/role）。

- [ ] **Step 3: 视图接线（imports + 状态 + computed）**

`frontend/src/views/FilterPreviewView.vue` 在现有 denoise 导入（约 288-292 行）之后追加：

```ts
import {
  SLOW_HINT_AFTER_MS,
  WAIT_BASE_TEXT,
  WAIT_SLOW_TEXT,
  useDenoiseStatus,
} from "../lib/adjustments/denoiseStatus"
```

删除 544 行的旧声明（含上方注释，543-544 行）：

```ts
// 降噪图源切换的非阻塞加载态：加载中保留旧画面，仅给角标指示，不挂起交互
const sourceLoading = ref(false)
```

在其原位置放 composable 与展示模型（`ref`/`computed` 均已在文件顶部导入，无需新增 vue 导入）：

```ts
// 降噪执行状态角标：三类等待（适屏换源/100% 档/导出准备）共用一个 composable，
// 仅 isDenoiseActive 时挂载；代次 token 保证旧请求的 finally 不清新角标
const {
  status: denoiseWait,
  begin: beginDenoiseWait,
  end: endDenoiseWait,
  dispose: disposeDenoiseWait,
} = useDenoiseStatus()
/** 模板展示模型：a11y 拆分——秒数 span 加 aria-hidden，SR 只听场景文案与慢提示 */
const denoiseWaitView = computed(() => {
  const kind = denoiseWait.value.kind
  if (!denoiseWait.value.active || !kind) return null
  return {
    base: WAIT_BASE_TEXT[kind],
    seconds: Math.floor(denoiseWait.value.elapsedMs / 1000),
    slow:
      denoiseWait.value.elapsedMs >= SLOW_HINT_AFTER_MS ? WAIT_SLOW_TEXT[kind] : null,
  }
})
```

- [ ] **Step 4: `reloadSourceImage` 接入 begin/end，替换 sourceLoading**

把 `reloadSourceImage`（约 721-750 行）整体替换为：

```ts
async function reloadSourceImage(): Promise<void> {
  // 导出在途：换纹理会缩放 canvas backing、破坏挂起的 exportJpeg 快照，整体拦下；
  // 但 composable 状态已经落地，记账待 finally 复位 downloadingOriginal 后补刷，
  // 否则预览纹理与降噪状态分歧（fit 恢复与 switchToFit 复用的都是 stale lastImg，不会自愈）。
  if (downloadingOriginal.value) {
    sourceRefreshPending = true
    return
  }
  if (!renderer || imageId === null) return
  const token = ++sourceLoadToken
  // 仅降噪激活时挂角标；关闭降噪/全部复位触发的普通图源回载静默
  const waitToken = isDenoiseActive(denoise.value) ? beginDenoiseWait("fit-reload") : null
  try {
    await applySources(token)
  } catch (err) {
    // 卸载或已被更新代次取代：不弹假 alert、不改状态
    if (cancelled || token !== sourceLoadToken) return
    console.warn(err)
    window.alert("降噪图片加载失败，已恢复原图")
    setDenoiseEnabled(false)
    try {
      await applySources(token)
    } catch (recoverErr) {
      if (!cancelled && token === sourceLoadToken) {
        console.warn("source recover failed", recoverErr)
      }
    }
  } finally {
    // end 自带代次守卫：旧代次先完成是空操作，不会清掉新角标；卸载后 dispose 已 bump 代次
    if (waitToken !== null) endDenoiseWait(waitToken)
  }
}
```

- [ ] **Step 5: 模板角标替换（spinner + a11y 拆 span）**

把模板中 143-146 行的旧角标：

```html
        <!-- 降噪图源切换中的非阻塞角标：保留旧画面，不挂起交互 -->
        <div v-if="sourceLoading" class="fp-source-loading" data-test="source-loading">
          降噪图加载中...
        </div>
```

替换为：

```html
        <!-- 降噪执行状态角标：非阻塞，旧画面保留到新纹理落地；真实进度/取消见 spec §2 -->
        <div
          v-if="denoiseWaitView"
          class="fp-source-loading"
          data-test="source-loading"
          role="status"
          aria-live="polite"
        >
          <span class="fp-spinner" aria-hidden="true"></span>
          <span class="fp-status-base">{{ denoiseWaitView.base }}</span>
          <span class="fp-status-seconds" aria-hidden="true">· {{ denoiseWaitView.seconds }}s</span>
          <span v-if="denoiseWaitView.slow" class="fp-status-slow">{{ denoiseWaitView.slow }}</span>
        </div>
```

- [ ] **Step 6: CSS —— 项目第一个 spinner**

把样式区现有的 `.fp-source-loading` 规则（约 1508-1514 行）整体替换为：

```css
/* 降噪执行状态角标：非阻塞，旧画面保留到新纹理落地 */
.fp-source-loading {
  position: absolute; top: 12px; right: 12px; z-index: 10;
  display: flex; align-items: center; gap: 6px;
  padding: 6px 12px; border-radius: 999px;
  background: rgba(59, 130, 246, 0.18); border: 1px solid #3b82f6;
  color: #93c5fd; font-size: 12px; pointer-events: none;
}
.fp-spinner {
  width: 12px; height: 12px; flex: none; border-radius: 50%;
  border: 2px solid rgba(147, 197, 253, 0.35);
  border-top-color: #93c5fd;
  animation: fp-spin 0.8s linear infinite;
}
@keyframes fp-spin {
  to { transform: rotate(360deg); }
}
```

- [ ] **Step 7: 卸载清理**

在现有 `onUnmounted`（约 816-824 行）内、`renderer?.dispose()` 之前加一行：

```ts
onUnmounted(() => {
  cancelled = true
  disposed = true
  disposeDenoiseWait()
  if (histogramTimer !== null) window.clearTimeout(histogramTimer)
  stageResizeObserver?.disconnect()
  stageResizeObserver = null
  renderer?.dispose()
  renderer = null
})
```

- [ ] **Step 8: 确认旧标识符无残留并跑测试**

Run（先人工确认无残留）：`grep -n "sourceLoading" frontend/src/views/FilterPreviewView.vue`
Expected: 无输出。

Run: `cd frontend && npx vitest run src/tests/filter-preview-view.spec.ts`
Expected: 全绿——新角标测试 PASS，既有 1560 行 `source-loading` 不存在断言与全部降噪旧测试仍 PASS（行为差异仅：关闭降噪的回载不再挂角标，符合 spec §10.5 挂载规则）。

- [ ] **Step 9: Commit**

```bash
git add frontend/src/views/FilterPreviewView.vue frontend/src/tests/filter-preview-view.spec.ts
git commit -m "feat(editor): fit-reload 接入统一降噪状态角标（spinner/计时/a11y），移除 sourceLoading"
```

---

### Task 4: full-tier 与 export-prep 接线 + 剩余视图测试

**Files:**

- Modify: `frontend/src/views/FilterPreviewView.vue`（`switchToFull`、`onDownloadOriginal`）
- Modify: `frontend/src/tests/filter-preview-view.spec.ts`（角标 describe 追加 4 个测试）

**Interfaces:**

- Consumes: Task 3 的同一 `useDenoiseStatus` 实例（`beginDenoiseWait`/`endDenoiseWait`）
- Produces: 三类等待全部走统一角标；按钮既有「加载中.../处理中...」文案保留不动

- [ ] **Step 1: 写失败测试（4 个，先全部落盘）**

在 Task 3 新建的 `describe("降噪执行状态角标", ...)` 块内、首个 it 之后追加：

```ts
    it("full-tier：降噪开启切 100% 档挂全尺寸角标，完成后收口", async () => {
      vi.useFakeTimers()
      try {
        const imageUrls: string[] = []
        recordingImage(imageUrls)
        stubUrl()
        vi.stubGlobal("fetch", lutsAwareFetch())
        const w = mount(FilterPreviewView)
        await flushPromises()
        const panel = await openAdjustPanel(w)
        panel.vm.$emit("update:denoise", { ...DENOISE_ON })
        await flushPromises()

        const deferred = deferredDenoiseFetch()
        vi.stubGlobal("fetch", deferred.fetchFn)
        await w.get('[data-test="preview-tier"]').trigger("click")
        await flushPromises()

        const badge = w.get('[data-test="source-loading"]')
        expect(badge.text()).toContain("全尺寸降噪生成中")
        deferred.release()
        await flushPromises()
        expect(w.find('[data-test="source-loading"]').exists()).toBe(false)
      } finally {
        vi.useRealTimers()
        vi.unstubAllGlobals()
      }
    })

    it("export-prep：适屏档降噪导出挂导出准备角标，finally 收口", async () => {
      vi.useFakeTimers()
      try {
        const imageUrls: string[] = []
        recordingImage(imageUrls)
        stubUrl()
        stubBlobArrayBuffer()
        vi.stubGlobal("fetch", lutsAwareFetch())
        const w = mount(FilterPreviewView)
        await flushPromises()
        const panel = await openAdjustPanel(w)
        panel.vm.$emit("update:denoise", { ...DENOISE_ON })
        await flushPromises()

        const deferred = deferredDenoiseFetch()
        vi.stubGlobal("fetch", deferred.fetchFn)
        const dl = w.findAll("button").find((b) => b.text().includes("原尺寸"))!
        await dl.trigger("click")
        await flushPromises()

        const badge = w.get('[data-test="source-loading"]')
        expect(badge.text()).toContain("导出准备：全尺寸降噪生成中")
        deferred.release()
        await flushPromises()
        // 释放后还要走 EXIF 回注（/api/image/1）与导出帧，再 flush 一轮确保 finally 收口
        await flushPromises()
        expect(w.find('[data-test="source-loading"]').exists()).toBe(false)
      } finally {
        vi.useRealTimers()
        vi.unstubAllGlobals()
      }
    })

    it("非降噪等待不挂角标：普通 100% 切换与按住看原图恢复均无 source-loading", async () => {
      const imageUrls: string[] = []
      recordingImage(imageUrls)
      stubUrl()
      const fetchFn = lutsAwareFetch()
      vi.stubGlobal("fetch", fetchFn)
      const w = mount(FilterPreviewView)
      await flushPromises()

      await w.get('[data-test="preview-tier"]').trigger("click")
      await flushPromises()
      expect(w.find('[data-test="source-loading"]').exists()).toBe(false)

      const holdBtn = w.findAll("button").find((b) => b.text().includes("按住看原图"))!
      await holdBtn.trigger("pointerdown")
      await flushPromises()
      await holdBtn.trigger("pointerup")
      await flushPromises()
      expect(w.find('[data-test="source-loading"]').exists()).toBe(false)
      vi.unstubAllGlobals()
    })

    it("降噪失败降级后角标必然收口，不停留在加载态", async () => {
      const imageUrls: string[] = []
      recordingImage(imageUrls)
      stubUrl()
      const fetchFn = customImageFetch((url) =>
        String(url).includes("/denoise")
          ? {
              ok: false,
              status: 500,
              headers: { get: () => null },
              arrayBuffer: async () => new ArrayBuffer(0),
            }
          : okImageResponse(null),
      )
      vi.stubGlobal("fetch", fetchFn)
      const alertSpy = vi.spyOn(window, "alert").mockImplementation(() => {})
      const w = mount(FilterPreviewView)
      await flushPromises()
      const panel = await openAdjustPanel(w)

      panel.vm.$emit("update:denoise", { ...DENOISE_ON })
      await flushPromises()

      expect(alertSpy).toHaveBeenCalledWith("降噪图片加载失败，已恢复原图")
      expect(w.find('[data-test="source-loading"]').exists()).toBe(false)
      alertSpy.mockRestore()
      vi.unstubAllGlobals()
    })
```

- [ ] **Step 2: 跑测试确认失败**

Run: `cd frontend && npx vitest run src/tests/filter-preview-view.spec.ts -t "状态角标"`
Expected: full-tier / export-prep 两个用例 FAIL（在途找不到角标）；另外两个此时应已 PASS（它们断言“不出现”）。

- [ ] **Step 3: `switchToFull` 接入 full-tier**

在 `switchToFull`（约 558-607 行）中，把 `tierLoading.value = true` 一行扩成带角标的开头，并在 finally 收口。改动后的函数首尾如下（中间 fetch/渲染逻辑原样保留）：

```ts
async function switchToFull(): Promise<void> {
  // 导出编码（exportJpeg/toBlob）在途时禁止换纹理：setImage 会缩放 canvas 后备存储，
  // 挂起的 toBlob 可能静默快照到空白/错误分辨率的帧
  if (!renderer || tierLoading.value || downloadingOriginal.value || previewTier.value === "full") return
  if (imageId === null) return
  tierLoading.value = true
  // 仅降噪激活时挂角标；普通 100% 切换静默，按钮“加载中...”作次级信号
  const waitToken = isDenoiseActive(denoise.value) ? beginDenoiseWait("full-tier") : null
  try {
    // ……（此处为既有 fetch → arrayBuffer → loadImage → MP 守卫 → setImage 逻辑，原样不动）……
  } catch (err) {
    // 卸载后挂起回调落到 catch（渲染器已置空）：不再弹伪造的失败提示
    if (!cancelled) window.alert("全尺寸图片加载失败")
    console.warn(err)
  } finally {
    tierLoading.value = false
    if (waitToken !== null) endDenoiseWait(waitToken)
  }
}
```

注意：MP 守卫用户点「取消」时函数在 try 内 `return`，finally 仍会执行，角标正常收口。

- [ ] **Step 4: `onDownloadOriginal` 接入 export-prep**

在 `onDownloadOriginal`（约 1103 行起）中，`downloadingOriginal.value = true` 之后立刻取 token；finally 内在 `downloadingOriginal.value = false` 之后、`sourceRefreshPending` 补刷之前收口（保证补刷触发的新 fit-reload 角标不被本代次 end 误清——代次不同本来也安全，顺序上先收口更直观）：

函数开头改为：

```ts
async function onDownloadOriginal() {
  if (!renderer || imageId === null || downloadingOriginal.value) return
  // HEIC/AVIF 等浏览器不可解码、RAW 之外又无后端兜底的格式：直接不处理
  if (!supportsFullSizeExport(name.value, isRaw)) return
  downloadingOriginal.value = true
  // 仅降噪激活时挂角标；普通导出静默，按钮“处理中...”作次级信号
  const waitToken = isDenoiseActive(denoise.value) ? beginDenoiseWait("export-prep") : null
  try {
    // ……（既有 sourceBytes 分支、EXIF 回注、exportJpeg、triggerDownload 原样不动）……
```

finally 尾部改为：

```ts
    downloadingOriginal.value = false
    if (waitToken !== null) endDenoiseWait(waitToken)
    // 在途被守卫拦下的降噪状态变更：先清标志防重入，再按最新 composable 状态补刷一次图源。
    // 卸载后不补刷——与上方恢复块同一 cancelled/renderer 守卫，不碰已释放的渲染器。
    if (sourceRefreshPending) {
      sourceRefreshPending = false
      if (!cancelled && renderer) void reloadSourceImage()
    }
```

- [ ] **Step 5: 跑视图测试确认通过**

Run: `cd frontend && npx vitest run src/tests/filter-preview-view.spec.ts`
Expected: 全绿（含 5 个状态角标新测试与全部既有测试）。

- [ ] **Step 6: Commit**

```bash
git add frontend/src/views/FilterPreviewView.vue frontend/src/tests/filter-preview-view.spec.ts
git commit -m "feat(editor): 100% 档与导出准备接入统一降噪状态角标，补非降噪/失败收口测试"
```

---

### Task 5: 全量验证

**Files:** 无改动（仅验证；失败则回到对应 Task 修复，不新增提交以外的东西）

- [ ] **Step 1: 前端全量单测**

Run: `cd frontend && npx vitest run`
Expected: 全部套件 PASS（基线 792 个测试 + 本次新增 19 个：denoise-status 14 个、filter-preview-view 5 个；以实际输出为准，零 failure）。

- [ ] **Step 2: 类型检查与构建**

Run: `cd frontend && npm run build`
Expected: `vue-tsc --noEmit` 无错误，vite build 成功产出 `dist/`。

- [ ] **Step 3:  spec 对照自查**

逐条核对 `docs/superpowers/specs/2026-12-14-image-denoise-design.md` §10.5：

- 三类 kind 文案与文案表逐字一致（grep `降噪预览生成中|全尺寸降噪生成中|导出准备` 应只在 `denoiseStatus.ts` 与测试/视图中出现）
- `data-test="source-loading"` 保留、`role="status"` + `aria-live="polite"` 存在、秒数 span 有 `aria-hidden`
- 「按住看原图」路径（`holdLoadOriginal`/`holdRestoreDenoise`）未接入 begin——静默
- `onUnmounted` 调了 `disposeDenoiseWait()`
- 无新增 npm 依赖（`git diff main -- frontend/package.json` 无输出）、无后端文件改动（`git diff main --stat -- backend/` 无输出）

- [ ] **Step 4: 真机冒烟条目交接（不在本计划执行）**

在最终汇报中提示用户 3060 真机冒烟时顺带验证：适屏角标 2s 内消失、全尺寸首次十几秒角标计时递增且 8s 后出慢提示、导出准备角标收口、连续拖滑块角标不闪烁。不写代码、不 push。

---

## Self-Review 记录

- **Spec coverage**：§10.5 模块/文案表/挂载规则/三接入点/呈现与 a11y → Task 1-4 全覆盖；§12 代次与卸载边界 → Task 2 代次 token + Task 3 dispose；§13 三层测试（纯函数/composable/视图）→ Task 1/2/3/4 测试步骤；§2 非目标（无百分比/无取消/无面板双显）→ 无任何对应代码，Global Constraints 明示
- **接口一致性**：`begin(): number` / `end(token)` / `dispose()` 在 Task 2 定义，Task 3/4 消费同名同型；`denoiseWaitView` 的 `base/seconds/slow` 三字段与模板四个 span 一一对应
- **占位符**：Task 3/4 中 `switchToFull`/`onDownloadOriginal` 的“原样不动”段均给了定位锚点（函数名、既有注释），执行者可对照当前文件逐字保留，不属于待填代码
