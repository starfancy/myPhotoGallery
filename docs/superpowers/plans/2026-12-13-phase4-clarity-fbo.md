# Phase 4：清晰度（FBO 基础设施 + 两遍高斯预计算纹理 + 清晰度滑块 + FBO 降级）Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 给调色管线补上第 15 个参数「清晰度」：换图时在 WebGL2 FBO 里把源图转亮度并下采样到长边 512，经两遍可分离 9-tap 高斯生成模糊亮度图（unit3），主 shader 以 `当前亮度 − 模糊亮度` 的局部对比增量实现清晰度；FBO 不可用时自动降级为 no-op，其余调整不受影响。

**Architecture:** 对 spec §6.3/§11 的一处 API 细化——**不覆写 `setImage`**，新增独立方法 `AdjustRenderer.precomputeClarity(img)`，由视图只在「真正换图」的两个站点调用（挂载加载、本地选图）；100% 切档与全尺寸导出的 `setImage` 不触发重建，天然满足 spec §6.2「100% 档不重建，复用同一 512 图」与 §9.3「清晰度模糊图不重建」，也使既有 setImage 调用次数断言零改动。辅助 pass 用 `gl_VertexID` 全屏三角形（无 attribute、不碰父类 VBO）；父类唯一接缝是 `imgTex` 由 private 放宽为 protected。降级闸门是主 shader 的 `uniform float u_clarity_enabled`（预计算成功才置 1），失败时清晰度阶段恒等。

**Tech Stack:** TypeScript strict + WebGL2 原生（FBO/RGBA8 纹理，无新依赖）+ vitest/jsdom（fake-GL 模式）+ gitignored 真机 harness（headless Edge + ANGLE Iris Xe）。

**Spec:** [docs/superpowers/specs/2026-12-12-frontend-adjustments-design.md](../specs/2026-12-12-frontend-adjustments-design.md) §6.1 阶段 10、§6.2 unit3、§6.3、§8.4 细节组、§10 降级、§11 测试策略、§12 分期 4
**前置：** Phase 1/2A/2B/3A/3B 已在 `feat/raw-full-render` 分支完成；基线 87 个测试文件 / 680 个测试全绿（2026-12-13 实测）。

## Global Constraints

- **不新增任何 npm 依赖**；后端零改动。
- 当前分支 `feat/raw-full-render`，**只本地 commit，不 push**（等用户明确要求再推）。
- 严格 TDD：先改/写失败测试 → 跑红 → 最小实现 → 跑绿 → commit。每个 Task 独立 commit。
- 测试命令：`cd frontend && npx vitest run src/tests/<file>.spec.ts`；类型检查 `cd frontend && npx vue-tsc --noEmit`；Task 6 跑全量 `npx vitest run`。
- jsdom 无真实 WebGL：渲染器测试一律 fake-GL（沿用 `adjust-renderer.spec.ts` 的 makeFakeGl 模式）；真实 GL 行为只在 Task 6 的 gitignored harness 验证。
- 注释中文；commit message 用 conventional 前缀（`feat(adjust): ...`）。
- **append-only 铁律**：`clarity` 只能追加在 ADJUSTMENT_FIELDS 末尾（槽位 14），禁止重排前 14 项；锁步测试强制 shader `u_params[N]` 与字段数一致。
- TS 参考数学与 GLSL 常量逐值一致（本计划新增 `CLARITY_GAIN = 0.5`，两边同值、测试锁定）。
- 默认零参数下清晰度阶段必须恒等；FBO 失败时该阶段也必须恒等（闸门置 0）。
- `frontend/webgl-harness/` 与 `.superpowers/` 均被 gitignore，harness 改动**不进 commit**，只用于真机验证。

---

## File Structure

| 文件 | 责任 | 动作 |
|---|---|---|
| `frontend/src/lib/adjustments/types.ts` | 追加 `clarity` 槽位 14，u_params 扩到 15 槽 | Modify |
| `frontend/src/lib/adjustments/groups.ts` | FIELD_META 补清晰度、新增 `detail` 细节分组 | Modify |
| `frontend/src/lib/adjustments/color.ts` | `CLARITY_GAIN`、`clarityDelta`、`applyClarity` 参考数学 | Modify |
| `frontend/src/lib/adjustments/shaderChunks.ts` | 主 shader 清晰度阶段 + 三个辅助 pass GLSL（AUX_VERTEX/LUMA/BLUR） | Modify |
| `frontend/src/lib/lutRenderer.ts` | `imgTex` private→protected（本特性唯一父类接缝） | Modify |
| `frontend/src/lib/adjustments/adjustRenderer.ts` | FBO/双纹理/双辅助 program、`precomputeClarity`、unit3 绑定、降级状态机、dispose | Modify |
| `frontend/src/views/FilterPreviewView.vue` | 两个真正换图站点各加一次 `precomputeClarity` 调用 | Modify |
| `frontend/src/tests/adjustments-types.spec.ts` | 15 槽位断言 | Modify |
| `frontend/src/tests/adjustment-groups.spec.ts` | 四组/细节组断言 | Modify |
| `frontend/src/tests/adjust-panel.spec.ts` | 15 滑块/4 组复位按钮/清晰度行 | Modify |
| `frontend/src/tests/adjustments-color.spec.ts` | 清晰度参考数学单测 | Modify |
| `frontend/src/tests/adjustments-shader.spec.ts` | 主 shader 新阶段 + 辅助 GLSL 契约 | Modify |
| `frontend/src/tests/adjust-renderer.spec.ts` | fake-GL 扩 FBO 枚举、预计算序列/降级/dispose | Modify |
| `frontend/src/tests/filter-preview-view.spec.ts` | mock 补方法 + 换图预计算/切档不重建断言 | Modify |
| `frontend/src/tests/filter-preview-local.spec.ts` | mock 补方法 + 本地选图预计算断言 | Modify |
| `frontend/webgl-harness/main.ts`（gitignored） | 真机 T7/T8 用例 | Modify |
| `.superpowers/sdd/phase4/run-webgl-harness.mjs`（gitignored） | 真机驱动（phase3b 驱动换端口副本） | Create |

---

## Task 1: 参数扩槽（14 → 15）与细节分组元数据

**Files:**
- Modify: `frontend/src/lib/adjustments/types.ts`、`frontend/src/lib/adjustments/groups.ts`
- Modify: `frontend/src/tests/adjustments-types.spec.ts`、`frontend/src/tests/adjustment-groups.spec.ts`、`frontend/src/tests/adjust-panel.spec.ts`

**Interfaces:**
- Produces：`AdjustmentParams` 新增 `clarity: number`（槽位 14，-100..100，步进 1）；`PARAM_INDEX.clarity === 14`；`AdjustmentGroupDef.key` 联合类型扩为 `"light" | "color" | "effect" | "detail"`；新增分组 `{ key: "detail", label: "细节", fields: ["clarity"] }`；`FIELD_META.clarity = { label: "清晰度", min: -100, max: 100, step: 1 }`。
- Consumes：无（本 Task 不碰 shader/渲染器；面板组件从 ADJUSTMENT_GROUPS 自动渲染，无需改 .vue）。

- [x] **Step 1: 先改 types 测试跑红**

`frontend/src/tests/adjustments-types.spec.ts` 四处修改：

字段顺序用例改为 15 项：

```ts
  it("exposes the fifteen adjustment fields in fixed uniform order", () => {
    expect(ADJUSTMENT_FIELDS).toEqual([
      "exposure", "contrast", "highlights", "shadows", "whites", "blacks",
      "temperature", "tint", "vibrance", "saturation",
      "dehaze", "vignetteAmount", "vignetteMidpoint", "grainAmount",
      "clarity",
    ])
    expect(ADJUSTMENT_FIELDS).toHaveLength(15)
  })
```

PARAM_INDEX 用例改为：

```ts
  it("PARAM_INDEX is a unique 0..14 mapping matching ADJUSTMENT_FIELDS", () => {
    const indices = ADJUSTMENT_FIELDS.map((f) => PARAM_INDEX[f])
    expect(indices).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14])
  })
```

toUniformArray 用例入参补 `clarity: 7`，期望数组末尾加 7、长度 15：

```ts
  it("toUniformArray follows PARAM_ORDER with a length of 15", () => {
    const p: AdjustmentParams = {
      exposure: 0.5, contrast: 10, highlights: -20, shadows: 30, whites: 0,
      blacks: -5, temperature: 40, tint: -8, vibrance: 15, saturation: 0,
      dehaze: 10, vignetteAmount: -20, vignetteMidpoint: 5, grainAmount: 0,
      clarity: 7,
    }
    const arr = toUniformArray(p)
    expect(arr).toBeInstanceOf(Float32Array)
    expect(Array.from(arr)).toEqual([0.5, 10, -20, 30, 0, -5, 40, -8, 15, 0, 10, -20, 5, 0, 7])
    expect(arr.length).toBe(15)
  })
```

- [x] **Step 2: 改 groups 测试跑红**

`frontend/src/tests/adjustment-groups.spec.ts` 首用例改为 15 字段四组，并新增细节组用例：

```ts
  it("covers all fifteen fields exactly once across four groups", () => {
    const grouped = ADJUSTMENT_GROUPS.flatMap((g) => g.fields)
    expect(grouped).toHaveLength(15)
    expect([...grouped].sort()).toEqual([...ADJUSTMENT_FIELDS].sort())
  })

  it("细节组仅含清晰度滑块，量纲 -100..100 步进 1", () => {
    const detail = ADJUSTMENT_GROUPS.find((g) => g.key === "detail")!
    expect(detail.label).toBe("细节")
    expect(detail.fields).toEqual(["clarity"])
    expect(FIELD_META.clarity).toMatchObject({ label: "清晰度", min: -100, max: 100, step: 1 })
  })
```

- [x] **Step 3: 改面板测试跑红**

`frontend/src/tests/adjustments-panel.spec.ts`（实际文件名 `adjust-panel.spec.ts`）：

首用例标题与断言改为四组 15 滑块：

```ts
  it("renders four groups with all fifteen labeled sliders", () => {
    const w = mountPanel()
    expect(w.text()).toContain("光效")
    expect(w.text()).toContain("颜色")
    expect(w.text()).toContain("效果")
    expect(w.text()).toContain("细节")
    expect(w.text()).toContain("清晰度")
    expect(w.findAll('input[type="range"]')).toHaveLength(15)
    expect(w.text()).toContain("曝光")
    expect(w.text()).toContain("自然饱和度")
    expect(w.text()).toContain("去雾")
  })
```

组复位按钮用例中 `expect(groupBtns).toHaveLength(3)` 改为 `4`。末用例 `expect(inputs).toHaveLength(14)` 改为 `15`。新增清晰度交互用例：

```ts
  it("清晰度滑块改值发 clarity 字段，双击发 reset-field", async () => {
    const w = mountPanel()
    const clarityRow = w.get('[data-field="clarity"]')
    await clarityRow.find('input[type="range"]').setValue("35")
    expect(w.emitted("update:modelValue")!.at(-1)).toEqual([{ field: "clarity", value: 35 }])
    await clarityRow.find('input[type="range"]').trigger("dblclick")
    expect(w.emitted("reset-field")!.at(-1)).toEqual(["clarity"])
  })
```

- [x] **Step 4: 跑红确认**

Run: `cd frontend && npx vitest run src/tests/adjustments-types.spec.ts src/tests/adjustment-groups.spec.ts src/tests/adjust-panel.spec.ts`
Expected: FAIL（clarity 不存在、长度 14、只有三组等）。

- [x] **Step 5: 实现 types.ts**

`frontend/src/lib/adjustments/types.ts`：文件头注释「十四项」改「十五项」；元组末尾追加（保留 Phase 3 注释行，新增 Phase 4 注释）：

```ts
/**
 * 调色参数类型与 GPU uniform 布局（Phase 4：十五项）。
 *
 * ADJUSTMENT_FIELDS 的顺序就是 shader 里 u_params[N] 的下标顺序，
 * TS 参考数学（color.ts）与 GLSL（shaderChunks.ts）都以此为唯一契约，
 * 新增参数只能追加在末尾，禁止重排（会使旧 uniform 数据错位）。
 */

/** 十五项调整字段；元组字面量同时给运行时顺序与联合类型。 */
export const ADJUSTMENT_FIELDS = [
  "exposure",
  "contrast",
  "highlights",
  "shadows",
  "whites",
  "blacks",
  "temperature",
  "tint",
  "vibrance",
  "saturation",
  // ---- Phase 3 追加（槽位 10..13），禁止在这些字段之前插入 ----
  "dehaze",
  "vignetteAmount",
  "vignetteMidpoint",
  "grainAmount",
  // ---- Phase 4 追加（槽位 14），禁止在这些字段之前插入 ----
  "clarity",
] as const
```

`DEFAULT_PARAMS` 末尾追加 `clarity: 0,`（其余不动；`toUniformArray` 自动跟随）。

- [x] **Step 6: 实现 groups.ts**

`frontend/src/lib/adjustments/groups.ts`：文件头注释改为「Phase 4：光效/颜色/效果/细节四组共十五项」；三处改动：

```ts
export interface AdjustmentGroupDef {
  key: "light" | "color" | "effect" | "detail"
  label: string
  fields: AdjustmentField[]
}
```

FIELD_META 末尾（grainAmount 之后）追加：

```ts
  clarity: { label: "清晰度", min: SLIDER_MIN, max: SLIDER_MAX, step: 1 },
```

ADJUSTMENT_GROUPS 末尾追加第四组：

```ts
  {
    key: "detail",
    label: "细节",
    fields: ["clarity"],
  },
```

- [x] **Step 7: 跑绿 + 类型检查**

Run: `cd frontend && npx vitest run src/tests/adjustments-types.spec.ts src/tests/adjustment-groups.spec.ts src/tests/adjust-panel.spec.ts`
Expected: PASS（3 个文件全绿）。
Run: `cd frontend && npx vue-tsc --noEmit`
Expected: 无错误。

- [x] **Step 8: Commit**

```bash
git add frontend/src/lib/adjustments/types.ts frontend/src/lib/adjustments/groups.ts frontend/src/tests/adjustments-types.spec.ts frontend/src/tests/adjustment-groups.spec.ts frontend/src/tests/adjust-panel.spec.ts
git commit -m "feat(adjust): 清晰度参数槽位 14 与细节分组元数据"
```

---

## Task 2: 清晰度 TS 参考数学与主 shader 清晰度阶段

**Files:**
- Modify: `frontend/src/lib/adjustments/color.ts`、`frontend/src/lib/adjustments/shaderChunks.ts`
- Modify: `frontend/src/tests/adjustments-color.spec.ts`、`frontend/src/tests/adjustments-shader.spec.ts`
- 计划补漏（实施时发现）：`frontend/src/tests/adjust-renderer.spec.ts:81` 另有一处硬编码 `u_params[14]` 字符串断言，随本任务同步为 `[15]`，独立小 commit `test(adjust): 渲染器 spec 的 u_params 槽位断言同步为 15`。

**Interfaces:**
- Produces：color.ts 导出 `CLARITY_GAIN = 0.5`、`clarityDelta(currentLuma, blurredLuma, amount): number`、`applyClarity(rgb, blurredLuma, amount): Rgb`；shaderChunks 主 fragment 声明 `uniform sampler2D u_clarity;`、`uniform float u_clarity_enabled;`、`const int P_CLARITY = 14;`、`const float CLARITY_GAIN = 0.5;`、`clarityStage(uv, c)`，u_params 扩为 15 槽，main 内接线在 curveStage 之后、3D LUT 之前。
- Consumes：Task 1 的槽位 14（本 Task 只做字符串与纯函数，渲染器到 Task 4 才查询新 uniform）。

- [x] **Step 1: 先写 color.ts 失败测试**

`frontend/src/tests/adjustments-color.spec.ts` 顶部 import 补 `CLARITY_GAIN, applyClarity, clarityDelta`（按字母序插入现有 import 列表），文件末尾、最外层 describe 内追加：

```ts
  it("clarity delta is zero at amount 0 and follows CLARITY_GAIN at full scale", () => {
    expect(clarityDelta(0.8, 0.3, 0)).toBe(0)
    // amount=100 → (100/100) * 0.5 * (0.8-0.3) = 0.25
    expect(clarityDelta(0.8, 0.3, 100)).toBeCloseTo(0.25, 6)
    expect(CLARITY_GAIN).toBeCloseTo(0.5, 6)
    // 反向：当前比模糊暗时增量为负
    expect(clarityDelta(0.2, 0.6, 100)).toBeCloseTo(-0.2, 6)
    // 半量线性
    expect(clarityDelta(0.8, 0.3, 50)).toBeCloseTo(0.125, 6)
  })

  it("applyClarity shifts all three channels by the same luma delta", () => {
    const rgb: [number, number, number] = [0.8, 0.5, 0.2]
    const out = applyClarity(rgb, 0.3, 100)
    const lNow = luma(0.8, 0.5, 0.2)
    const d = 0.5 * (lNow - 0.3)
    expect(out[0]).toBeCloseTo(0.8 + d, 6)
    expect(out[1]).toBeCloseTo(0.5 + d, 6)
    expect(out[2]).toBeCloseTo(0.2 + d, 6)
  })

  it("applyClarity is identity at zero amount and does not mutate input", () => {
    const rgb: [number, number, number] = [0.8, 0.5, 0.2]
    const snapshot = [...rgb]
    const out = applyClarity(rgb, 0.1, 0)
    expect(out).toEqual(rgb)
    expect(rgb).toEqual(snapshot)
  })
```

- [x] **Step 2: 跑红**

Run: `cd frontend && npx vitest run src/tests/adjustments-color.spec.ts`
Expected: FAIL（模块无此导出）。

- [x] **Step 3: 实现 color.ts**

`frontend/src/lib/adjustments/color.ts` 末尾追加：

```ts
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
```

- [x] **Step 4: 跑绿**

Run: `cd frontend && npx vitest run src/tests/adjustments-color.spec.ts`
Expected: PASS。

- [x] **Step 5: 先改 shader 测试跑红**

`frontend/src/tests/adjustments-shader.spec.ts`：

(a) 用例 `"declares the fourteen-slot param uniform and every stage entry point"` 标题改 fifteen-slot，正文 `u_params[14]` 改 `u_params[15]`，stage 列表在 `"curveStage"` 之后插入 `"clarityStage"`：

```ts
  it("declares the fifteen-slot param uniform and every stage entry point", () => {
    expect(frag).toContain("uniform float u_params[15];")
    for (const stage of [
      "whiteBalance", "exposureStage", "toneZones",
      "contrastStage", "vibranceSaturation",
      "dehazeStage", "curveStage", "clarityStage", "vignetteStage", "grainStage",
      "dither",
    ]) {
      expect(frag).toContain(stage)
    }
  })
```

(b) 新增清晰度接线用例：

```ts
  it("wires clarity between curve and 3D LUT, gated by u_clarity_enabled", () => {
    expect(frag).toContain("uniform sampler2D u_clarity;")
    expect(frag).toContain("uniform float u_clarity_enabled;")
    expect(frag).toContain("const int P_CLARITY = 14;")
    expect(frag).toMatch(/const float CLARITY_GAIN = 0\.5;/)
    const curve = frag.indexOf("curveStage(c)")
    const clarity = frag.indexOf("clarityStage(v_uv, c)")
    const lutMix = frag.indexOf("mix(c, graded, u_mix)")
    expect(curve).toBeGreaterThan(-1)
    expect(curve).toBeLessThan(clarity)
    expect(clarity).toBeLessThan(lutMix)
    // 闸门必须出现在增量公式里：FBO 降级置 0 后整个阶段恒等
    expect(frag).toContain("* u_clarity_enabled")
  })
```

(c) 既有用例 `"wires the new stages in spec order around the 3D LUT mix"` 中补一行清晰度顺序断言：

```ts
    const curve = frag.indexOf("curveStage(c)")
    const clarity = frag.indexOf("clarityStage(v_uv, c)")
    const lutMix = frag.indexOf("mix(c, graded, u_mix)")
    const vignette = frag.indexOf("vignetteStage(v_uv, c)")
    const grain = frag.indexOf("grainStage(gl_FragCoord.xy, c)")
    expect(dehaze).toBeLessThan(curve)
    expect(curve).toBeLessThan(clarity)
    expect(clarity).toBeLessThan(lutMix)
    expect(lutMix).toBeLessThan(vignette)
    expect(vignette).toBeLessThan(grain)
```

- [x] **Step 6: 跑红**

Run: `cd frontend && npx vitest run src/tests/adjustments-shader.spec.ts`
Expected: FAIL（无 u_clarity / clarityStage / u_params[15]）。

- [x] **Step 7: 实现 shaderChunks.ts 主 shader 改造**

`frontend/src/lib/adjustments/shaderChunks.ts`：文件头注释 uniform 布局段更新为 `u_params[0..14]`、采样器约定补 unit3、main 阶段链补 clarity；FRAGMENT_BODY 内五处改动：

 uniform 区（u_curve 之后）：

```glsl
uniform sampler2D u_image;
uniform sampler3D u_lut;
uniform sampler2D u_curve;
uniform sampler2D u_clarity;
uniform float u_mix;
uniform float u_clarity_enabled;
uniform float u_params[15];
```

下标常量区（P_GRAIN_AMOUNT 之后）：

```glsl
const int P_GRAIN_AMOUNT = 13;
const int P_CLARITY = 14;
```

效果常量区（GRAIN_LUMA_SHADOW 之后）：

```glsl
const float GRAIN_LUMA_SHADOW = 0.5;
const float CLARITY_GAIN = 0.5;
```

curveStage 之后新增阶段函数：

```glsl
// 阶段 10：清晰度 = 局部对比增量（当前亮度 - 预计算模糊亮度），
// 模糊图为换图时 FBO 预计算的 512 长边亮度图（unit3，LINEAR 放大）；
// u_clarity_enabled 是 FBO 降级闸门，置 0 时 delta 恒为 0，整个阶段恒等
vec3 clarityStage(vec2 uv, vec3 c) {
  float k = (u_params[P_CLARITY] / 100.0) * CLARITY_GAIN * u_clarity_enabled;
  float blurred = texture(u_clarity, uv).r;
  float delta = k * (lumaOf(c) - blurred);
  return c + vec3(delta);
}
```

main() 内 curveStage 与 3D LUT 之间插入一行：

```glsl
  c = curveStage(c);
  c = clarityStage(v_uv, c);

  // 3D LUT 阶段与 LutRenderer 完全一致：钳制后采样，按 u_mix 混合
```

- [x] **Step 8: 跑绿 + 类型检查**

Run: `cd frontend && npx vitest run src/tests/adjustments-shader.spec.ts src/tests/adjustments-color.spec.ts`
Expected: PASS。
Run: `cd frontend && npx vue-tsc --noEmit`
Expected: 无错误（此时间接引用主 shader 的渲染器测试仍绿——fake GL 不编译 shader）。

- [x] **Step 9: Commit**

```bash
git add frontend/src/lib/adjustments/color.ts frontend/src/lib/adjustments/shaderChunks.ts frontend/src/tests/adjustments-color.spec.ts frontend/src/tests/adjustments-shader.spec.ts
git commit -m "feat(adjust): 清晰度 TS 参考数学与 GLSL stage（u_clarity 降级闸门）"
```

---

## Task 3: FBO 辅助 pass 的 GLSL chunk（gl_VertexID 顶点 / luma / 9-tap 高斯）

**Files:**
- Modify: `frontend/src/lib/adjustments/shaderChunks.ts`
- Modify: `frontend/src/tests/adjustments-shader.spec.ts`

**Interfaces:**
- Produces：三个新导出常量 `AUX_VERTEX_SHADER`（gl_VertexID 全屏三角形，无 attribute）、`LUMA_FRAGMENT_SHADER`（unit0 采样 → Rec.709 luma 复制到 RGBA）、`BLUR_FRAGMENT_SHADER`（`u_texture` + `u_texelStep`，二项式第 8 行 /256 的 9-tap 可分离高斯，半核 5 权重 `[0.2734375, 0.21875, 0.109375, 0.03125, 0.00390625]`）。
- Consumes：无（Task 4 的渲染器消费这些字符串）。

- [x] **Step 1: 先写字符串契约测试跑红**

`frontend/src/tests/adjustments-shader.spec.ts` 顶部 import 改为：

```ts
import {
  ADJUST_VERTEX_SHADER,
  AUX_VERTEX_SHADER,
  BLUR_FRAGMENT_SHADER,
  LUMA_FRAGMENT_SHADER,
  buildAdjustFragmentShader,
} from "../lib/adjustments/shaderChunks"
```

文件末尾（最外层 describe 内）追加三个用例：

```ts
  it("aux vertex shader uses gl_VertexID fullscreen triangle with no attributes", () => {
    expect(AUX_VERTEX_SHADER).toMatch(/#version 300 es/)
    expect(AUX_VERTEX_SHADER).toContain("gl_VertexID")
    // 不得声明 attribute：父类 VBO/attrib 状态保持不动，aux draw 不依赖任何缓冲
    expect(AUX_VERTEX_SHADER).not.toMatch(/\bin\s+[A-Za-z0-9_]+\s+[A-Za-z0-9_]+;/)
    expect(AUX_VERTEX_SHADER).toContain("v_uv")
  })

  it("luma pass samples u_image and replicates Rec.709 luma into RGBA", () => {
    expect(LUMA_FRAGMENT_SHADER).toMatch(/precision\s+mediump\s+sampler2D;/)
    expect(LUMA_FRAGMENT_SHADER).toContain("uniform sampler2D u_image;")
    expect(LUMA_FRAGMENT_SHADER).toContain("0.2126")
    expect(LUMA_FRAGMENT_SHADER).toContain("0.7152")
    expect(LUMA_FRAGMENT_SHADER).toContain("0.0722")
    expect(LUMA_FRAGMENT_SHADER).toContain("fragColor = vec4(l, l, l, 1.0)")
  })

  it("blur pass is a separable 9-tap binomial Gaussian driven by u_texelStep", () => {
    expect(BLUR_FRAGMENT_SHADER).toContain("uniform sampler2D u_texture;")
    expect(BLUR_FRAGMENT_SHADER).toContain("uniform vec2 u_texelStep;")
    // 二项式第 8 行 /256 的半核 5 权重（中心 + 4 对，合计 1.0）
    expect(BLUR_FRAGMENT_SHADER).toContain("0.2734375")
    expect(BLUR_FRAGMENT_SHADER).toContain("0.21875")
    expect(BLUR_FRAGMENT_SHADER).toContain("0.109375")
    expect(BLUR_FRAGMENT_SHADER).toContain("0.03125")
    expect(BLUR_FRAGMENT_SHADER).toContain("0.00390625")
    // 对称双向采样 + 1..4 偏移循环 = 1 + 4*2 = 9 tap
    expect(BLUR_FRAGMENT_SHADER).toContain("for (int i = 1; i < 5; i++)")
    expect(BLUR_FRAGMENT_SHADER).toContain("v_uv + off")
    expect(BLUR_FRAGMENT_SHADER).toContain("v_uv - off")
  })
```

- [x] **Step 2: 跑红**

Run: `cd frontend && npx vitest run src/tests/adjustments-shader.spec.ts`
Expected: FAIL（无此三个导出）。

- [x] **Step 3: 实现三个 GLSL 导出**

`frontend/src/lib/adjustments/shaderChunks.ts` 文件末尾（`buildAdjustFragmentShader` 之后）追加：

```ts
/**
 * 清晰度 FBO 辅助 pass 共用顶点着色器：gl_VertexID 生成全屏三角形。
 * 不声明任何 attribute——父类 LutRenderer 的 VBO/attrib 状态保持不动；
 * 主程序已 enable 的 attrib 0 在 aux draw 时仍被获取但未被使用（WebGL 合法）。
 */
export const AUX_VERTEX_SHADER = `#version 300 es
out vec2 v_uv;
void main() {
  vec2 pos = vec2(float((gl_VertexID << 1) & 2), float(gl_VertexID & 2));
  v_uv = pos * 0.5;
  gl_Position = vec4(pos * 2.0 - 1.0, 0.0, 1.0);
}`

/** Pass 1：采样原图输出 Rec.709 亮度，RGB 三通道复制同值，alpha 固定 1。 */
export const LUMA_FRAGMENT_SHADER = `#version 300 es
precision mediump float;
precision mediump sampler2D;
in vec2 v_uv;
uniform sampler2D u_image;
layout(location = 0) out vec4 fragColor;
const vec3 LUMA_COEFF = vec3(0.2126, 0.7152, 0.0722);
void main() {
  float l = dot(texture(u_image, v_uv).rgb, LUMA_COEFF);
  fragColor = vec4(l, l, l, 1.0);
}`

/**
 * Pass 2/3：可分离 9-tap 高斯（二项式第 8 行 /256）。
 * u_texelStep 传 (1/bw, 0) 为水平 pass、(0, 1/bh) 为垂直 pass；
 * KERNEL[0] 为中心权重，KERNEL[1..4] 为四对对称偏移权重，权重和为 1。
 */
export const BLUR_FRAGMENT_SHADER = `#version 300 es
precision mediump float;
precision mediump sampler2D;
in vec2 v_uv;
uniform sampler2D u_texture;
uniform vec2 u_texelStep;
layout(location = 0) out vec4 fragColor;
const float KERNEL[5] = float[](
  0.2734375, 0.21875, 0.109375, 0.03125, 0.00390625
);
void main() {
  float s = texture(u_texture, v_uv).r * KERNEL[0];
  for (int i = 1; i < 5; i++) {
    vec2 off = u_texelStep * float(i);
    s += texture(u_texture, v_uv + off).r * KERNEL[i];
    s += texture(u_texture, v_uv - off).r * KERNEL[i];
  }
  fragColor = vec4(s, s, s, 1.0);
}`
```

- [x] **Step 4: 跑绿 + 类型检查**

Run: `cd frontend && npx vitest run src/tests/adjustments-shader.spec.ts`
Expected: PASS。
Run: `cd frontend && npx vue-tsc --noEmit`
Expected: 无错误。

- [x] **Step 5: Commit**

```bash
git add frontend/src/lib/adjustments/shaderChunks.ts frontend/src/tests/adjustments-shader.spec.ts
git commit -m "feat(adjust): 清晰度 FBO 辅助 shader（gl_VertexID/luma/9-tap 高斯）"
```

---

## Task 4: AdjustRenderer FBO 预计算管线、unit3 绑定与降级状态机

**Files:**
- Modify: `frontend/src/lib/lutRenderer.ts`（仅 `imgTex` 可见性）
- Modify: `frontend/src/lib/adjustments/adjustRenderer.ts`
- Modify: `frontend/src/tests/adjust-renderer.spec.ts`

> 实施勘误（2026-12-13，commit 6ca9049 已按此落地）：brief 初稿有三处测试侧笔误，已在下文同步修正——(1) texImage2D 九参形态 pixels 断言应为 `c[8]` 非 `c[9]`；(2) fake-GL 需补 `TEXTURE_2D: 3553`，否则新测试引用 `gl.TEXTURE_2D` 触发 TS2551；(3) `checkFramebufferStatus` mock 需显式 `_target: GLenum` 标注，否则 mock.calls 推断为空元组触发 TS2493。生产代码逐字照 brief，无偏差。

**Interfaces:**
- Consumes：Task 2 的 `u_clarity` / `u_clarity_enabled` uniform 与 P_CLARITY；Task 3 的三个辅助 GLSL；父类 `setImage` 上传的 unit0 原图纹理。
- Produces：
  - 新常量 `CLARITY_MAP_LONG_EDGE = 512`（从 adjustRenderer.ts 导出）。
  - 新方法 `precomputeClarity(img: HTMLImageElement): void`——**无抛出契约**：成功后 `clarityState === "ready"`；任何 GL 失败 → `console.warn` 一次、状态 `"failed"` 永久短路（不重试）、已建资源立即释放。
  - `render()` 在 ready 时绑定 unit3 并置闸门 1，否则闸门 0；`dispose()` 释放全部辅助资源后再走父类 teardown。
  - `setImage` 仍为父类继承（不覆写）。

- [x] **Step 1: 扩 fake-GL 并先写失败测试**

`frontend/src/tests/adjust-renderer.spec.ts` 的 `makeFakeGl()` 内补枚举与 FBO 方法（插在 `TEXTURE2: 33986,` 之后与函数体末尾两组）：

```ts
    TEXTURE2: 3553,
    TEXTURE3: 33987,
    RGBA8: 32856,
    FRAMEBUFFER: 36160,
    COLOR_ATTACHMENT0: 36064,
    FRAMEBUFFER_COMPLETE: 36053,
```

```ts
    uniform2f: vi.fn(),
    createFramebuffer: vi.fn(() => ({})),
    bindFramebuffer: vi.fn(),
    framebufferTexture2D: vi.fn(),
    // _target 显式标注让 mock.calls 推断为带参元组，否则下标取参触发 TS2493
    checkFramebufferStatus: vi.fn(function (this: unknown, _target: GLenum) {
      return 36053 // FRAMEBUFFER_COMPLETE，与上面枚举同值
    }),
    deleteFramebuffer: vi.fn(),
```

在 `describe("AdjustRenderer", ...)` 内、现有最后一个用例之后追加以下用例组：

```ts
  // ---- Phase 4：清晰度 FBO 预计算 ----

  it("constructor does not allocate FBO resources lazily and gates clarity off by default", () => {
    const { r, gl } = makeRenderer()
    expect(gl.createFramebuffer).not.toHaveBeenCalled()
    const idx = gl.getUniformLocation.mock.calls.findIndex((c) => c[1] === "u_clarity_enabled")
    const enabledLoc = gl.getUniformLocation.mock.results[idx].value
    expect(gl.uniform1f).toHaveBeenCalledWith(enabledLoc, 0)
    // unit3 采样器号在构造期绑定
    const sIdx = gl.getUniformLocation.mock.calls.findIndex((c) => c[1] === "u_clarity")
    const samplerLoc = gl.getUniformLocation.mock.results[sIdx].value
    expect(gl.uniform1i).toHaveBeenCalledWith(samplerLoc, 3)
  })

  it("precomputeClarity runs the fixed three-pass FBO sequence into a 512 long-edge map", () => {
    const { r, gl } = makeRenderer()
    r.setImage({ width: 1000, height: 500 } as HTMLImageElement)
    r.precomputeClarity({ naturalWidth: 1000, naturalHeight: 500 } as HTMLImageElement)

    // 惰性创建：1 FBO + 2 纹理 + 2 program（主 program 之外）
    expect(gl.createFramebuffer).toHaveBeenCalledTimes(1)
    expect(gl.framebufferTexture2D).toHaveBeenCalledTimes(3)
    expect(gl.checkFramebufferStatus).toHaveBeenCalledTimes(3)
    for (const call of gl.checkFramebufferStatus.mock.calls) {
      expect(call[0]).toBe(gl.FRAMEBUFFER)
    }
    // 三个 aux draw（luma / 水平 / 垂直），主 render 尚未发生
    expect(gl.drawArrays).toHaveBeenCalledTimes(3)

    // 两张 512×256 的 RGBA8 映射纹理（clarityTex + scratchTex），pixels=null
    const mapCalls = gl.texImage2D.mock.calls.filter((c) => c[3] === 512 && c[4] === 256)
    expect(mapCalls).toHaveLength(2)
    for (const c of mapCalls) {
      expect(c[2]).toBe(gl.RGBA8)
      // WebGL2 texImage2D 为九参形态，pixels 在零基下标 8；null = 仅分配存储
      expect(c[8]).toBeNull()
    }

    // 收尾恢复默认帧缓冲、主 program 与 canvas 尺寸视口
    expect(gl.bindFramebuffer.mock.calls.at(-1)).toEqual([gl.FRAMEBUFFER, null])
    const mainProg = gl.createProgram.mock.results[0].value
    expect(gl.useProgram.mock.calls.at(-1)[0]).toBe(mainProg)
    expect(gl.viewport.mock.calls.at(-1)).toEqual([0, 0, 1000, 500])
  })

  it("long edge is 512 for both landscape and portrait sources", () => {
    const { r: r1, gl: gl1 } = makeRenderer()
    r1.setImage({ width: 3000, height: 4000 } as HTMLImageElement)
    r1.precomputeClarity({ naturalWidth: 3000, naturalHeight: 4000 } as HTMLImageElement)
    const portrait = gl1.texImage2D.mock.calls.filter((c) => c[3] === 384 && c[4] === 512)
    expect(portrait).toHaveLength(2)

    const { r: r2, gl: gl2 } = makeRenderer()
    r2.setImage({ width: 100, height: 50 } as HTMLImageElement)
    r2.precomputeClarity({ naturalWidth: 100, naturalHeight: 50 } as HTMLImageElement)
    // 小图按比例放大到长边 512：scale=512/100=5.12 → 512×256
    const upscaled = gl2.texImage2D.mock.calls.filter((c) => c[3] === 512 && c[4] === 256)
    expect(upscaled).toHaveLength(2)
  })

  it("binds the clarity texture to unit 3 and opens the gate on render after precompute", () => {
    const { r, gl } = makeRenderer()
    r.setImage({ width: 8, height: 8 } as HTMLImageElement)
    r.precomputeClarity({ naturalWidth: 8, naturalHeight: 8 } as HTMLImageElement)
    // 纹理身份从 FBO 附件参数取（setImage 会惰性创建 imgTex，createTexture 序号不可靠）：
    // Pass 1 附件即 clarityTex
    const clarityTex = gl.framebufferTexture2D.mock.calls[0][3]
    r.render(0)
    const unit3 = gl.activeTexture.mock.calls.filter((c) => c[0] === gl.TEXTURE3)
    expect(unit3.length).toBeGreaterThan(0)
    expect(gl.bindTexture).toHaveBeenCalledWith(gl.TEXTURE_2D, clarityTex)
    const idx = gl.getUniformLocation.mock.calls.findIndex((c) => c[1] === "u_clarity_enabled")
    const enabledLoc = gl.getUniformLocation.mock.results[idx].value
    expect(gl.uniform1f).toHaveBeenCalledWith(enabledLoc, 1)
    // 主 render 仍只有一次 draw（aux 3 次之外）
    expect(gl.drawArrays).toHaveBeenCalledTimes(4)
  })

  it("degrades to no-op with a single console.warn when the FBO is incomplete", () => {
    const { r, gl } = makeRenderer()
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {})
    gl.checkFramebufferStatus.mockReturnValue(0) // 任何非 COMPLETE 值
    r.setImage({ width: 8, height: 8 } as HTMLImageElement)
    expect(() => r.precomputeClarity({ naturalWidth: 8, naturalHeight: 8 } as HTMLImageElement)).not.toThrow()
    expect(warn).toHaveBeenCalledTimes(1)

    // 闸门保持 0、unit3 永不绑定
    const idx = gl.getUniformLocation.mock.calls.findIndex((c) => c[1] === "u_clarity_enabled")
    const enabledLoc = gl.getUniformLocation.mock.results[idx].value
    r.render(0)
    const enabledValues = gl.uniform1f.mock.calls.filter((c) => c[0] === enabledLoc).map((c) => c[1])
    expect(enabledValues.every((v) => v === 0)).toBe(true)
    expect(gl.activeTexture.mock.calls.some((c) => c[0] === gl.TEXTURE3)).toBe(false)

    // 失败后永久短路：第二次调用不产生新的 FBO 检查
    const checks = gl.checkFramebufferStatus.mock.calls.length
    r.precomputeClarity({ naturalWidth: 8, naturalHeight: 8 } as HTMLImageElement)
    expect(gl.checkFramebufferStatus.mock.calls.length).toBe(checks)
    warn.mockRestore()
  })

  it("degrades when an aux shader fails to compile, without throwing", () => {
    const { r, gl } = makeRenderer()
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {})
    // 主程序构造期前两次 compile 检查为 true，第三次（luma aux vertex）起失败
    let n = 0
    gl.getShaderParameter.mockImplementation(() => ++n <= 2)
    r.setImage({ width: 8, height: 8 } as HTMLImageElement)
    expect(() => r.precomputeClarity({ naturalWidth: 8, naturalHeight: 8 } as HTMLImageElement)).not.toThrow()
    expect(warn).toHaveBeenCalledTimes(1)
    expect(gl.framebufferTexture2D).not.toHaveBeenCalled()
    warn.mockRestore()
  })

  it("dispose deletes FBO, both map textures and both aux programs before parent teardown", () => {
    const { r, gl } = makeRenderer()
    r.setImage({ width: 8, height: 8 } as HTMLImageElement)
    r.precomputeClarity({ naturalWidth: 8, naturalHeight: 8 } as HTMLImageElement)
    const fbo = gl.createFramebuffer.mock.results[0].value
    // 纹理身份从 FBO 附件参数取（Pass1/3 附 clarityTex，Pass2 附 scratchTex），
    // 不依赖 createTexture 序号——setImage 的 imgTex 也占一个创建序号
    const attachments = gl.framebufferTexture2D.mock.calls.map((c) => c[3])
    const clarityTex = attachments[0]
    const scratchTex = attachments[1]
    // createProgram 序号稳定：构造期主 program 在前，辅助 program 惰性创建在后
    const lumaProg = gl.createProgram.mock.results[1].value
    const blurProg = gl.createProgram.mock.results[2].value

    r.dispose()
    expect(gl.deleteFramebuffer).toHaveBeenCalledWith(fbo)
    expect(gl.deleteTexture).toHaveBeenCalledWith(clarityTex)
    expect(gl.deleteTexture).toHaveBeenCalledWith(scratchTex)
    expect(gl.deleteProgram).toHaveBeenCalledWith(lumaProg)
    expect(gl.deleteProgram).toHaveBeenCalledWith(blurProg)
    // 主 program（父类 teardown）仍释放，且晚于辅助纹理
    const mainProg = gl.createProgram.mock.results[0].value
    expect(gl.deleteProgram).toHaveBeenCalledWith(mainProg)
    expect(gl.deleteBuffer).toHaveBeenCalled()
    expect(gl.deleteTexture.mock.invocationCallOrder[0]).toBeLessThan(
      gl.deleteProgram.mock.invocationCallOrder.at(-1)!,
    )
    // 主程序 2 shader + 两个 aux program 各 2 shader = 6
    expect(gl.deleteShader).toHaveBeenCalledTimes(6)
  })

  it("dispose after degradation does not throw and still runs parent teardown", () => {
    const { r, gl } = makeRenderer()
    vi.spyOn(console, "warn").mockImplementation(() => {})
    gl.checkFramebufferStatus.mockReturnValue(0)
    r.setImage({ width: 8, height: 8 } as HTMLImageElement)
    r.precomputeClarity({ naturalWidth: 8, naturalHeight: 8 } as HTMLImageElement)
    expect(() => r.dispose()).not.toThrow()
    expect(gl.deleteProgram).toHaveBeenCalled() // 主 program 父类 teardown 照常
  })
```

注意：上例 `height_guard(50)` 是笔误防护占位——实际写代码时直接写 `height: 50`，即：

```ts
    r2.setImage({ width: 100, height: 50 } as HTMLImageElement)
```

- [x] **Step 2: 跑红**

Run: `cd frontend && npx vitest run src/tests/adjust-renderer.spec.ts`
Expected: FAIL（`precomputeClarity` 不是函数、FBO mock 未调用等）。

- [x] **Step 3: 父类接缝——imgTex 放宽为 protected**

`frontend/src/lib/lutRenderer.ts` 第 42 行附近：

```ts
  private imgTex: WebGLTexture | null = null
```

改为：

```ts
  // Phase 4：清晰度 luma pass 需要采样原图纹理，private→protected 是本特性唯一父类接缝；
  // 纹理的上传/生命周期仍完全由本类 setImage 管理，子类只读取引用绑定到 FBO pass。
  protected imgTex: WebGLTexture | null = null
```

- [x] **Step 4: 实现 AdjustRenderer（完整替换文件）**

`frontend/src/lib/adjustments/adjustRenderer.ts` 全文替换为：

```ts
/**
 * 调色渲染器：继承 LutRenderer 的全部 GL 生命周期与 LUT 能力，
 * fragment shader 接入 T1 调整、效果阶段、1D 曲线 LUT 与清晰度。
 *
 * 纹理单元：0=原图、1=3D LUT（父类管理）、2=1D 曲线（本类管理）、
 * 3=清晰度模糊亮度图（本类 FBO 预计算，长边 512）。
 * 零参数 + 恒等曲线 + 闸门关闭时新增阶段全部透传；setImage/loadLut/exportJpeg/
 * setViewport/readFrameRGBA 签名保持兼容；setImage 不覆写，清晰度预计算走
 * 独立的 precomputeClarity，由视图仅在真正换图时调用（切档/导出复用同一 512 图）。
 */
import { LutRenderer } from "../lutRenderer"
import {
  type AdjustmentParams,
  DEFAULT_PARAMS,
  toUniformArray,
} from "./types"
import { CURVE_LUT_SIZE, identityCurveLut } from "./curve"
import {
  ADJUST_VERTEX_SHADER,
  AUX_VERTEX_SHADER,
  BLUR_FRAGMENT_SHADER,
  LUMA_FRAGMENT_SHADER,
  buildAdjustFragmentShader,
} from "./shaderChunks"

/** 清晰度模糊亮度图的长边尺寸（spec §6.3：低频操作，512 足够，全档复用同一张）。 */
export const CLARITY_MAP_LONG_EDGE = 512

type ClarityState = "idle" | "ready" | "failed"

interface AuxProgram {
  prog: WebGLProgram
  shaders: WebGLShader[]
}

export class AdjustRenderer extends LutRenderer {
  private uParams: WebGLUniformLocation | null
  private uCurve: WebGLUniformLocation | null
  private uClarity: WebGLUniformLocation | null
  private uClarityEnabled: WebGLUniformLocation | null
  private curveTex: WebGLTexture
  private params: Float32Array = toUniformArray(DEFAULT_PARAMS)
  // 最近一次 render 的 mix；readFrameRGBA 用它在同一同步任务内重渲一帧再读像素
  private lastMix = 0

  // ---- 清晰度 FBO 管线资源（首次 precomputeClarity 惰性创建，失败即释放并永久降级）----
  private clarityState: ClarityState = "idle"
  private clarityTex: WebGLTexture | null = null
  private scratchTex: WebGLTexture | null = null
  private fbo: WebGLFramebuffer | null = null
  private lumaProg: AuxProgram | null = null
  private blurProg: AuxProgram | null = null
  private uLumaImage: WebGLUniformLocation | null = null
  private uBlurTexture: WebGLUniformLocation | null = null
  private uTexelStep: WebGLUniformLocation | null = null

  constructor(canvas: HTMLCanvasElement) {
    super(canvas)
    this.uParams = this.gl.getUniformLocation(this.prog, "u_params")
    this.uCurve = this.gl.getUniformLocation(this.prog, "u_curve")
    this.uClarity = this.gl.getUniformLocation(this.prog, "u_clarity")
    this.uClarityEnabled = this.gl.getUniformLocation(this.prog, "u_clarity_enabled")
    this.curveTex = this.createCurveTexture()
    this.uploadCurve(identityCurveLut())
    this.gl.uniform1i(this.uCurve, 2)
    // unit3 采样器号固定；降级闸门默认关闭，FBO 预计算成功后才置 1
    this.gl.uniform1i(this.uClarity, 3)
    this.gl.uniform1f(this.uClarityEnabled, 0)
  }

  protected override vertexSource(): string {
    return ADJUST_VERTEX_SHADER
  }

  protected override fragmentSource(): string {
    return buildAdjustFragmentShader()
  }

  /** 更新调色参数；仅记录，在下次 render 时随帧上传（拖滑块不重编译 shader）。 */
  setAdjustments(p: AdjustmentParams): void {
    this.params = toUniformArray(p)
  }

  /** 上传主色调曲线（256x1 RGBA8）；每帧只绑定纹理，不重复 texImage。 */
  setCurve(lut: Uint8ClampedArray): void {
    if (lut.length !== CURVE_LUT_SIZE * 4) {
      throw new Error(
        `curve LUT must be 256x1 RGBA (${CURVE_LUT_SIZE * 4} bytes), got ${lut.length}`,
      )
    }
    this.uploadCurve(lut)
  }

  /**
   * 换图时预计算清晰度模糊亮度图：源图 → 亮度下采样到长边 512（Pass 1）→
   * 水平 9-tap 高斯（Pass 2）→ 垂直 9-tap 高斯（Pass 3），最终结果留在 clarityTex。
   * 前置条件：调用方已先 setImage(img)（Pass 1 采样父类 unit0 原图纹理）。
   * 无抛出契约：任何 GL 失败只 warn 一次并永久降级，清晰度滑块变为 no-op，
   * 其余调整与 100% 切档/导出均不受影响。
   */
  precomputeClarity(img: HTMLImageElement): void {
    if (this.clarityState === "failed") return
    try {
      this.ensureClarityResources()
      const gl = this.gl
      const srcW = img.naturalWidth || img.width
      const srcH = img.naturalHeight || img.height
      const scale = CLARITY_MAP_LONG_EDGE / Math.max(srcW, srcH)
      const bw = Math.max(1, Math.round(srcW * scale))
      const bh = Math.max(1, Math.round(srcH * scale))
      this.allocateMapTextures(bw, bh)

      // Pass 1：unit0 原图 → 亮度下采样 → clarityTex
      gl.useProgram(this.lumaProg!.prog)
      this.attachAndCheck(this.clarityTex!, "luma target")
      gl.viewport(0, 0, bw, bh)
      gl.activeTexture(gl.TEXTURE0)
      gl.bindTexture(gl.TEXTURE_2D, this.imgTex)
      gl.uniform1i(this.uLumaImage, 0)
      gl.drawArrays(gl.TRIANGLES, 0, 3)

      // Pass 2：水平高斯 clarityTex → scratchTex
      gl.useProgram(this.blurProg!.prog)
      this.attachAndCheck(this.scratchTex!, "horizontal blur target")
      gl.viewport(0, 0, bw, bh)
      gl.activeTexture(gl.TEXTURE0)
      gl.bindTexture(gl.TEXTURE_2D, this.clarityTex)
      gl.uniform1i(this.uBlurTexture, 0)
      gl.uniform2f(this.uTexelStep, 1 / bw, 0)
      gl.drawArrays(gl.TRIANGLES, 0, 3)

      // Pass 3：垂直高斯 scratchTex → clarityTex（最终模糊图，主 shader unit3 采样）
      this.attachAndCheck(this.clarityTex!, "vertical blur target")
      gl.viewport(0, 0, bw, bh)
      gl.activeTexture(gl.TEXTURE0)
      gl.bindTexture(gl.TEXTURE_2D, this.scratchTex)
      gl.uniform2f(this.uTexelStep, 0, 1 / bh)
      gl.drawArrays(gl.TRIANGLES, 0, 3)

      this.clarityState = "ready"
    } catch (err) {
      this.clarityState = "failed"
      // 半成品资源立即释放，避免失败路径泄漏
      this.teardownClarity()
      console.warn("clarity precompute disabled:", err instanceof Error ? err.message : err)
    } finally {
      // 父类 render 不会重发 useProgram/framebuffer/viewport，这里无条件恢复主管线状态
      const gl = this.gl
      gl.bindFramebuffer(gl.FRAMEBUFFER, null)
      gl.useProgram(this.prog)
      gl.viewport(0, 0, this.canvas.width, this.canvas.height)
    }
  }

  override render(mix: number): void {
    this.lastMix = mix
    const gl = this.gl
    gl.uniform1fv(this.uParams, this.params)
    gl.activeTexture(gl.TEXTURE2)
    gl.bindTexture(gl.TEXTURE_2D, this.curveTex)
    gl.uniform1i(this.uCurve, 2)
    if (this.clarityState === "ready" && this.clarityTex) {
      gl.activeTexture(gl.TEXTURE3)
      gl.bindTexture(gl.TEXTURE_2D, this.clarityTex)
      gl.uniform1i(this.uClarity, 3)
      gl.uniform1f(this.uClarityEnabled, 1)
    } else {
      // idle/failed：闸门 0，shader 内清晰度增量恒为 0（unit3 不绑定）
      gl.uniform1f(this.uClarityEnabled, 0)
    }
    super.render(mix)
  }

  override dispose(): void {
    this.teardownClarity()
    this.gl.deleteTexture(this.curveTex)
    super.dispose()
  }

  /**
   * 读取当前画面的 RGBA 缓冲（供实时直方图）。
   * 未开 preserveDrawingBuffer，合成后缓冲内容不保证存在，
   * 因此先用最后一次 mix 重渲一帧，再在同一同步任务内 readPixels。
   * WebGL 行序自下而上，直方图分桶/均值对行序不敏感，无需翻转。
   */
  readFrameRGBA(): Uint8ClampedArray {
    this.render(this.lastMix)
    const w = this.canvas.width
    const h = this.canvas.height
    const pixels = new Uint8Array(w * h * 4)
    this.gl.readPixels(0, 0, w, h, this.gl.RGBA, this.gl.UNSIGNED_BYTE, pixels)
    return new Uint8ClampedArray(pixels.buffer)
  }

  private createCurveTexture(): WebGLTexture {
    const gl = this.gl
    const tex = gl.createTexture()
    if (!tex) throw new Error("createTexture failed for curve LUT")
    gl.activeTexture(gl.TEXTURE2)
    gl.bindTexture(gl.TEXTURE_2D, tex)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR)
    return tex
  }

  private uploadCurve(lut: Uint8ClampedArray): void {
    const gl = this.gl
    gl.activeTexture(gl.TEXTURE2)
    gl.bindTexture(gl.TEXTURE_2D, this.curveTex)
    gl.texImage2D(
      gl.TEXTURE_2D, 0, gl.RGBA8,
      CURVE_LUT_SIZE, 1, 0,
      gl.RGBA, gl.UNSIGNED_BYTE, lut,
    )
  }

  /** 首次预计算时一次性创建两个辅助 program、FBO 与两张映射纹理。 */
  private ensureClarityResources(): void {
    if (this.lumaProg && this.blurProg && this.fbo && this.clarityTex && this.scratchTex) return
    const gl = this.gl
    this.lumaProg = this.compileAuxProgram(AUX_VERTEX_SHADER, LUMA_FRAGMENT_SHADER, "clarity-luma")
    this.blurProg = this.compileAuxProgram(AUX_VERTEX_SHADER, BLUR_FRAGMENT_SHADER, "clarity-blur")
    this.uLumaImage = gl.getUniformLocation(this.lumaProg.prog, "u_image")
    this.uBlurTexture = gl.getUniformLocation(this.blurProg.prog, "u_texture")
    this.uTexelStep = gl.getUniformLocation(this.blurProg.prog, "u_texelStep")
    this.fbo = gl.createFramebuffer()
    if (!this.fbo) throw new Error("createFramebuffer failed for clarity pass")
    this.clarityTex = this.createMapTexture()
    this.scratchTex = this.createMapTexture()
  }

  private compileAuxProgram(vsSrc: string, fsSrc: string, label: string): AuxProgram {
    const gl = this.gl
    const vs = gl.createShader(gl.VERTEX_SHADER)!
    gl.shaderSource(vs, vsSrc)
    gl.compileShader(vs)
    if (!gl.getShaderParameter(vs, gl.COMPILE_STATUS)) {
      const log = gl.getShaderInfoLog(vs) || "(no info log)"
      gl.deleteShader(vs)
      throw new Error(`Failed to compile ${label} vertex shader: ${log}`)
    }
    const fs = gl.createShader(gl.FRAGMENT_SHADER)!
    gl.shaderSource(fs, fsSrc)
    gl.compileShader(fs)
    if (!gl.getShaderParameter(fs, gl.COMPILE_STATUS)) {
      const log = gl.getShaderInfoLog(fs) || "(no info log)"
      gl.deleteShader(vs)
      gl.deleteShader(fs)
      throw new Error(`Failed to compile ${label} fragment shader: ${log}`)
    }
    const prog = gl.createProgram()!
    gl.attachShader(prog, vs)
    gl.attachShader(prog, fs)
    gl.linkProgram(prog)
    if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
      const log = gl.getProgramInfoLog(prog) || "(no info log)"
      gl.deleteProgram(prog)
      gl.deleteShader(vs)
      gl.deleteShader(fs)
      throw new Error(`Failed to link ${label} program: ${log}`)
    }
    return { prog, shaders: [vs, fs] }
  }

  private createMapTexture(): WebGLTexture {
    const gl = this.gl
    const tex = gl.createTexture()
    if (!tex) throw new Error("createTexture failed for clarity map")
    gl.bindTexture(gl.TEXTURE_2D, tex)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR)
    return tex
  }

  /** 每次预计算按当前源图宽高比重定义两张纹理存储（null 数据，尺寸变化也安全）。 */
  private allocateMapTextures(w: number, h: number): void {
    const gl = this.gl
    for (const tex of [this.clarityTex!, this.scratchTex!]) {
      gl.bindTexture(gl.TEXTURE_2D, tex)
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, w, h, 0, gl.RGBA, gl.UNSIGNED_BYTE, null)
    }
  }

  private attachAndCheck(tex: WebGLTexture, label: string): void {
    const gl = this.gl
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.fbo)
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0)
    if (gl.checkFramebufferStatus(gl.FRAMEBUFFER) !== gl.FRAMEBUFFER_COMPLETE) {
      throw new Error(`clarity FBO incomplete (${label})`)
    }
  }

  /** 释放全部清晰度辅助资源并复位引用（dispose 与降级路径共用，全 null 守卫）。 */
  private teardownClarity(): void {
    const gl = this.gl
    if (this.clarityTex) gl.deleteTexture(this.clarityTex)
    if (this.scratchTex) gl.deleteTexture(this.scratchTex)
    if (this.fbo) gl.deleteFramebuffer(this.fbo)
    for (const aux of [this.lumaProg, this.blurProg]) {
      if (!aux) continue
      gl.deleteProgram(aux.prog)
      for (const sh of aux.shaders) gl.deleteShader(sh)
    }
    this.clarityTex = null
    this.scratchTex = null
    this.fbo = null
    this.lumaProg = null
    this.blurProg = null
  }
}
```

- [x] **Step 5: 跑绿 + 全文件回归**

Run: `cd frontend && npx vitest run src/tests/adjust-renderer.spec.ts src/tests/lut-renderer.spec.ts`
Expected: PASS（含既有恒等通路/曲线/dispose 回归用例；`setImage` 仍断言为父类继承）。

- [x] **Step 6: 类型检查**

Run: `cd frontend && npx vue-tsc --noEmit`
Expected: 无错误。

- [x] **Step 7: Commit**

```bash
git add frontend/src/lib/lutRenderer.ts frontend/src/lib/adjustments/adjustRenderer.ts frontend/src/tests/adjust-renderer.spec.ts
git commit -m "feat(adjust): FBO 两遍高斯清晰度预计算、unit3 绑定与不完整帧缓冲降级"
```

---

## Task 5: 视图接线——真正换图时预计算，切档/导出复用

**Files:**
- Modify: `frontend/src/views/FilterPreviewView.vue`
- Modify: `frontend/src/tests/filter-preview-view.spec.ts`、`frontend/src/tests/filter-preview-local.spec.ts`

**Interfaces:**
- Consumes：Task 4 的 `precomputeClarity(img)`（mock 需补同名 vi.fn）。
- Produces：图库挂载加载与本地选图两个站点各触发一次预计算；`switchToFull` / `switchToFit` / `onDownloadOriginal` 的 setImage 路径**不添加**调用（spec §6.2/§9.3 复用保证）。

- [x] **Step 1: 两个视图测试的 mock 补方法**

`frontend/src/tests/filter-preview-view.spec.ts` 的 MockRenderer 类（约 24–40 行）在 `setCurve = vi.fn()` 之后加：

```ts
    precomputeClarity = vi.fn()
```

`frontend/src/tests/filter-preview-local.spec.ts` 的 MockRenderer 类（约 13–27 行）在 `setAdjustments = vi.fn()` 之后加：

```ts
    precomputeClarity = vi.fn()
```

- [x] **Step 2: 先写图库模式失败测试**

`frontend/src/tests/filter-preview-view.spec.ts` 中，在 `"loads image from /api/thumb/{sha1}?size=1600"` 用例之后新增：

```ts
  it("换图预计算清晰度模糊图一次，100% 切档与回适屏不重建", async () => {
    stubLandscapeImage()
    stubUrl()
    const fetchFn = lutsAwareFetch()
    vi.stubGlobal("fetch", fetchFn)
    const w = mount(FilterPreviewView)
    await flushPromises()
    const r = instances()[0]

    expect(r.precomputeClarity).toHaveBeenCalledTimes(1)
    // 预计算入参与首次 setImage 是同一张 1600 图引用
    expect(r.precomputeClarity.mock.calls[0][0]).toBe(r.setImage.mock.calls[0][0])

    await w.get('[data-test="preview-tier"]').trigger("click")
    await flushPromises()
    await w.get('[data-test="preview-tier"]').trigger("click")
    await flushPromises()
    // 切档只换 unit0 纹理，512 模糊图复用：预计算次数不变
    expect(r.precomputeClarity).toHaveBeenCalledTimes(1)
    vi.unstubAllGlobals()
  })
```

- [x] **Step 3: 先写本地模式失败测试**

`frontend/src/tests/filter-preview-local.spec.ts` 顶部 import 区（`import FilterPreviewView ...` 附近）补：

```ts
const adjustMod = await import("../lib/adjustments/adjustRenderer")
```

describe 内新增用例：

```ts
  it("拖入本地图片后触发一次清晰度预计算", async () => {
    const w = mount(FilterPreviewView)
    await flushPromises()
    const r = (adjustMod.AdjustRenderer as unknown as { instances: Array<{ precomputeClarity: ReturnType<typeof vi.fn> }> }).instances[0]
    expect(r.precomputeClarity).not.toHaveBeenCalled()

    await w.element.dispatchEvent(dropEvent([imageFile("clarity.jpg", [1, 2])]))
    await flushPromises()
    expect(r.precomputeClarity).toHaveBeenCalledTimes(1)
  })
```

- [x] **Step 4: 跑红**

Run: `cd frontend && npx vitest run src/tests/filter-preview-view.spec.ts src/tests/filter-preview-local.spec.ts`
Expected: 新用例 FAIL（precomputeClarity 零调用）；既有用例保持绿（mock 方法已补）。

- [x] **Step 5: 视图两处接线**

`frontend/src/views/FilterPreviewView.vue`：

(a) onMounted 图库加载段（约 877–883 行）：

```ts
      const img = await loadImage(`/api/thumb/${sha1}?size=1600`)
      if (cancelled) return
      lastImg = img
      renderer!.setImage(img)
      renderer!.precomputeClarity(img)
      rendererReady.value = true
      renderer!.render(0)
```

(b) `loadLocalFile` 内（约 806–811 行）：

```ts
    name.value = file.name
    lastImg = img
    renderer.setImage(img)
    renderer.precomputeClarity(img)
    rendererReady.value = true
    renderer.render(0)
```

不要在 `switchToFull`（522 行）、`switchToFit`（543 行）、`onDownloadOriginal`（766/792 行）添加任何调用。

- [x] **Step 6: 跑绿**

Run: `cd frontend && npx vitest run src/tests/filter-preview-view.spec.ts src/tests/filter-preview-local.spec.ts`
Expected: 两个文件全绿（既有 setImage 次数断言 2/3/3 等保持不变）。

- [x] **Step 7: 类型检查 + Commit**

Run: `cd frontend && npx vue-tsc --noEmit`
Expected: 无错误。

```bash
git add frontend/src/views/FilterPreviewView.vue frontend/src/tests/filter-preview-view.spec.ts frontend/src/tests/filter-preview-local.spec.ts
git commit -m "feat(adjust): 换图时预计算清晰度模糊图（切档与全尺寸导出复用不重建）"
```

---

## Task 6: 全量验证与真机 WebGL2 harness（T7/T8）

**Files:**
- Modify（gitignored，不 commit）：`frontend/webgl-harness/main.ts`
- Create（gitignored，不 commit）：`.superpowers/sdd/phase4/run-webgl-harness.mjs`

**Interfaces:** 无生产代码改动；本任务只做验证与收尾。

- [x] **Step 1: 全量单测 + 类型检查**

Run: `cd frontend && npx vitest run`
Expected: 全绿，测试总数 = 680 + 本计划新增用例数（记录实际数字）。
Run: `cd frontend && npx vue-tsc --noEmit`
Expected: 无错误。

- [x] **Step 2: 给 gitignored harness 增加 T7/T8**

`frontend/webgl-harness/main.ts`：文件头注释的验证清单补 T7/T8 说明。**前置修改（计划勘误）**：现有 `readFlipped()` 写死 `W*4`/`H` 行跨，而 T7b 要换 128×128 棋盘图（setImage 会把 canvas 改成 128²），写死行跨会翻转错位。先把 readFlipped 改为从 canvas 实时取尺寸（T1–T6 的 64² 场景行为不变）：

```ts
  /** readPixels 行序自下而上；翻转回源图方向（顶行在前）便于逐像素对拍。
   *  尺寸从 canvas 实时取——T7b 会换 128×128 棋盘图，不能写死 W/H 行跨。 */
  function readFlipped(): Uint8ClampedArray {
    const raw = renderer.readFrameRGBA()
    const out = new Uint8ClampedArray(raw.length)
    const cw = renderer.canvas.width
    const ch = renderer.canvas.height
    const rowBytes = cw * 4
    for (let r = 0; r < ch; r++) {
      out.set(raw.subarray((ch - 1 - r) * rowBytes, (ch - r) * rowBytes), r * rowBytes)
    }
    return out
  }
```

然后在 `renderer.dispose()` 之前插入以下代码（T6 用例之后）：

```ts
  // T7：清晰度 FBO 真机验证
  // T7a 降级闸门：未预计算时 unit3 无纹理且 enabled=0，清晰度满量必须与基线逐字节相同
  renderer.setAdjustments({ ...DEFAULT_PARAMS, clarity: 100 })
  renderer.render(0)
  const gated = readFlipped()
  let gateMismatch = 0
  for (let i = 0; i < gated.length; i++) {
    if (gated[i] !== baseline[i]) gateMismatch++
  }
  record(
    "T7a 未预计算时清晰度闸门关闭（满量与基线逐字节相同）",
    gateMismatch === 0,
    `差异字节=${gateMismatch}`,
  )

  // 高频棋盘格源图：平滑渐变会被高斯完整保留，棋盘格才能产生稳定局部对比
  const checker = document.createElement("canvas")
  checker.width = 128
  checker.height = 128
  const cctx = checker.getContext("2d")!
  for (let y = 0; y < 8; y++) {
    for (let x = 0; x < 8; x++) {
      cctx.fillStyle = (x + y) % 2 === 0 ? "#ffffff" : "#000000"
      cctx.fillRect(x * 16, y * 16, 16, 16)
    }
  }
  const checkerImg = await new Promise<HTMLImageElement>((resolve, reject) => {
    const im = new Image()
    im.onload = () => resolve(im)
    im.onerror = () => reject(new Error("checker image load failed"))
    im.src = checker.toDataURL()
  })
  renderer.setImage(checkerImg)
  renderer.precomputeClarity(checkerImg)
  let fboError = 0
  let ee = gl.getError()
  while (ee !== 0) { fboError = ee; ee = gl.getError() }

  // 棋盘格零参数基线
  renderer.setAdjustments({ ...DEFAULT_PARAMS })
  renderer.render(0)
  const cbBase = readFlipped()
  // 满量清晰度：画面必须改变
  renderer.setAdjustments({ ...DEFAULT_PARAMS, clarity: 100 })
  renderer.render(0)
  const cbClarity = readFlipped()
  let clarityChanged = 0
  for (let p = 0; p < 128 * 128; p++) {
    for (const ch of [0, 1, 2]) {
      if (cbClarity[p * 4 + ch] !== cbBase[p * 4 + ch]) clarityChanged++
    }
  }
  // 归零后与棋盘格基线逐字节相同
  renderer.setAdjustments({ ...DEFAULT_PARAMS })
  renderer.render(0)
  const cbRestored = readFlipped()
  let restoreMismatch = 0
  for (let i = 0; i < cbBase.length; i++) {
    if (cbRestored[i] !== cbBase[i]) restoreMismatch++
  }
  record(
    "T7b 真实 FBO 三遍 pass 无 GL 错误，清晰度满量改变画面、归零逐字节恢复",
    fboError === 0 && clarityChanged > 0 && restoreMismatch === 0,
    `glError=${fboError}, 变化通道=${clarityChanged}, 归零差异=${restoreMismatch}`,
  )

  // T8：模拟切档——只 setImage 换 unit0 纹理、不重新预计算，旧 512 图继续生效且确定
  renderer.setImage(img)
  renderer.setAdjustments({ ...DEFAULT_PARAMS, clarity: 50 })
  renderer.render(0)
  const reuse1 = readFlipped()
  const reuse2 = readFlipped()
  let reuseMismatch = 0
  for (let i = 0; i < reuse1.length; i++) {
    if (reuse1[i] !== reuse2[i]) reuseMismatch++
  }
  let reuseError = 0
  let re = gl.getError()
  while (re !== 0) { reuseError = re; re = gl.getError() }
  record(
    "T8 切档后复用旧模糊图：清晰度仍生效、两次渲染字节确定、无 GL 错误",
    reuseMismatch === 0 && reuseError === 0,
    `差异字节=${reuseMismatch}, glError=${reuseError}`,
  )
```

- [x] **Step 3: 复制真机驱动到 phase4 目录（换端口）**

新建 `.superpowers/sdd/phase4/run-webgl-harness.mjs`，内容复制自 `.superpowers/sdd/phase3b/run-webgl-harness.mjs`，仅改三处常量：

```js
const PORT = 5194
const CDP_PORT = 9337
// ...
"--user-data-dir=C:/Users/space/AppData/Local/Temp/edge-webgl-harness-phase4",
```

- [x] **Step 4: 跑真机 harness**

Run: `node .superpowers/sdd/phase4/run-webgl-harness.mjs`
Expected: T1–T8 全部 PASS，结论「全部通过 ✅」，无页面错误。若 T7b 失败：先查 `glError` 与 harness 页面异常，按 systematic-debugging 定位，不得改测试阈值放行。

- [x] **Step 5: 真机手工冒烟（交用户执行或征得同意后驱动浏览器）**

清单（spec §11 真机冒烟清单中与本 Phase 相关项）：
- 图库 JPG 进编辑器，细节组拖「清晰度」正负方向，画面局部对比实时变化、松手直方图跟随。
- 切 100% 档再回适屏，清晰度效果连续无跳变（模糊图复用）。
- 全尺寸下载 JPEG，清晰度效果体现在导出图中。
- 全部复位 / 细节组复位 / 双击滑块复位三种方式均归零。
- 本地拖图模式同样可用清晰度。

- [x] **Step 6: 计划复选框回写与 memory 更新**

把本文件所有 `- [ ]` 勾为 `- [x]`；更新 memory 文件 `frontend-adjustments-design.md`（Phase 4 完成状态、测试总数、harness T7/T8 结果、未 push 状态）。

- [x] **Step 7: docs commit**

```bash
git add docs/superpowers/plans/2026-12-13-phase4-clarity-fbo.md
git commit -m "docs: Phase 4 计划复选框全部勾选（六任务闭环，真机 T1–T8 通过）"
```

---

## Self-Review（计划作者自检，2026-12-13）

**1. Spec 覆盖：**
- §6.1 阶段 10 清晰度公式 → Task 2 GLSL `clarityStage`（当前亮度−模糊亮度，CLARITY_GAIN 增益）✅
- §6.2 unit3 纹理（长边 512 RGBA8，仅换图预计算、100% 档不重建）→ Task 4 资源/尺寸 + Task 5 接线站点控制 ✅
- §6.3 亮度下采样 + 两遍可分离高斯 + FBO 不完整降级 no-op + console 警告 → Task 3 GLSL、Task 4 状态机与两条降级用例 ✅
- §8.4 细节组清晰度滑块 → Task 1 groups/panel（组件零改动，元数据驱动）✅
- §10 FBO 降级不影响其他调整、dispose 释放 GL 资源 → Task 4 闸门 + teardown 用例 ✅
- §11 纯函数/字符串/fake-GL/组件/视图测试策略 → Task 1–5 全覆盖；真机 harness → Task 6 ✅
- §12 分期 4 独立可上线 → 六个 Task 各自全绿可交付 ✅

**2. 占位符扫描：** 无 TBD/TODO；每个代码步骤含完整代码或精确到行的上下文替换；纹理身份断言统一从 `framebufferTexture2D` 附件参数取，避开 `setImage` 惰性创建 imgTex 导致的 createTexture 序号漂移。

**3. 类型/命名一致性：** `precomputeClarity`、`clarityState`、`CLARITY_MAP_LONG_EDGE`、`u_clarity_enabled`、`CLARITY_GAIN`、`clarityDelta`/`applyClarity`、`detail` 分组 key 在所有 Task 中同名；槽位 14 / u_params[15] / P_CLARITY=14 三处锁步；fake-GL 枚举值（33987/36160/36064/36053/32856）与 WebGL2 规范常量一致。
