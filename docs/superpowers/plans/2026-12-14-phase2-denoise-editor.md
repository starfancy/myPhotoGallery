# Phase 2：降噪前端编辑器接入 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 把 Phase 1 的 `/denoise` 端点接进 FilterPreviewView 编辑器：调整面板"细节"组新增降噪开关/方式/强度，开启后用后端降噪 JPEG 替换调整管线的**输入图源**，现有 15 项调整 shader、曲线、裁剪、导出链路零改动；适屏(1600)/100%(full) 两档与全尺寸导出复用同一图源切换。

**Architecture:** 降噪状态独立于 15 槽 shader 滑块（它换图源而非 uniform）。新增纯函数模块 `lib/adjustments/denoise.ts` 承载类型/强度量化/URL 构造；`useAdjustments` 增 `denoise` ref 并纳入 dirty/复位；AdjustPanel"细节"组加降噪区块；FilterPreviewView 把所有 `loadImage → setImage` 的图源选择收口到一个 helper，按 `denoise.enabled` 在原 URL 与 `/denoise` URL 间切换。滑块 `input` 只改 state、松手 `change` 才请求后端。

**Tech Stack:** Vue 3 `<script setup>` + TypeScript strict + vitest/jsdom（**零新依赖**，后端零改动）。

**Spec:** [docs/superpowers/specs/2026-12-14-image-denoise-design.md](../specs/2026-12-14-image-denoise-design.md) §10–§12、§13、§14 第 2 期
**前置：** Phase 1（`/denoise` 端点、`app.state.denoiser`）已完成；前端调整 Phase 1–5（740 测试基线）已在主干。

## Global Constraints

- **不新增任何 npm 依赖**；后端零改动。
- 严格 TDD；`cd frontend && npx vitest run src/tests/<file>.spec.ts`；类型检查 `npx vue-tsc --noEmit`；末任务跑全量 `npx vitest run`。
- 所有用户可见文案中文；commit 用 conventional 前缀（`feat(editor):`），**只本地 commit，不 push**。
- jsdom 无真实 WebGL/Image：组件测试 mock AdjustRenderer 与 `loadImage`（沿用 filter-preview-view.spec.ts 的模块 mock）。
- 不允许删测试迁就实现；filter-preview-view/local、adjust-panel、use-adjustments 既有套件须随接线同步更新且全绿。
- 降噪不得进入 `ADJUSTMENT_FIELDS`/u_params 槽位（那是 shader 契约，禁止重排）；它是独立的图源状态。

---

## File Structure

| 文件 | 责任 | 动作 |
|---|---|---|
| `frontend/src/lib/adjustments/denoise.ts` | DenoiseState 类型、强度量化、denoise URL、active 判定（纯函数） | Create |
| `frontend/src/tests/adjustment-denoise.spec.ts` | 纯函数单测 | Create |
| `frontend/src/lib/adjustments/editorUrls.ts` | 增 `denoiseImageUrl()` | Modify |
| `frontend/src/lib/adjustments/useAdjustments.ts` | 增 `denoise` 状态、dirty/复位联动 | Modify |
| `frontend/src/tests/use-adjustments.spec.ts` | 降噪状态测试 | Modify |
| `frontend/src/components/editor/AdjustPanel.vue` | "细节"组降噪区块（开关/方式/强度/提示） | Modify |
| `frontend/src/tests/adjust-panel.spec.ts` | 降噪区块组件测试 | Modify |
| `frontend/src/views/FilterPreviewView.vue` | 图源选择收口、两档/导出接入、松手防抖与加载态 | Modify |
| `frontend/src/tests/filter-preview-view.spec.ts` | 图源切换/防抖/回归测试 | Modify |
| `frontend/src/tests/filter-preview-local.spec.ts` | 本地模式不显示降噪、不发请求 | Modify |

---

## Task 1: `denoise.ts` 纯函数与 `denoiseImageUrl`

**Files:**
- Create: `frontend/src/lib/adjustments/denoise.ts`
- Modify: `frontend/src/lib/adjustments/editorUrls.ts`
- Test: `frontend/src/tests/adjustment-denoise.spec.ts`

**Interfaces:**
- Consumes: 无
- Produces:
  - `DenoiseStrategy = "chroma" | "nafnet"`、`interface DenoiseState { enabled; strategy; strength }`
  - `DENOISE_STRENGTH_STEPS = [0,.25,.5,.75,1]`、`DEFAULT_DENOISE_STRENGTH=0.5`
  - `createDefaultDenoise()`、`quantizeStrength(raw): number`（吸附 5 档）、`isDenoiseActive(d): boolean`
  - `editorUrls.denoiseImageUrl(imageId, strategy, strength, size: "1600"|"full"): string`

- [ ] **Step 1: 写失败测试**

创建 `src/tests/adjustment-denoise.spec.ts`：

```ts
import {
  DEFAULT_DENOISE_STRENGTH,
  DENOISE_STRENGTH_STEPS,
  createDefaultDenoise,
  isDenoiseActive,
  quantizeStrength,
} from "../lib/adjustments/denoise"
import { denoiseImageUrl } from "../lib/adjustments/editorUrls"

describe("denoise pure helpers", () => {
  it("default state is disabled, chroma, strength 0.5", () => {
    const d = createDefaultDenoise()
    expect(d).toEqual({ enabled: false, strategy: "chroma", strength: 0.5 })
    expect(DEFAULT_DENOISE_STRENGTH).toBe(0.5)
  })

  it("quantizeStrength snaps to nearest of five steps and clamps", () => {
    expect(quantizeStrength(0)).toBe(0)
    expect(quantizeStrength(1)).toBe(1)
    expect(quantizeStrength(0.6)).toBe(0.5)
    expect(quantizeStrength(0.13)).toBe(0.25)
    expect(quantizeStrength(-2)).toBe(0)
    expect(quantizeStrength(9)).toBe(1)
    for (const s of [0.1, 0.3, 0.55, 0.9]) {
      expect(DENOISE_STRENGTH_STEPS).toContain(quantizeStrength(s))
    }
  })

  it("isDenoiseActive only when enabled with positive strength", () => {
    expect(isDenoiseActive({ enabled: true, strategy: "chroma", strength: 0.5 })).toBe(true)
    expect(isDenoiseActive({ enabled: false, strategy: "chroma", strength: 0.5 })).toBe(false)
    expect(isDenoiseActive({ enabled: true, strategy: "chroma", strength: 0 })).toBe(false)
  })

  it("builds denoise endpoint URL with all params", () => {
    expect(denoiseImageUrl(7, "chroma", 0.5, "1600"))
      .toBe("/api/image/7/denoise?strategy=chroma&strength=0.5&size=1600")
    expect(denoiseImageUrl(7, "chroma", 1, "full"))
      .toBe("/api/image/7/denoise?strategy=chroma&strength=1&size=full")
  })
})
```

- [ ] **Step 2: 跑红**

Run: `cd frontend && npx vitest run src/tests/adjustment-denoise.spec.ts`
Expected: FAIL（模块不存在）

- [ ] **Step 3: 实现**

创建 `src/lib/adjustments/denoise.ts`：

```ts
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
  let best = DENOISE_STRENGTH_STEPS[0]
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
```

在 `editorUrls.ts` 追加（不改现有 `fullSizeImageUrl`/`supportsFullSizeExport`）：

```ts
import type { DenoiseStrategy } from "./denoise"

/** 后端参数化降噪图源；size=1600 适屏、full 全尺寸。 */
export function denoiseImageUrl(
  imageId: number,
  strategy: DenoiseStrategy,
  strength: number,
  size: "1600" | "full",
): string {
  return `/api/image/${imageId}/denoise?strategy=${strategy}&strength=${strength}&size=${size}`
}
```

- [ ] **Step 4: 跑绿**

Run: `cd frontend && npx vitest run src/tests/adjustment-denoise.spec.ts`
Expected: 4 个测试全 PASS

- [ ] **Step 5: Commit**

```bash
git add frontend/src/lib/adjustments/denoise.ts frontend/src/lib/adjustments/editorUrls.ts frontend/src/tests/adjustment-denoise.spec.ts
git commit -m "feat(editor): 降噪纯函数模块与 denoiseImageUrl 图源构造"
```

---

## Task 2: `useAdjustments` 降噪状态与复位联动

**Files:**
- Modify: `frontend/src/lib/adjustments/useAdjustments.ts`
- Test: `frontend/src/tests/use-adjustments.spec.ts`

**Interfaces:**
- Produces: composable 增 `denoise: Ref<DenoiseState>`、`setDenoiseEnabled`、`setDenoiseStrength`（内部量化）、`resetDenoise`；`dirty` 纳入 `denoise.enabled`；`resetAll` 连带复位降噪。

- [ ] **Step 1: 追加失败测试**（use-adjustments.spec.ts）

```ts
it("denoise 默认关闭且不影响 dirty，开启后 dirty=true", () => {
  const a = useAdjustments()
  expect(a.denoise.value.enabled).toBe(false)
  expect(a.dirty.value).toBe(false)
  a.setDenoiseEnabled(true)
  expect(a.denoise.value.enabled).toBe(true)
  expect(a.dirty.value).toBe(true)
})

it("setDenoiseStrength 量化到 5 档", () => {
  const a = useAdjustments()
  a.setDenoiseStrength(0.62)
  expect(a.denoise.value.strength).toBe(0.5)
  a.setDenoiseStrength(0.9)
  expect(a.denoise.value.strength).toBe(1)
})

it("resetAll 与 resetDenoise 都能复位降噪状态", () => {
  const a = useAdjustments()
  a.setDenoiseEnabled(true)
  a.setDenoiseStrength(1)
  a.resetDenoise()
  expect(a.denoise.value).toEqual(createDefaultDenoise())
  a.setDenoiseEnabled(true)
  a.resetAll()
  expect(a.denoise.value.enabled).toBe(false)
})
```

- [ ] **Step 2: 跑红**：`npx vitest run src/tests/use-adjustments.spec.ts`（`setDenoiseEnabled is not a function`）

- [ ] **Step 3: 实现**

`useAdjustments.ts` 顶部 import：

```ts
import {
  createDefaultDenoise,
  quantizeStrength,
  type DenoiseState,
} from "./denoise"
```

composable 内（与 params/curves/geometry 并列）：

```ts
  const denoise = ref<DenoiseState>(createDefaultDenoise())
```

`dirty` 计算追加一项：

```ts
  const dirty = computed(
    () =>
      ADJUSTMENT_FIELDS.some((f) => params.value[f] !== 0) ||
      !isDefaultCurveSet(curves.value) ||
      !isDefaultGeometry(geometry.value) ||
      denoise.value.enabled,
  )
```

新增方法并在 return 暴露：

```ts
  function setDenoiseEnabled(enabled: boolean): void {
    denoise.value = { ...denoise.value, enabled }
  }
  function setDenoiseStrength(raw: number): void {
    denoise.value = { ...denoise.value, strength: quantizeStrength(raw) }
  }
  function resetDenoise(): void {
    denoise.value = createDefaultDenoise()
  }
```

`resetAll` 末尾追加 `denoise.value = createDefaultDenoise()`。

- [ ] **Step 4: 跑绿**：`npx vitest run src/tests/use-adjustments.spec.ts`

- [ ] **Step 5: Commit**

```bash
git add frontend/src/lib/adjustments/useAdjustments.ts frontend/src/tests/use-adjustments.spec.ts
git commit -m "feat(editor): useAdjustments 接入降噪状态并纳入 dirty/复位"
```

---

## Task 3: AdjustPanel"细节"组降噪区块

**Files:**
- Modify: `frontend/src/components/editor/AdjustPanel.vue`
- Test: `frontend/src/tests/adjust-panel.spec.ts`

**Interfaces:**
- Consumes: `denoise: DenoiseState`、`availableStrategies: string[]`（默认 `["chroma"]`）、`relNoiseHint: boolean`（relNoise 低于阈值）；emits `update:denoise`（或 v-model 风格 props/emit，沿用该组件既有 props 约定）
- Produces: 细节组下方降噪区块——开关、方式选择（nafnet 仅在 available 时渲染）、强度滑块（开关关时禁用）、低噪声提示文案

- [ ] **Step 1: 追加失败测试**（adjust-panel.spec.ts，mock 父级传入 denoise）

```ts
it("降噪开关关闭时强度滑块禁用", () => {
  const wrapper = mountPanel({ denoise: createDefaultDenoise() })
  const strength = wrapper.find("[data-testid=denoise-strength]")
  expect(strength.attributes("disabled")).toBeDefined()
})

it("打开开关后启用强度滑块并发出更新", async () => {
  const wrapper = mountPanel({ denoise: createDefaultDenoise() })
  await wrapper.find("[data-testid=denoise-toggle]").setValue(true)
  expect(wrapper.emitted("update:denoise")?.[0]).toBeTruthy()
  expect(wrapper.find("[data-testid=denoise-strength]").attributes("disabled")).toBeUndefined()
})

it("nafnet 方式仅在 availableStrategies 含 nafnet 时出现", () => {
  const w1 = mountPanel({ denoise: createDefaultDenoise(), strategies: ["chroma"] })
  expect(w1.text()).not.toContain("深度平滑")
  const w2 = mountPanel({ denoise: createDefaultDenoise(), strategies: ["chroma", "nafnet"] })
  expect(w2.text()).toContain("深度平滑")
})

it("relNoise 提示在低噪声图上显示", () => {
  const wrapper = mountPanel({ denoise: createDefaultDenoise(), relNoiseHint: true })
  expect(wrapper.text()).toContain("噪声很低")
})
```

（`mountPanel` 测试 helper 在实施期按该 spec 现有 mount 方式封装，传入新 props。）

- [ ] **Step 2: 跑红**：`npx vitest run src/tests/adjust-panel.spec.ts`

- [ ] **Step 3: 实现 AdjustPanel 区块**

在"细节"组（clarity）渲染之后追加降噪区块（不进 `ADJUSTMENT_GROUPS` 数据结构，独立模板块）：

```vue
<div class="denoise-block" data-testid="denoise-block">
  <label class="denoise-toggle">
    <input type="checkbox" data-testid="denoise-toggle"
           :checked="denoise.enabled"
           @change="onToggle(($event.target as HTMLInputElement).checked)" />
    <span>AI 降噪</span>
  </label>

  <select v-if="denoise.enabled" data-testid="denoise-strategy"
          :value="denoise.strategy" @change="onStrategy(...)">
    <option value="chroma">色度分离（推荐）</option>
    <option v-if="availableStrategies.includes('nafnet')" value="nafnet">深度平滑</option>
  </select>

  <input type="range" min="0" max="100" data-testid="denoise-strength"
         :disabled="!denoise.enabled"
         :value="Math.round(denoise.strength * 100)"
         @input="onStrengthInput(($event.target as HTMLInputElement).valueAsNumber / 100)"
         @change="onStrengthCommit(($event.target as HTMLInputElement).valueAsNumber / 100)" />

  <p v-if="relNoiseHint" class="denoise-hint">该图噪声很低，通常无需降噪</p>
</div>
```

要点：
- props 增 `denoise: DenoiseState`、`availableStrategies?: string[]`（默认 `["chroma"]`）、`relNoiseHint?: boolean`；emits `update:denoise`、`denoise-strength-commit`（松手事件，供视图层触发后端请求）
- `@input` 只 `update:denoise`（量化由 composable 的 setDenoiseStrength 完成）；`@change` 额外发 `denoise-strength-commit`，视图层只在 commit 时重载图源
- 双击强度滑块复位到默认 0.5（沿用面板既有双击复位交互）

- [ ] **Step 4: 跑绿 + 类型检查**

Run: `npx vitest run src/tests/adjust-panel.spec.ts && npx vue-tsc --noEmit`

- [ ] **Step 5: Commit**

```bash
git add frontend/src/components/editor/AdjustPanel.vue frontend/src/tests/adjust-panel.spec.ts
git commit -m "feat(editor): 细节组新增 AI 降噪开关/方式/强度区块与低噪声提示"
```

---

## Task 4: FilterPreviewView 图源切换接线（两档 + 导出 + 防抖）

**Files:**
- Modify: `frontend/src/views/FilterPreviewView.vue`
- Test: `frontend/src/tests/filter-preview-view.spec.ts`、`filter-preview-local.spec.ts`

**Interfaces:**
- Consumes: Task 1–3 的 `isDenoiseActive`、`denoiseImageUrl`、composable `denoise` 状态、`denoise-strength-commit` 事件
- 现状图源接入点（实施时以当前行号为准）：
  - 适屏 1600：`loadImage('/api/thumb/${sha1}?size=1600')` → `renderer.setImage`
  - 全尺寸/导出：`fetch(fullSizeImageUrl(imageId, isRaw))` → `loadImage` → `setImage`（约 539/886/943 行）

- [ ] **Step 1: 收口图源选择——先加纯 helper 与测试**

在 FilterPreviewView 的 `<script setup>` 内（或抽到 `editorUrls.ts` 并补单测，推荐后者以便纯测）增加：

```ts
// editorUrls.ts 追加
export function editorSourceUrl(opts: {
  imageId: number
  isRaw: boolean
  denoise: DenoiseState | null
  size: "1600" | "full"
  thumb1600Url: string   // 非降噪时适屏 fallback（/api/thumb/..?size=1600）
}): string {
  if (isDenoiseActive(opts.denoise)) {
    return denoiseImageUrl(opts.imageId, opts.denoise!.strategy, opts.denoise!.strength, opts.size)
  }
  if (opts.size === "full") return fullSizeImageUrl(opts.imageId, opts.isRaw)
  return opts.thumb1600Url
}
```

在 adjustment-denoise.spec.ts 补三条断言：降噪关 + 1600 → thumb URL；降噪关 + full → fullSizeImageUrl；降噪开（两 size）→ denoise URL。先跑红再实现。

- [ ] **Step 2: 替换三处图源获取**

把 FilterPreviewView 中适屏与全尺寸的 URL 计算统一改为 `editorSourceUrl(...)`：
- 适屏初始化/换图：`thumb1600Url=/api/thumb/${sha1}?size=1600`，`size:"1600"`
- 100% 档切换、全尺寸导出：`size:"full"`
- 保持 `loadImage → renderer.setImage` 的其余流程（含 exportFrame backing 重放、contain 盒重算）不变，只换 URL 来源

- [ ] **Step 3: 松手触发与加载态**

- 监听 AdjustPanel 的 `denoise-strength-commit` 与开关 `update:denoise`（enabled 变化立即触发）：调用一个新的 `reloadSourceImage()`，内部按当前 `denoise` 与档位取 `editorSourceUrl` 并走现有 `loadImage/setImage`
- `@input` 拖动期间不发请求（Task 3 已只发 update，不发 commit）
- 请求进行中设 `sourceLoading=true`：保留旧画面 + 非阻塞加载指示（沿用现有换图 spinner 模式），完成后替换；失败 alert 并把 `denoise.enabled` 回退为 false、图源切回原始 URL（与 spec §12 降级一致）
- 「按住看原图」：按下期间临时以 `denoise=null` 计算图源（或复用现有绕过调整的机制，扩展为同时绕过降噪），松开恢复

- [ ] **Step 4: 本地模式适配**

`?local=1` 本地拖图无后端 `/denoise`：
- 不渲染降噪区块（传 `availableStrategies=[]` 或显式 `local` prop 隐藏）
- `editorSourceUrl` 在本地模式永不走 denoise 分支；filter-preview-local.spec.ts 增加断言：开启状态也不会产生 `/api/image/.../denoise` 请求

- [ ] **Step 5: 写/改测试**

filter-preview-view.spec.ts（mock loadImage 记录 URL）：
- 降噪关闭：适屏用 thumb URL、full 用原 URL（**回归保护**，与现状逐字相等）
- 开启降噪（strength=0.5）：适屏请求含 `/denoise?...&size=1600`；切 100% 请求 `size=full`
- 强度 `input` 事件不触发 loadImage；`change`(commit) 触发且仅一次
- 切换 strength 产生不同 URL；关闭降噪后 URL 回到原始
- 加载失败：回退 enabled=false 且图源还原
- filter-preview-local.spec.ts：本地模式无 denoise 请求、无降噪区块

- [ ] **Step 6: 跑绿**

Run: `npx vitest run src/tests/filter-preview-view.spec.ts src/tests/filter-preview-local.spec.ts`

- [ ] **Step 7: Commit**

```bash
git add frontend/src/views/FilterPreviewView.vue frontend/src/lib/adjustments/editorUrls.ts \
        frontend/src/tests/filter-preview-view.spec.ts frontend/src/tests/filter-preview-local.spec.ts \
        frontend/src/tests/adjustment-denoise.spec.ts
git commit -m "feat(editor): 降噪接入图源切换，适屏/100%/导出复用，松手防抖与失败回退"
```

---

## Task 5: 全量回归与类型检查

- [ ] **Step 1: 前端全量测试**

Run: `cd frontend && npx vitest run`
Expected: 全套件全绿（在 740 基线上新增 adjustment-denoise 等用例；记录新总数）

- [ ] **Step 2: 类型检查**

Run: `cd frontend && npx vue-tsc --noEmit`
Expected: 无类型错误

- [ ] **Step 3: 后端回归确认（接线未改后端，防误伤）**

Run: `python -m pytest backend/tests`
Expected: 全绿（Phase 1 基线）

- [ ] **Step 4: 最终 commit（若有遗留修正）**

```bash
git commit -m "test(editor): 降噪前端接入全量回归通过" --allow-empty
```

---

## 验收（人工真机冒烟，3060 主机）

1. 高 ISO 样品（原型 3/4/5 同类）：编辑器开启降噪，适屏松手后 1–2s 内换上图源、天空彩噪消失且细节保留；拖动滑块过程中不发请求，松手才刷新
2. 100% 档与全尺寸导出：走 `size=full` 降噪变体，导出 JPEG 保留 EXIF（injectExif 回注）、调整/曲线/裁剪仍正确叠加在降噪图上
3. 干净图：出现"噪声很低"提示；强制开启仍可用；关闭降噪后图源与调整立即恢复
4. 强度 5 档切换各自命中不同缓存 URL，二次切换零等待（immutable 缓存）；失败场景自动回退原图
5. 本地拖图模式（`?local=1`）：无降噪入口、无 `/denoise` 网络请求
6. `npx vitest run` 与 `vue-tsc --noEmit` 全绿；后端 `pytest` 全绿

## 自检备注（计划作者已核对）

- spec §10 状态/图源/面板/导出、§11 数据流、§12 降级、§13 前端测试矩阵、§14 第 2 期范围均有对应 Task
- 降噪不进 u_params 槽位，shader 与现有 740 测试的恒等性契约不受影响；不调用降噪新 API 时 `editorSourceUrl` 与现有 URL 逐字相等（回归保护）
- NAFNet 入口通过 `availableStrategies` 条件渲染，v1 后端只返回 `["chroma"]`，前端无需为未交付功能写死开关
- 适屏/full 双尺寸与 Phase 1 端点 `size` 参数一一对应；缓存键含策略/强度/尺寸，连续调强度不会污染彼此缓存
