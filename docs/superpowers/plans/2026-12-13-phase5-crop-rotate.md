# Phase 5：裁剪旋转（UV 变换纯函数 + CropOverlay + 导出尺寸适配）Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [x]`) syntax for tracking.

**Goal:** 给调色管线补上 spec §6.4 的几何能力：90° 步进旋转（0/90/180/270）与归一化裁剪矩形合为 shader 最前段的 UV 仿射变换（不重传纹理），预览与全尺寸导出走同一变换；裁剪开启时 canvas backing 按裁剪后像素尺寸分配；新增 DOM 裁剪覆盖层 CropOverlay（九宫格、8 手柄、拖框、旋转、复位）。

**Architecture:** 几何状态（rotation + crop）独立于 15 槽 `u_params`，走两个新 uniform（`u_uv_m` vec4 + `u_uv_o` vec2）承载仿射 `srcUv = m·v_uv + o`，系数由纯函数模块 `geometry.ts` 的四种旋转系数表生成；TS 参考 `sourceUvGl` 经「显示坐标→源坐标」反演路径独立实现，与系数表在网格点上对拍锁死。渲染器覆写 `setImage`：父类上传后记录源像素尺寸并按 `outputPixelSize` 重设 canvas/viewport；`setGeometry` 立即做同样的尺寸适配，保证切档/导出恢复路径（均经 setImage）自动重放几何。裁剪框为 `.fp-canvas-wrap` 内绝对定位 DOM，所有拖拽先经 `displayToSource` 映到源图归一化空间再改 crop，旋转 90/270 的轴交换由纯函数统一吸收。清晰度模糊纹理在源 UV 空间生成，故主 shader 的 `clarityStage` 改采 `srcUv`（默认几何下 srcUv==v_uv，零行为变化）。

**Tech Stack:** TypeScript strict + WebGL2 原生（无新依赖）+ vitest/jsdom（纯函数与 fake-GL）+ @vue/test-utils（组件）+ gitignored 真机 harness（headless Edge + ANGLE Iris Xe）。

**Spec:** [docs/superpowers/specs/2026-12-12-frontend-adjustments-design.md](../specs/2026-12-12-frontend-adjustments-design.md) §6.1 阶段 1/12、§6.4 裁剪与旋转、§7 模块表（geometry 纯函数/CropOverlay）、§8.4 几何组、§9.5 裁剪导出像素尺寸、§11 测试策略（UV 纯函数四角映射/四种旋转/裁剪后归一化、裁剪导出 canvas 尺寸、CropOverlay 组件测试）、§12 分期 5
**前置：** Phase 1/2A/2B/3A/3B/4 已在 `feat/raw-full-render` 分支完成；基线 87 个测试文件 / **701 个测试全绿**（2026-12-13 实测）。

## Global Constraints

- **不新增任何 npm 依赖**；后端零改动。
- 当前分支 `feat/raw-full-render`，**只本地 commit，不 push**（等用户明确要求再推）。
- 严格 TDD：先改/写失败测试 → 跑红 → 最小实现 → 跑绿 → commit。每个 Task 独立 commit。
- 测试命令：`cd frontend && npx vitest run src/tests/<file>.spec.ts`；类型检查 `cd frontend && npx vue-tsc --noEmit`；Task 7 跑全量 `npx vitest run`。
- jsdom 无真实 WebGL：渲染器测试一律 fake-GL（沿用 `adjust-renderer.spec.ts` 的 makeFakeGl 模式）；真实 GL 行为只在 Task 7 的 gitignored harness 验证。
- 注释中文；commit message 用 conventional 前缀（`feat(adjust): ...`）。
- **u_params 15 槽冻结**：本 phase 不碰 `ADJUSTMENT_FIELDS`/`toUniformArray`/u_params 槽位，几何状态走独立 uniform 与独立状态容器。
- 默认几何（rotation=0 且 crop=null）下：UV 变换为恒等、canvas 尺寸行为与 Phase 4 完全一致、既有 701 测试零改动通过（除 mock 补方法等显式列出的步骤）。
- `frontend/webgl-harness/` 与 `.superpowers/` 均被 gitignore，harness/驱动改动**不进 commit**。
- 坐标系约定（全 phase 统一）：归一化业务坐标（crop/display/源图）均为**左上原点、y 向下**，与 DOM/SVG 同向；GL 纹理 UV（v_uv/sourceUvGl）为**左下原点、v 向上**（texImage2D 经 UNPACK_FLIP_Y 上传）。

---

## File Structure

| 文件 | 责任 | 动作 |
|---|---|---|
| `frontend/src/lib/adjustments/geometry.ts` | 几何类型与全部纯函数：旋转、显示矩形、显示→源反演、UV 仿射系数表、输出像素尺寸 | Create |
| `frontend/src/tests/adjustments-geometry.spec.ts` | 四角映射/四旋转/裁剪归一化/系数表对拍/输出尺寸 | Create |
| `frontend/src/lib/adjustments/shaderChunks.ts` | 主 shader 加 `u_uv_m`/`u_uv_o`、`sourceUv()`，采样与清晰度改走 srcUv | Modify |
| `frontend/src/tests/adjustments-shader.spec.ts` | UV stage 字符串契约、clarity 改采 srcUv | Modify |
| `frontend/src/lib/adjustments/adjustRenderer.ts` | `setGeometry`、`setImage` 覆写、uniform 每帧上传、canvas/viewport 尺寸适配 | Modify |
| `frontend/src/tests/adjust-renderer.spec.ts` | fake-GL 补 uniform4f；几何 uniform/尺寸适配/恒等回归 | Modify |
| `frontend/src/lib/adjustments/useAdjustments.ts` | geometry 响应式状态、dirty、resetGeometry、resetAll 联动 | Modify |
| `frontend/src/tests/use-adjustments.spec.ts` | 几何状态/复位/dirty 用例 | Modify |
| `frontend/src/components/editor/CropOverlay.vue` | 裁剪覆盖层：工具条、九宫格、8 手柄、拖框/移动/缩放、旋转/复位/完成 | Create |
| `frontend/src/tests/crop-overlay.spec.ts` | 组件交互全量（stub 100×100 rect，MouseEvent 代 PointerEvent） | Create |
| `frontend/src/views/FilterPreviewView.vue` | canvas 包 wrap、挂 CropOverlay、几何卡片、rAF 接线、按住看原图绕过几何、CSS | Modify |
| `frontend/src/tests/filter-preview-view.spec.ts` | mock 补 setGeometry + 几何接线五个用例 | Modify |
| `frontend/src/tests/filter-preview-local.spec.ts` | mock 补 setGeometry | Modify |
| `frontend/webgl-harness/main.ts`（gitignored） | T9/T10 真机用例 | Modify |
| `.superpowers/sdd/phase5/run-webgl-harness.mjs`（gitignored） | 真机驱动（phase4 驱动换端口副本） | Create |

---

## Task 1: geometry.ts 纯函数模块（类型、旋转、显示矩形、反演、UV 系数表、输出尺寸）

**Files:**
- Create: `frontend/src/lib/adjustments/geometry.ts`
- Test: `frontend/src/tests/adjustments-geometry.spec.ts`

**Interfaces:**
- Produces（后续所有 Task 依赖的唯一契约）：
  - `type Rotation = 0 | 90 | 180 | 270`
  - `interface CropRect { x: number; y: number; w: number; h: number }`（源图归一化，左上原点）
  - `interface GeometryState { rotation: Rotation; crop: CropRect | null }`
  - `const DEFAULT_GEOMETRY: GeometryState`（`{ rotation: 0, crop: null }`）、`function isDefaultGeometry(g): boolean`
  - `rotateCw(r: Rotation): Rotation`（视觉顺时针 0→90→180→270→0）、`rotateCcw(r: Rotation): Rotation`
  - `displayRect(g: GeometryState): CropRect`（旋转后画布上的显示矩形，左上原点；crop=null 返满幅）
  - `displayToSource(g, dx, dy): [number, number]`（显示归一化→源图归一化，左上原点；仿射外推，区域外点也有定义）
  - `interface UvTransform { m: [number, number, number, number]; o: [number, number] }`、`const IDENTITY_UV_TRANSFORM`
  - `uvTransform(g): UvTransform`（GL 仿射系数，m=(a,b,d,e)、o=(c,f)，满足 `su=a*gu+b*gv+c`、`sv=d*gu+e*gv+f`）
  - `sourceUvGl(g, gu, gv): [number, number]`（GL 左下原点 UV；经 displayToSource 反演路径实现，不经系数表）
  - `outputPixelSize(g, srcW, srcH): { width: number; height: number }`
- Consumes：无。

- [x] **Step 1: 写失败测试**

创建 `frontend/src/tests/adjustments-geometry.spec.ts`：

```ts
import {
  DEFAULT_GEOMETRY,
  IDENTITY_UV_TRANSFORM,
  displayRect,
  displayToSource,
  isDefaultGeometry,
  outputPixelSize,
  rotateCcw,
  rotateCw,
  sourceUvGl,
  uvTransform,
  type CropRect,
  type GeometryState,
} from "../lib/adjustments/geometry"

const CROP: CropRect = { x: 0.2, y: 0.1, w: 0.5, h: 0.4 }

describe("geometry 旋转与默认值", () => {
  it("rotateCw/rotateCcw 按视觉方向在四个 90° 档位循环", () => {
    expect(rotateCw(0)).toBe(90)
    expect(rotateCw(90)).toBe(180)
    expect(rotateCw(180)).toBe(270)
    expect(rotateCw(270)).toBe(0)
    expect(rotateCcw(0)).toBe(270)
    expect(rotateCcw(270)).toBe(180)
    // 两者互逆
    expect(rotateCcw(rotateCw(90))).toBe(90)
    expect(rotateCw(rotateCcw(180))).toBe(180)
  })

  it("DEFAULT_GEOMETRY 是唯一默认态判定，crop 满幅仍不算默认", () => {
    expect(isDefaultGeometry(DEFAULT_GEOMETRY)).toBe(true)
    expect(isDefaultGeometry({ rotation: 90, crop: null })).toBe(false)
    expect(isDefaultGeometry({ rotation: 0, crop: { ...CROP } })).toBe(false)
  })
})

describe("displayRect 旋转后显示矩形（左上原点）", () => {
  it("无裁剪时任何旋转都是满幅", () => {
    for (const rotation of [0, 90, 180, 270] as const) {
      expect(displayRect({ rotation, crop: null })).toEqual({ x: 0, y: 0, w: 1, h: 1 })
    }
  })

  it("rotation=0 恒等、180 中心对称", () => {
    expect(displayRect({ rotation: 0, crop: CROP })).toEqual(CROP)
    expect(displayRect({ rotation: 180, crop: CROP })).toEqual({
      x: 1 - 0.2 - 0.5, y: 1 - 0.1 - 0.4, w: 0.5, h: 0.4,
    })
  })

  it("90/270 交换宽高并把源矩形映到显示坐标", () => {
    // 90 CW：{ x: 1-y-h, y: x, w: h, h: w }
    expect(displayRect({ rotation: 90, crop: CROP })).toEqual({
      x: 1 - 0.1 - 0.4, y: 0.2, w: 0.4, h: 0.5,
    })
    // 270 CW：{ x: y, y: 1-x-w, w: h, h: w }
    expect(displayRect({ rotation: 270, crop: CROP })).toEqual({
      x: 0.1, y: 1 - 0.2 - 0.5, w: 0.4, h: 0.5,
    })
  })
})

describe("displayToSource 显示→源反演", () => {
  it("默认几何恒等（含 y 轴：显示 dy 与 GL 路径分开测试）", () => {
    expect(displayToSource(DEFAULT_GEOMETRY, 0.3, 0.7)).toEqual([0.3, 0.7])
  })

  it("四种旋转下显示四角往返源裁剪区四角", () => {
    // 显示归一化 (0,0)/(1,0)/(1,1)/(0,1) 必须映到源 crop 的四个角（集合比对，不绑定顺序）
    const corners = (g: GeometryState) =>
      [
        displayToSource(g, 0, 0),
        displayToSource(g, 1, 0),
        displayToSource(g, 1, 1),
        displayToSource(g, 0, 1),
      ].map(([x, y]) => `${x.toFixed(6)},${y.toFixed(6)}`).sort()
    const expected = [
      [CROP.x, CROP.y],
      [CROP.x + CROP.w, CROP.y],
      [CROP.x + CROP.w, CROP.y + CROP.h],
      [CROP.x, CROP.y + CROP.h],
    ].map(([x, y]) => `${x.toFixed(6)},${y.toFixed(6)}`).sort()
    for (const rotation of [0, 90, 180, 270] as const) {
      expect(corners({ rotation, crop: CROP })).toEqual(expected)
    }
  })

  it("无裁剪 90/270 的轴向映射（sx/sy 公式）", () => {
    // 90 CW 反演：sx=DY，sy=1-DX；正向 (sx,sy)→(1-sy,sx)
    expect(displayToSource({ rotation: 90, crop: null }, 0.25, 0.75)).toEqual([0.75, 0.75])
    expect(displayToSource({ rotation: 90, crop: null }, 0.25, 0.25)).toEqual([0.25, 0.75])
    // 270 CW 反演：sx=1-DY，sy=DX
    expect(displayToSource({ rotation: 270, crop: null }, 0.25, 0.75)).toEqual([0.25, 0.25])
  })
})

describe("uvTransform 系数表与 sourceUvGl 参考实现对拍", () => {
  it("默认几何返回恒等变换", () => {
    expect(uvTransform(DEFAULT_GEOMETRY)).toEqual(IDENTITY_UV_TRANSFORM)
    expect(IDENTITY_UV_TRANSFORM).toEqual({ m: [1, 0, 0, 1], o: [0, 0] })
    expect(sourceUvGl(DEFAULT_GEOMETRY, 0.3, 0.6)).toEqual([0.3, 0.6])
  })

  it("GL 网格点上系数表仿射与反演参考实现逐点相等（四旋转 × 有/无裁剪）", () => {
    const states: GeometryState[] = [
      DEFAULT_GEOMETRY,
      ...([0, 90, 180, 270] as const).map((rotation) => ({ rotation, crop: null })),
      ...([0, 90, 180, 270] as const).map((rotation) => ({ rotation, crop: { ...CROP } })),
    ]
    const grid = [0, 0.17, 0.5, 0.83, 1]
    for (const g of states) {
      const t = uvTransform(g)
      for (const gu of grid) {
        for (const gv of grid) {
          const viaTable: [number, number] = [
            t.m[0] * gu + t.m[1] * gv + t.o[0],
            t.m[2] * gu + t.m[3] * gv + t.o[1],
          ]
          const viaInverse = sourceUvGl(g, gu, gv)
          expect(viaTable[0]).toBeCloseTo(viaInverse[0], 10)
          expect(viaTable[1]).toBeCloseTo(viaInverse[1], 10)
        }
      }
    }
  })

  it("rotation=0 裁剪系数：su 取 x+w*gu，sv 取 (1-y-h)+h*gv", () => {
    const t = uvTransform({ rotation: 0, crop: CROP })
    expect(t.m).toEqual([0.5, 0, 0, 0.4])
    expect(t.o).toEqual([0.2, 1 - 0.1 - 0.4])
  })

  it("90 旋转无裁剪：su=1-gv、sv=gu（轴交换且方向反转）", () => {
    const t = uvTransform({ rotation: 90, crop: null })
    expect(t.m).toEqual([0, -1, 1, 0])
    expect(t.o).toEqual([1, 0])
    expect(sourceUvGl({ rotation: 90, crop: null }, 0, 0)).toEqual([1, 0])
    expect(sourceUvGl({ rotation: 90, crop: null }, 1, 1)).toEqual([0, 1])
  })
})

describe("outputPixelSize 裁剪后像素尺寸", () => {
  it("默认几何保持源像素尺寸", () => {
    expect(outputPixelSize(DEFAULT_GEOMETRY, 1000, 500)).toEqual({ width: 1000, height: 500 })
  })

  it("裁剪按比例取整、最小 1px", () => {
    expect(outputPixelSize({ rotation: 0, crop: CROP }, 1000, 500)).toEqual({
      width: 500, height: 200,
    })
  })

  it("90/270 交换输出宽高，0/180 不交换", () => {
    const g90: GeometryState = { rotation: 90, crop: CROP }
    expect(outputPixelSize(g90, 1000, 500)).toEqual({ width: 200, height: 500 })
    const g180: GeometryState = { rotation: 180, crop: CROP }
    expect(outputPixelSize(g180, 1000, 500)).toEqual({ width: 500, height: 200 })
    const g270: GeometryState = { rotation: 270, crop: null }
    expect(outputPixelSize(g270, 1000, 500)).toEqual({ width: 500, height: 1000 })
  })
})
```

- [x] **Step 2: 跑红**

Run: `cd frontend && npx vitest run src/tests/adjustments-geometry.spec.ts`
Expected: FAIL（模块不存在）。

- [x] **Step 3: 实现 geometry.ts**

创建 `frontend/src/lib/adjustments/geometry.ts`：

```ts
/**
 * 裁剪/旋转的纯函数几何（Phase 5）：组件归一化坐标、shader UV 仿射、输出像素尺寸。
 *
 * 两套坐标系：
 *  - 业务归一化坐标（CropRect/display/源图）：左上原点、y 向下，与 DOM/SVG 同向；
 *  - GL 纹理 UV（v_uv/sourceUvGl）：左下原点、v 向上（texImage2D 经 UNPACK_FLIP_Y 上传）。
 * 旋转方向均指视觉顺时针（rotateCw）；crop 永远以旋转前源图为参照，
 * 旋转后的视觉位置由 displayRect/displayToSource 统一吸收轴交换。
 */

export type Rotation = 0 | 90 | 180 | 270

export interface CropRect {
  x: number
  y: number
  w: number
  h: number
}

export interface GeometryState {
  rotation: Rotation
  crop: CropRect | null
}

export const DEFAULT_GEOMETRY: GeometryState = { rotation: 0, crop: null }

const FULL_CROP: CropRect = { x: 0, y: 0, w: 1, h: 1 }

export function isDefaultGeometry(g: GeometryState): boolean {
  return g.rotation === 0 && g.crop === null
}

/** 视觉顺时针 90°：0→90→180→270→0。 */
export function rotateCw(rotation: Rotation): Rotation {
  return ((rotation + 90) % 360) as Rotation
}

/** 视觉逆时针 90°。 */
export function rotateCcw(rotation: Rotation): Rotation {
  return ((rotation + 270) % 360) as Rotation
}

function asFull(crop: CropRect | null): CropRect {
  return crop ?? FULL_CROP
}

/**
 * 旋转后画布上的显示矩形（左上原点）。
 * 前向映射（左上坐标）：90 CW (sx,sy)→(1-sy,sx)；180→(1-sx,1-sy)；270→(sy,1-sx)，
 * 对源裁剪区四角求包络即得下表。
 */
export function displayRect(g: GeometryState): CropRect {
  const { x, y, w, h } = asFull(g.crop)
  switch (g.rotation) {
    case 0:
      return { x, y, w, h }
    case 90:
      return { x: 1 - y - h, y: x, w: h, h: w }
    case 180:
      return { x: 1 - x - w, y: 1 - y - h, w, h }
    case 270:
      return { x: y, y: 1 - x - w, w: h, h: w }
  }
}

/**
 * 显示归一化坐标（左上原点）→ 源图归一化坐标（左上原点）。
 * 先把显示点映到绝对显示坐标 (DX,DY)，再按旋转反演；裁剪区外的点由仿射外推给出定义。
 */
export function displayToSource(
  g: GeometryState,
  dx: number,
  dy: number,
): [number, number] {
  const r = displayRect(g)
  const DX = r.x + r.w * dx
  const DY = r.y + r.h * dy
  switch (g.rotation) {
    case 0:
      return [DX, DY]
    case 90:
      // 正向 (sx,sy)→(1-sy,sx) 的逆：sx=DY，sy=1-DX
      return [DY, 1 - DX]
    case 180:
      return [1 - DX, 1 - DY]
    case 270:
      // 正向 (sx,sy)→(sy,1-sx) 的逆：sx=1-DY，sy=DX
      return [1 - DY, DX]
  }
}

/**
 * GL UV 仿射系数：srcUv = m·(gu,gv) + o（左下原点）。
 * m=(a,b,d,e)、o=(c,f)，即 su=a*gu+b*gv+c、sv=d*gu+e*gv+f。
 * 系数表与 sourceUvGl 的反演路径是两套独立推导，测试在网格点上锁死一致。
 */
export interface UvTransform {
  m: [number, number, number, number]
  o: [number, number]
}

export const IDENTITY_UV_TRANSFORM: UvTransform = {
  m: [1, 0, 0, 1],
  o: [0, 0],
}

export function uvTransform(g: GeometryState): UvTransform {
  const { x, y, w, h } = asFull(g.crop)
  switch (g.rotation) {
    case 0:
      return { m: [w, 0, 0, h], o: [x, 1 - y - h] }
    case 90:
      return { m: [0, -w, h, 0], o: [x + w, 1 - y - h] }
    case 180:
      return { m: [-w, 0, 0, -h], o: [x + w, 1 - y] }
    case 270:
      return { m: [0, w, -h, 0], o: [x, 1 - y] }
  }
}

/**
 * TS 参考实现（GL 左下原点 UV）：经 displayToSource 反演后做 y 轴翻转，
 * 与 GLSL sourceUv() 同公式职责，harness T9/T10 用它做真机逐像素对拍。
 */
export function sourceUvGl(
  g: GeometryState,
  gu: number,
  gv: number,
): [number, number] {
  const [sx, sy] = displayToSource(g, gu, 1 - gv)
  return [sx, 1 - sy]
}

/** 裁剪（含旋转）后的输出像素尺寸；90/270 交换宽高，结果至少 1px。 */
export function outputPixelSize(
  g: GeometryState,
  srcW: number,
  srcH: number,
): { width: number; height: number } {
  const c = asFull(g.crop)
  const cw = Math.max(1, Math.round(srcW * c.w))
  const ch = Math.max(1, Math.round(srcH * c.h))
  return g.rotation === 90 || g.rotation === 270
    ? { width: ch, height: cw }
    : { width: cw, height: ch }
}
```

- [x] **Step 4: 跑绿 + 类型检查**

Run: `cd frontend && npx vitest run src/tests/adjustments-geometry.spec.ts`
Expected: PASS（全部用例）。
Run: `cd frontend && npx vue-tsc --noEmit`
Expected: 无错误。

- [x] **Step 5: Commit**

```bash
git add frontend/src/lib/adjustments/geometry.ts frontend/src/tests/adjustments-geometry.spec.ts
git commit -m "feat(adjust): 裁剪旋转几何纯函数（显示矩形/UV 仿射系数表/输出像素尺寸）"
```

---

## Task 2: shader 最前段 UV 变换 stage（含清晰度改采源 UV）

**Files:**
- Modify: `frontend/src/lib/adjustments/shaderChunks.ts`
- Modify: `frontend/src/tests/adjustments-shader.spec.ts`

**Interfaces:**
- Consumes：Task 1 的系数布局（vec4 m + vec2 o）。
- Produces：主 fragment 声明 `uniform vec4 u_uv_m;`、`uniform vec2 u_uv_o;` 与 `vec2 sourceUv(vec2 uv)`；main 第一行 `vec2 srcUv = sourceUv(v_uv);`，原图采样改 `texture(u_image, srcUv)`；`clarityStage(srcUv, c)`（模糊纹理在源 UV 空间生成）。晕影仍采 v_uv（输出空间圆心，spec §6.1 阶段 12）、颗粒仍采 gl_FragCoord（输出像素确定性）。

- [x] **Step 1: 先改 shader 测试跑红**

`frontend/src/tests/adjustments-shader.spec.ts` 三处修改：

(a) 用例 `"declares the fifteen-slot param uniform and every stage entry point"` 的 stage 列表在 `"dither"` 之前插入 `"sourceUv"`：

```ts
    for (const stage of [
      "whiteBalance", "exposureStage", "toneZones",
      "contrastStage", "vibranceSaturation",
      "dehazeStage", "curveStage", "clarityStage", "vignetteStage", "grainStage",
      "sourceUv", "dither",
    ]) {
```

(b) 新增两个用例（放在 `"wires clarity between curve and 3D LUT..."` 用例之后）：

```ts
  it("declares the crop/rotation UV affine uniforms and samples the source at transformed uv", () => {
    expect(frag).toContain("uniform vec4 u_uv_m;")
    expect(frag).toContain("uniform vec2 u_uv_o;")
    expect(frag).toMatch(/vec2 sourceUv\(vec2 uv\)/)
    // 仿射公式：su = m.x*u + m.y*v + o.x；sv = m.z*u + m.w*v + o.y
    expect(frag).toContain("u_uv_m.x * uv.x + u_uv_m.y * uv.y + u_uv_o.x")
    expect(frag).toContain("u_uv_m.z * uv.x + u_uv_m.w * uv.y + u_uv_o.y")
    // main 内先变换再采样，禁止再直接采 v_uv
    expect(frag).toContain("vec2 srcUv = sourceUv(v_uv);")
    expect(frag).toContain("texture(u_image, srcUv)")
    expect(frag).not.toContain("texture(u_image, v_uv)")
  })

  it("clarity samples its source-space blur map at srcUv while vignette stays in output uv", () => {
    // 模糊亮度图由 luma pass 在源 UV 空间生成，裁剪/旋转后必须随 srcUv 采样
    expect(frag).toContain("clarityStage(srcUv, c)")
    expect(frag).not.toContain("clarityStage(v_uv, c)")
    // 晕影圆心锚定裁剪后画面中心（输出空间），保持 v_uv
    expect(frag).toContain("vignetteStage(v_uv, c)")
    const sample = frag.indexOf("texture(u_image, srcUv)")
    const wb = frag.indexOf("whiteBalance(c)")
    expect(sample).toBeGreaterThan(-1)
    expect(sample).toBeLessThan(wb)
  })
```

(c) 既有用例 `"wires the new stages in spec order around the 3D LUT mix"` 中的
`const clarity = frag.indexOf("clarityStage(v_uv, c)")` 改为
`const clarity = frag.indexOf("clarityStage(srcUv, c)")`。
**实施勘误（2026-12-13）：** 旧用例 `"wires clarity between curve and 3D LUT, gated by u_clarity_enabled"` 内还有一处同样的 `indexOf("clarityStage(v_uv, c)")`，同步改为 `srcUv`，否则该用例在实现后仍红。

- [x] **Step 2: 跑红**

Run: `cd frontend && npx vitest run src/tests/adjustments-shader.spec.ts`
Expected: FAIL（无 u_uv_m/sourceUv，clarityStage 仍是 v_uv）。

- [x] **Step 3: 实现 shaderChunks.ts**

`frontend/src/lib/adjustments/shaderChunks.ts` 四处修改：

(a) 文件头注释的 main 阶段链更新为：
`main 阶段链：sourceUv → 采样原图 → whiteBalance → ... → clarity（采 srcUv）→ ...`，并在采样器单元约定后补一行：`几何 uniform（u_uv_m/u_uv_o）承载裁剪旋转仿射，默认几何为恒等，不占 u_params 槽位。`

(b) FRAGMENT_BODY uniform 区（`uniform float u_clarity_enabled;` 之后、`uniform float u_params[15];` 之前）插入：

```glsl
// Phase 5：裁剪/旋转 UV 仿射 srcUv = u_uv_m * v_uv + u_uv_o（默认几何为恒等）
uniform vec4 u_uv_m;
uniform vec2 u_uv_o;
```

(c) `lumaOf` 函数之前（`const vec3 LUMA_COEFF` 等常量区之后）插入变换函数：

```glsl
// 阶段 1：裁剪/旋转 UV 变换（在采样原图之前）。
// 系数由 geometry.ts uvTransform 生成；CLAMP_TO_EDGE 使裁剪边缘的微小越界安全。
vec2 sourceUv(vec2 uv) {
  return vec2(
    u_uv_m.x * uv.x + u_uv_m.y * uv.y + u_uv_o.x,
    u_uv_m.z * uv.x + u_uv_m.w * uv.y + u_uv_o.y
  );
}
```

(d) main() 开头两行与 clarity 接线修改：

```glsl
void main() {
  vec2 srcUv = sourceUv(v_uv);
  vec4 src = texture(u_image, srcUv);
  vec3 c = src.rgb;
```

以及把 `c = clarityStage(v_uv, c);` 改为 `c = clarityStage(srcUv, c);`，同时把 clarityStage 定义内的采样参数改名（函数签名 `vec3 clarityStage(vec2 srcUv, vec3 c)`，体内 `texture(u_clarity, srcUv).r`）。

- [x] **Step 4: 跑绿 + 类型检查**

Run: `cd frontend && npx vitest run src/tests/adjustments-shader.spec.ts`
Expected: PASS。
Run: `cd frontend && npx vue-tsc --noEmit`
Expected: 无错误（fake GL 不编译 shader，渲染器测试此时仍绿）。

- [x] **Step 5: Commit**

```bash
git add frontend/src/lib/adjustments/shaderChunks.ts frontend/src/tests/adjustments-shader.spec.ts
git commit -m "feat(adjust): shader 裁剪旋转 UV 仿射 stage（清晰度改采源 UV）"
```

---

## Task 3: AdjustRenderer 几何 uniform 上传与 canvas 输出尺寸适配

> **真机冒烟架构修正（2026-12-13，覆盖本 Task 原始设计）**：brief 初稿让 `setGeometry` 实时应用完整几何（含 crop），预览 canvas 被 shader 裁成裁剪后像素，与「完整画面上的 DOM 选区」交互模型断裂（框与画面内容无法对齐）。最终双态设计：`setGeometry(g)` 存完整几何但进入**预览帧**（`toPreviewGeometry` 剥离 crop、只旋转，backing 保持完整画面）；新增 `setExportGeometry(g)` 进入**导出帧**（完整几何、backing 钉裁剪像素），toBlob 后视图再调 setGeometry 恢复。render() 的 uniform 与 applyCanvasGeometry 都经 `activeGeometry()` 按帧态取几何。geometry.ts 同步新增 `toPreviewGeometry`（18 个纯函数用例）。

**Files:**
- Modify: `frontend/src/lib/adjustments/adjustRenderer.ts`
- Modify: `frontend/src/tests/adjust-renderer.spec.ts`

**Interfaces:**
- 实施勘误（2026-12-13）：既有用例 `"inherits exportJpeg/setViewport/setImage/loadLut without overriding them"` 断言 `r.setImage === LutRenderer.prototype.setImage`，本 Task 有意覆写 setImage 后该断言必须同步改写（exportJpeg/setViewport/loadLut 仍断言继承、setImage 改断言 `not.toBe` 父类并补 `setGeometry` 类型断言），brief 初稿漏列此步。
- Consumes：Task 1 的 `GeometryState/DEFAULT_GEOMETRY/uvTransform/outputPixelSize/isDefaultGeometry`；Task 2 的两个 uniform 名。
- Produces：
  - `setGeometry(g: GeometryState): void`——存一份深拷贝（crop 单独拷贝），立即按输出像素重设 canvas backing 与 viewport（默认几何恢复源尺寸）。
  - `setImage(img)` 覆写：`super.setImage` 后记录 `sourceWidth/sourceHeight` 并重放当前几何的尺寸适配。
  - `render(mix)` 每帧上传 `u_uv_m`（uniform4f）与 `u_uv_o`（uniform2f），构造期查询 location 并首帧默认恒等。
  - `exportJpeg/setViewport/loadLut/dispose/precomputeClarity` 签名与行为不变。

- [x] **Step 1: fake-GL 补 uniform4f 并先写失败测试**

(a) `frontend/src/tests/adjust-renderer.spec.ts` 的 `makeFakeGl()` 内，在 `uniform2f: vi.fn(),` 之后加：

```ts
    uniform4f: vi.fn(),
```

(b) 文件顶部 import 改为：

```ts
import { DEFAULT_PARAMS, toUniformArray } from "../lib/adjustments/types"
import {
  DEFAULT_GEOMETRY,
  outputPixelSize,
  uvTransform,
  type GeometryState,
} from "../lib/adjustments/geometry"
```

(c) 在 `describe("AdjustRenderer", ...)` 内、Phase 4 用例组之前插入以下用例组：

```ts
  // ---- Phase 5：裁剪旋转 ----

  it("queries the geometry uniform locations and uploads identity on every render", () => {
    const { r, gl } = makeRenderer()
    const names = gl.getUniformLocation.mock.calls.map((c) => c[1])
    expect(names).toContain("u_uv_m")
    expect(names).toContain("u_uv_o")
    r.setImage({ width: 8, height: 8 } as HTMLImageElement)
    r.render(0)
    const mIdx = gl.getUniformLocation.mock.calls.findIndex((c) => c[1] === "u_uv_m")
    const oIdx = gl.getUniformLocation.mock.calls.findIndex((c) => c[1] === "u_uv_o")
    const mLoc = gl.getUniformLocation.mock.results[mIdx].value
    const oLoc = gl.getUniformLocation.mock.results[oIdx].value
    expect(gl.uniform4f).toHaveBeenCalledWith(mLoc, 1, 0, 0, 1)
    expect(gl.uniform2f).toHaveBeenCalledWith(oLoc, 0, 0)
  })

  it("setGeometry uploads the affine coefficients from geometry.ts on the next render", () => {
    const { r, gl } = makeRenderer()
    r.setImage({ width: 1000, height: 500 } as HTMLImageElement)
    const g: GeometryState = { rotation: 0, crop: { x: 0.2, y: 0.1, w: 0.5, h: 0.4 } }
    r.setGeometry(g)
    r.render(0)
    const t = uvTransform(g)
    const mIdx = gl.getUniformLocation.mock.calls.findIndex((c) => c[1] === "u_uv_m")
    const oIdx = gl.getUniformLocation.mock.calls.findIndex((c) => c[1] === "u_uv_o")
    const mLoc = gl.getUniformLocation.mock.results[mIdx].value
    const oLoc = gl.getUniformLocation.mock.results[oIdx].value
    expect(gl.uniform4f).toHaveBeenLastCalledWith(mLoc, ...t.m)
    expect(gl.uniform2f).toHaveBeenLastCalledWith(oLoc, ...t.o)
  })

  it("resizes the canvas backing and viewport to cropped pixels and swaps axes on 90/270", () => {
    const { r, gl } = makeRenderer()
    r.setImage({ naturalWidth: 1000, naturalHeight: 500 } as HTMLImageElement)
    expect(canvas.width).toBe(1000)
    expect(canvas.height).toBe(500)

    const g: GeometryState = { rotation: 0, crop: { x: 0.2, y: 0.1, w: 0.5, h: 0.4 } }
    r.setGeometry(g)
    const expected = outputPixelSize(g, 1000, 500) // 500×200
    expect(canvas.width).toBe(expected.width)
    expect(canvas.height).toBe(expected.height)
    expect(gl.viewport.mock.calls.at(-1)).toEqual([0, 0, 500, 200])

    r.setGeometry({ ...g, rotation: 90 })
    expect(canvas.width).toBe(200)
    expect(canvas.height).toBe(500)
    expect(gl.viewport.mock.calls.at(-1)).toEqual([0, 0, 200, 500])

    // 回默认：canvas 恢复源尺寸
    r.setGeometry({ ...DEFAULT_GEOMETRY })
    expect(canvas.width).toBe(1000)
    expect(canvas.height).toBe(500)
    expect(gl.viewport.mock.calls.at(-1)).toEqual([0, 0, 1000, 500])
  })

  it("setImage replays the active geometry so tier switches and export restore keep crop dimensions", () => {
    const { r, gl } = makeRenderer()
    r.setImage({ naturalWidth: 1000, naturalHeight: 500 } as HTMLImageElement)
    const g: GeometryState = { rotation: 270, crop: { x: 0.2, y: 0.1, w: 0.5, h: 0.4 } }
    r.setGeometry(g) // 200×500
    // 模拟切档/导出恢复：重新 setImage 同源图，父类先把 canvas 重置为源尺寸，子类必须重放几何
    r.setImage({ naturalWidth: 1000, naturalHeight: 500 } as HTMLImageElement)
    expect(canvas.width).toBe(200)
    expect(canvas.height).toBe(500)
    expect(gl.viewport.mock.calls.at(-1)).toEqual([0, 0, 200, 500])
  })

  it("keeps source-sized canvas and identity uniforms when setGeometry is never called", () => {
    const { r, gl } = makeRenderer()
    r.setImage({ width: 1000, height: 500 } as HTMLImageElement)
    r.render(0)
    expect(canvas.width).toBe(1000)
    expect(canvas.height).toBe(500)
    const mIdx = gl.getUniformLocation.mock.calls.findIndex((c) => c[1] === "u_uv_m")
    const mLoc = gl.getUniformLocation.mock.results[mIdx].value
    expect(gl.uniform4f).toHaveBeenLastCalledWith(mLoc, 1, 0, 0, 1)
  })
```

- [x] **Step 2: 跑红**

Run: `cd frontend && npx vitest run src/tests/adjust-renderer.spec.ts`
Expected: FAIL（setGeometry 不是函数、uniform4f 未调、canvas 尺寸不变）。

- [x] **Step 3: 实现 adjustRenderer.ts**

(a) import 区在 curve import 之后加：

```ts
import {
  DEFAULT_GEOMETRY,
  isDefaultGeometry,
  outputPixelSize,
  uvTransform,
  type GeometryState,
} from "./geometry"
```

(b) 类字段区（`private lastMix = 0` 之后）加：

```ts
  // ---- Phase 5：裁剪/旋转几何（独立于 u_params，走 u_uv_m/u_uv_o 两个 uniform）----
  private uUvM: WebGLUniformLocation | null
  private uUvO: WebGLUniformLocation | null
  private geometry: GeometryState = {
    rotation: DEFAULT_GEOMETRY.rotation,
    crop: DEFAULT_GEOMETRY.crop,
  }
  private sourceWidth = 0
  private sourceHeight = 0
```

(c) 构造函数末尾（`this.gl.uniform1f(this.uClarityEnabled, 0)` 之后）加：

```ts
    this.uUvM = this.gl.getUniformLocation(this.prog, "u_uv_m")
    this.uUvO = this.gl.getUniformLocation(this.prog, "u_uv_o")
```

(d) `setAdjustments` 之前插入新方法与覆写：

```ts
  /**
   * 更新裁剪/旋转几何并立即适配 canvas 输出尺寸。
   *  crop 以旋转前源图归一化坐标表达；深拷贝切断与调用方数组的引用别名。
   */
  setGeometry(g: GeometryState): void {
    this.geometry = {
      rotation: g.rotation,
      crop: g.crop ? { ...g.crop } : null,
    }
    this.applyCanvasGeometry()
  }

  /**
   * 覆写父类 setImage：父类上传纹理并把 canvas 钉到源尺寸后，
   * 记录源像素尺寸并重放当前几何——切档/全尺寸导出恢复都经此路径，裁剪尺寸不丢失。
   */
  override setImage(img: HTMLImageElement): void {
    super.setImage(img)
    this.sourceWidth = img.naturalWidth || img.width
    this.sourceHeight = img.naturalHeight || img.height
    this.applyCanvasGeometry()
  }

  /** 按当前几何把 canvas backing 与 viewport 钉到裁剪后像素尺寸；默认几何恢复源尺寸。 */
  private applyCanvasGeometry(): void {
    if (this.sourceWidth === 0 || this.sourceHeight === 0) return
    if (isDefaultGeometry(this.geometry)) {
      if (this.canvas.width !== this.sourceWidth || this.canvas.height !== this.sourceHeight) {
        this.canvas.width = this.sourceWidth
        this.canvas.height = this.sourceHeight
      }
      this.gl.viewport(0, 0, this.sourceWidth, this.sourceHeight)
      return
    }
    const { width, height } = outputPixelSize(
      this.geometry,
      this.sourceWidth,
      this.sourceHeight,
    )
    if (this.canvas.width !== width || this.canvas.height !== height) {
      this.canvas.width = width
      this.canvas.height = height
    }
    this.gl.viewport(0, 0, width, height)
  }
```

(e) `render()` 覆写内在 `gl.uniform1fv(this.uParams, this.params)` 之后插入 uniform 上传：

```ts
    const uv = uvTransform(this.geometry)
    gl.uniform4f(this.uUvM, ...uv.m)
    gl.uniform2f(this.uUvO, ...uv.o)
```

(f) 类头注释补一行：`几何（Phase 5）：setGeometry 驱动 u_uv_m/u_uv_o 与 canvas 输出尺寸，setImage 自动重放。`

- [x] **Step 4: 跑绿 + 回归**

Run: `cd frontend && npx vitest run src/tests/adjust-renderer.spec.ts src/tests/lut-renderer.spec.ts`
Expected: PASS（含 Phase 4 全部 FBO 用例与恒等通路回归；precomputeClarity 的 viewport 收尾断言在默认几何下仍是源尺寸）。

- [x] **Step 5: 类型检查 + Commit**

Run: `cd frontend && npx vue-tsc --noEmit`
Expected: 无错误。

```bash
git add frontend/src/lib/adjustments/adjustRenderer.ts frontend/src/tests/adjust-renderer.spec.ts
git commit -m "feat(adjust): 渲染器 setGeometry 与裁剪后 canvas 尺寸适配（setImage 自动重放）"
```

---

## Task 4: useAdjustments 接入几何状态与三级复位联动

**Files:**
- Modify: `frontend/src/lib/adjustments/useAdjustments.ts`
- Modify: `frontend/src/tests/use-adjustments.spec.ts`

**Interfaces:**
- Consumes：Task 1 的 `GeometryState/DEFAULT_GEOMETRY/isDefaultGeometry`。
- Produces：composable 新增返回 `geometry: Ref<GeometryState>`、`resetGeometry(): void`；`dirty` 纳入几何；`resetAll()` 同时复位几何。

- [x] **Step 1: 先写失败测试**

`frontend/src/tests/use-adjustments.spec.ts` 顶部 import 补：

```ts
import { DEFAULT_GEOMETRY, type GeometryState } from "../lib/adjustments/geometry"
```

文件末尾（最外层 describe 内）追加：

```ts
  it("geometry starts at DEFAULT_GEOMETRY and does not affect dirty initially", () => {
    const a = useAdjustments()
    expect(a.geometry.value).toEqual(DEFAULT_GEOMETRY)
    expect(a.dirty.value).toBe(false)
  })

  it("marks dirty after rotation or crop changes", async () => {
    const a = useAdjustments()
    a.geometry.value = { rotation: 90, crop: null }
    await nextTick()
    expect(a.dirty.value).toBe(true)

    a.resetGeometry()
    const cropped: GeometryState = { rotation: 0, crop: { x: 0.1, y: 0.1, w: 0.5, h: 0.5 } }
    a.geometry.value = cropped
    await nextTick()
    expect(a.dirty.value).toBe(true)
  })

  it("resetGeometry restores rotation and crop without touching scalar params", () => {
    const a = useAdjustments()
    a.params.value.exposure = 1
    a.geometry.value = { rotation: 180, crop: { x: 0.2, y: 0.2, w: 0.4, h: 0.4 } }
    a.resetGeometry()
    expect(a.geometry.value).toEqual(DEFAULT_GEOMETRY)
    expect(a.params.value.exposure).toBe(1)
  })

  it("resetAll restores scalar params, curves and geometry together", async () => {
    const a = useAdjustments()
    a.params.value.exposure = 1
    a.geometry.value = { rotation: 270, crop: null }
    a.curves.value = {
      ...createDefaultCurveSet(),
      master: [{ x: 0, y: 0 }, { x: 1, y: 0.5 }],
    }
    a.resetAll()
    expect(a.params.value).toEqual(DEFAULT_PARAMS)
    expect(a.geometry.value).toEqual(DEFAULT_GEOMETRY)
    expect(isDefaultCurveSet(a.curves.value)).toBe(true)
    await nextTick()
    expect(a.dirty.value).toBe(false)
  })
```

- [x] **Step 2: 跑红**

Run: `cd frontend && npx vitest run src/tests/use-adjustments.spec.ts`
Expected: FAIL（composable 无 geometry/resetGeometry）。

- [x] **Step 3: 实现 useAdjustments.ts**

(a) import 区加：

```ts
import {
  DEFAULT_GEOMETRY,
  isDefaultGeometry,
  type GeometryState,
} from "./geometry"
```

(b) `curves` ref 之后加：

```ts
  const geometry = ref<GeometryState>({
    rotation: DEFAULT_GEOMETRY.rotation,
    crop: DEFAULT_GEOMETRY.crop,
  })
```

(c) `dirty` computed 改为：

```ts
  const dirty = computed(
    () =>
      ADJUSTMENT_FIELDS.some((f) => params.value[f] !== 0) ||
      !isDefaultCurveSet(curves.value) ||
      !isDefaultGeometry(geometry.value),
  )
```

(d) `resetCurves` 之后加：

```ts
  /** 几何（裁剪/旋转）单独复位，不影响滑块参数与曲线。 */
  function resetGeometry(): void {
    geometry.value = {
      rotation: DEFAULT_GEOMETRY.rotation,
      crop: DEFAULT_GEOMETRY.crop,
    }
  }
```

(e) `resetAll` 体内追加 `geometry.value = { ...DEFAULT_GEOMETRY }`（与 params/curves 并列）。

(f) return 对象加 `geometry, resetGeometry`。

- [x] **Step 4: 跑绿 + 类型检查**

Run: `cd frontend && npx vitest run src/tests/use-adjustments.spec.ts`
Expected: PASS（14 个用例全绿）。
Run: `cd frontend && npx vue-tsc --noEmit`
Expected: 无错误。

- [x] **Step 5: Commit**

```bash
git add frontend/src/lib/adjustments/useAdjustments.ts frontend/src/tests/use-adjustments.spec.ts
git commit -m "feat(adjust): 几何状态并入 useAdjustments（dirty 联动与 resetAll 复位）"
```

---

## Task 5: CropOverlay.vue 裁剪覆盖层组件（九宫格、8 手柄、拖框、旋转、复位）

> **真机冒烟三处修正（2026-12-13）**：① 九宫格线/手柄是 `.crop-box` 的绝对定位子元素，CSS 百分比相对 crop-box 解析，初稿错用 displayRect 的 overlay 绝对坐标，裁剪态产生双重偏移并溢出框体；最终三个样式函数只给框内局部坐标（vline `left:i/3`、hline `top:i/3`、手柄 `(hx+1)/2`），框移动靠 DOM 嵌套自然跟随。② 遮罩从 overlay 整体背景改为 `.crop-box` 的 `box-shadow: 0 0 0 9999px rgba(0,0,0,.35)`，实现框内透明、框外暗化且随框移动。③ 拖拽漂移：pointerdown 时 `captureFrame()` 冻结几何帧，手势内 toSource 与手柄基准全读冻结帧（props 回流不再反馈漂移）。④ **坐标空间错配（第三轮真机 bug，左/上手柄二次抓取区域内缩）**：`displayToSource` 的入参契约是裁剪框局部坐标（框左上=0、右下=1，shader 输出 UV 同空间），而 toSource 直接喂了 overlay 全局归一化坐标，非满幅裁剪下框边缘抓取点被映到框内部（rotation 0 时源点=c.x+c.w·gx 而非 gx），每次重新抓取边缘向内跳且逐次累积。修法：toSource 先按 displayRect(frame) 做全局→局部换算 `(gx-r.x)/r.w`（允许越界，框外靠 displayToSource 仿射外推，不 clamp），再喂 displayToSource；rotation 0 因此严格 1:1。回归测试两条：w/n 手柄两次连续手势，断言第二次边缘精确落在光标位置（旧实现会跳到 .17 而非 .15）。教训：jsdom 测试的期望值曾照着错误实现反推，函数两侧自洽导致漏检，真机交互类断言必须从「光标位置→期望几何」正向构造。

**Files:**
- Create: `frontend/src/components/editor/CropOverlay.vue`
- Test: `frontend/src/tests/crop-overlay.spec.ts`

**Interfaces:**
- 实施勘误（2026-12-13，真机冒烟发现）：brief 初稿的 `toSource` 用实时 `props.geometry` 反演，真机上父组件每次 emit 回流更新 prop 后，`displayToSource` 穿过已移动的裁剪矩形导致静止指针映射出变化源坐标——框/九宫格反馈漂移、不跟手。jsdom 用例因未把 emit 灌回 props 而漏检。**最终方案：pointerdown 时 `captureFrame()` 冻结几何帧存进 Drag 状态，整个手势的 toSource/手柄基准矩形全部读冻结帧，渲染仍用实时 props。** 回归测试两条（平移/手柄各一）：emit 后 setProps 灌回，静止指针重复 move 结果必须恒定（742 测试基线）。
- Consumes：Task 1 的 `GeometryState/CropRect/displayRect/displayToSource`。
- Produces：
  - Props：`geometry: GeometryState`。
  - Emits：`update:geometry(g: GeometryState)`（拖框/移动/手柄缩放，高频）、`rotate(dir: 1 | -1)`（1=顺时针，-1=逆时针）、`reset()`、`exit()`。
  - 根元素 `.crop-overlay`（data-test="crop-overlay"）绝对覆盖父级（由视图包一层 relative wrap）；工具条四按钮 data-test：`crop-rotate-ccw`/`crop-rotate-cw`/`crop-reset`/`crop-done`；裁剪框 `.crop-box` 内 2 条 `.crop-vline` + 2 条 `.crop-hline` + 8 个 `.crop-handle[data-handle]`。
  - 全部拖拽数学在源图归一化空间：指针显示坐标先 `displayToSource` 反演；最小裁剪边长 `MIN_CROP = 0.05`，越界钳 0..1，翻转允许（交换边），不满足最小边时丢弃该帧。

- [x] **Step 1: 写失败测试**

创建 `frontend/src/tests/crop-overlay.spec.ts`：

```ts
import { mount } from "@vue/test-utils"
import CropOverlay from "../components/editor/CropOverlay.vue"
import {
  DEFAULT_GEOMETRY,
  displayRect,
  type GeometryState,
} from "../lib/adjustments/geometry"

/** jsdom 无布局：覆盖层固定 100×100，clientX/Y 即归一化坐标百分比。 */
function stubRect(wrapper: ReturnType<typeof mount>) {
  vi.spyOn(wrapper.get('[data-test="crop-overlay"]').element, "getBoundingClientRect")
    .mockReturnValue({
      left: 0, top: 0, width: 100, height: 100,
      right: 100, bottom: 100, x: 0, y: 0,
    } as DOMRect)
}

function mountOverlay(g: GeometryState = { ...DEFAULT_GEOMETRY }) {
  return mount(CropOverlay, { props: { geometry: g } })
}

/** jsdom 无 PointerEvent 构造器：与 curve-editor.spec 同模式，用 MouseEvent 派发同名事件。 */
function pointer(type: string, x: number, y: number): MouseEvent {
  return new MouseEvent(type, {
    bubbles: true, cancelable: true, clientX: x, clientY: y,
  })
}

describe("CropOverlay", () => {
  it("renders toolbar, full-frame box, nine-grid lines and eight handles by default", () => {
    const w = mountOverlay()
    for (const t of ["crop-rotate-ccw", "crop-rotate-cw", "crop-reset", "crop-done"]) {
      expect(w.find(`[data-test="${t}"]`).exists()).toBe(true)
    }
    expect(w.findAll(".crop-vline")).toHaveLength(2)
    expect(w.findAll(".crop-hline")).toHaveLength(2)
    expect(w.findAll(".crop-handle")).toHaveLength(8)
    const box = w.get(".crop-box").attributes("style")
    expect(box).toContain("left: 0%")
    expect(box).toContain("width: 100%")
  })

  it("positions the box from displayRect so rotation swaps the visual rectangle", () => {
    const g: GeometryState = {
      rotation: 90,
      crop: { x: 0.2, y: 0.1, w: 0.5, h: 0.4 },
    }
    const w = mountOverlay(g)
    const r = displayRect(g)
    const style = w.get(".crop-box").attributes("style")
    expect(style).toContain(`left: ${r.x * 100}%`)
    expect(style).toContain(`top: ${r.y * 100}%`)
    expect(style).toContain(`width: ${r.w * 100}%`)
    expect(style).toContain(`height: ${r.h * 100}%`)
  })

  it("toolbar emits rotate direction, reset and exit", async () => {
    const w = mountOverlay()
    await w.get('[data-test="crop-rotate-cw"]').trigger("click")
    await w.get('[data-test="crop-rotate-ccw"]').trigger("click")
    expect(w.emitted("rotate")!.map((e) => e[0])).toEqual([1, -1])
    await w.get('[data-test="crop-reset"]').trigger("click")
    expect(w.emitted("reset")).toBeTruthy()
    await w.get('[data-test="crop-done"]').trigger("click")
    expect(w.emitted("exit")).toBeTruthy()
  })

  it("draws a new crop rect by dragging on the overlay outside the box", async () => {
    const w = mountOverlay()
    stubRect(w)
    const root = w.get('[data-test="crop-overlay"]')
    await root.element.dispatchEvent(pointer("pointerdown", 10, 10))
    await root.element.dispatchEvent(pointer("pointermove", 60, 60))
    await root.element.dispatchEvent(pointer("pointerup", 60, 60))
    const g = w.emitted("update:geometry")!.at(-1)![0] as GeometryState
    expect(g.crop).not.toBeNull()
    // 默认几何下显示坐标即源坐标：框约 (0.1,0.1)→(0.6,0.6)
    expect(g.crop!.x).toBeCloseTo(0.1, 6)
    expect(g.crop!.y).toBeCloseTo(0.1, 6)
    expect(g.crop!.w).toBeCloseTo(0.5, 6)
    expect(g.crop!.h).toBeCloseTo(0.5, 6)
  })

  it("rejects draw gestures smaller than the 5% minimum edge", async () => {
    const w = mountOverlay()
    stubRect(w)
    const root = w.get('[data-test="crop-overlay"]')
    await root.element.dispatchEvent(pointer("pointerdown", 50, 50))
    await root.element.dispatchEvent(pointer("pointermove", 52, 52))
    expect(w.emitted("update:geometry")).toBeFalsy()
  })

  it("se handle drag resizes the crop and clamps to the unit bounds", async () => {
    const g: GeometryState = {
      rotation: 0,
      crop: { x: 0.2, y: 0.2, w: 0.6, h: 0.6 },
    }
    const w = mountOverlay(g)
    stubRect(w)
    const se = w.get('[data-handle="se"]')
    await se.element.dispatchEvent(pointer("pointerdown", 80, 80))
    await w.get('[data-test="crop-overlay"]').element
      .dispatchEvent(pointer("pointermove", 95, 95))
    // 不做 syncGeometry：props 保持原始 .6 裁剪，下面的钳位断言才能以原矩形为基准
    // 显示 (.95,.95) 经 displayToSource 映进裁剪区：源点 = .2+.6*.95 = .77，
    // se 拖到 (.77,.77) → 新矩形 (.2,.2,.57,.57)
    const updated = w.emitted("update:geometry")!.at(-1)![0] as GeometryState
    expect(updated.crop!.x).toBeCloseTo(0.2, 6)
    expect(updated.crop!.y).toBeCloseTo(0.2, 6)
    expect(updated.crop!.w).toBeCloseTo(0.57, 6)
    expect(updated.crop!.h).toBeCloseTo(0.57, 6)

    // 继续拖出显示边界：显示点钳到 (1,1) → 源 (.8,.8)，不出界、不出负宽
    await w.get('[data-test="crop-overlay"]').element
      .dispatchEvent(pointer("pointermove", 140, 140))
    const clamped = w.emitted("update:geometry")!.at(-1)![0] as GeometryState
    expect(clamped.crop!.x + clamped.crop!.w).toBeLessThanOrEqual(1)
    expect(clamped.crop!.y + clamped.crop!.h).toBeLessThanOrEqual(1)
    expect(clamped.crop!.w).toBeCloseTo(0.6, 6)
  })

  it("box body drag translates the crop and clamps at the bounds", async () => {
    const g: GeometryState = {
      rotation: 0,
      crop: { x: 0.2, y: 0.2, w: 0.6, h: 0.6 },
    }
    const w = mountOverlay(g)
    stubRect(w)
    const box = w.get(".crop-box")
    await box.element.dispatchEvent(pointer("pointerdown", 50, 50))
    await w.get('[data-test="crop-overlay"]').element
      .dispatchEvent(pointer("pointermove", 80, 80))
    const moved = w.emitted("update:geometry")!.at(-1)![0] as GeometryState
    // 起手显示 (.5,.5)→源 (.5,.5)；移动到显示 (.8,.8)→源 (.68,.68)，源空间位移 .18；
    // .2+.18=.38 未撞 1-.6=.4 的边，宽高保持 .6
    expect(moved.crop!.x).toBeCloseTo(0.38, 6)
    expect(moved.crop!.y).toBeCloseTo(0.38, 6)
    expect(moved.crop!.w).toBeCloseTo(0.6, 6)
    expect(moved.crop!.h).toBeCloseTo(0.6, 6)
  })

  it("keeps crop in source space when rotated 90 (handle math goes through displayToSource)", async () => {
    const g: GeometryState = {
      rotation: 90,
      crop: { x: 0.2, y: 0.2, w: 0.6, h: 0.6 },
    }
    const w = mountOverlay(g)
    stubRect(w)
    // 视觉 se 手柄拖到显示右下角：源坐标经 90° 反演，crop 仍为合法源空间矩形
    const se = w.get('[data-handle="se"]')
    await se.element.dispatchEvent(pointer("pointerdown", 80, 80))
    await w.get('[data-test="crop-overlay"]').element
      .dispatchEvent(pointer("pointermove", 90, 90))
    const out = w.emitted("update:geometry")!.at(-1)![0] as GeometryState
    expect(out.rotation).toBe(90)
    expect(out.crop).not.toBeNull()
    for (const v of [out.crop!.x, out.crop!.y, out.crop!.w, out.crop!.h]) {
      expect(v).toBeGreaterThanOrEqual(0)
      expect(v).toBeLessThanOrEqual(1)
    }
    expect(out.crop!.x + out.crop!.w).toBeLessThanOrEqual(1)
    expect(out.crop!.y + out.crop!.h).toBeLessThanOrEqual(1)
  })

  it("suppresses native gestures on every pointerdown (preventDefault)", () => {
    const w = mountOverlay()
    stubRect(w)
    const ev = pointer("pointerdown", 50, 50)
    w.get('[data-test="crop-overlay"]').element.dispatchEvent(ev)
    expect(ev.defaultPrevented).toBe(true)
  })
})
```

- [x] **Step 2: 跑红**

Run: `cd frontend && npx vitest run src/tests/crop-overlay.spec.ts`
Expected: FAIL（组件不存在）。

- [x] **Step 3: 实现 CropOverlay.vue**

创建 `frontend/src/components/editor/CropOverlay.vue`：

```vue
<template>
  <div
    class="crop-overlay"
    data-test="crop-overlay"
    @pointerdown="onOverlayPointerDown"
    @pointermove="onPointerMove"
    @pointerup="onPointerUp"
    @pointercancel="onPointerUp"
    @contextmenu.prevent
  >
    <div class="crop-toolbar" @pointerdown.stop>
      <button type="button" data-test="crop-rotate-ccw" @click.stop="emit('rotate', -1)">
        左旋 90°
      </button>
      <button type="button" data-test="crop-rotate-cw" @click.stop="emit('rotate', 1)">
        右旋 90°
      </button>
      <button type="button" data-test="crop-reset" @click.stop="emit('reset')">复位</button>
      <button type="button" data-test="crop-done" @click.stop="emit('exit')">完成</button>
    </div>

    <div
      class="crop-box"
      :style="boxStyle"
      @pointerdown.stop="onBoxPointerDown"
    >
      <div v-for="i in 2" :key="`v${i}`" class="crop-vline" :style="vlineStyle(i)"></div>
      <div v-for="i in 2" :key="`h${i}`" class="crop-hline" :style="hlineStyle(i)"></div>
      <div
        v-for="h in HANDLES"
        :key="h.key"
        class="crop-handle"
        :data-handle="h.key"
        :style="handleStyle(h)"
        @pointerdown.stop="onHandlePointerDown($event, h)"
      ></div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, ref } from "vue"
import {
  displayRect,
  displayToSource,
  type CropRect,
  type GeometryState,
} from "../../lib/adjustments/geometry"

const props = defineProps<{ geometry: GeometryState }>()
const emit = defineEmits<{
  (e: "update:geometry", g: GeometryState): void
  (e: "rotate", dir: 1 | -1): void
  (e: "reset"): void
  (e: "exit"): void
}>()

/** 最小裁剪边长（源归一化）；小于该尺寸的手势帧直接丢弃。 */
const MIN_CROP = 0.05
const FULL_CROP: CropRect = { x: 0, y: 0, w: 1, h: 1 }

interface HandleDef {
  key: string
  hx: -1 | 0 | 1
  hy: -1 | 0 | 1
}
/** 8 个手柄：四角 + 四边中点；hx/hy 标识该手柄拖动哪几条边。 */
const HANDLES: HandleDef[] = [
  { key: "nw", hx: -1, hy: -1 }, { key: "n", hx: 0, hy: -1 }, { key: "ne", hx: 1, hy: -1 },
  { key: "e", hx: 1, hy: 0 }, { key: "se", hx: 1, hy: 1 }, { key: "s", hx: 0, hy: 1 },
  { key: "sw", hx: -1, hy: 1 }, { key: "w", hx: -1, hy: 0 },
]

type Drag =
  | { kind: "draw"; sx0: number; sy0: number }
  | { kind: "move"; sx0: number; sy0: number; orig: CropRect }
  | { kind: "handle"; h: HandleDef }

const rootEl = ref<HTMLElement | null>(null)
let drag: Drag | null = null

const boxStyle = computed(() => {
  const r = displayRect(props.geometry)
  return {
    left: `${r.x * 100}%`,
    top: `${r.y * 100}%`,
    width: `${r.w * 100}%`,
    height: `${r.h * 100}%`,
  }
})

function vlineStyle(i: number): Record<string, string> {
  const r = displayRect(props.geometry)
  return {
    left: `${(r.x + (r.w * i) / 3) * 100}%`,
    top: `${r.y * 100}%`,
    height: `${r.h * 100}%`,
  }
}

function hlineStyle(i: number): Record<string, string> {
  const r = displayRect(props.geometry)
  return {
    top: `${(r.y + (r.h * i) / 3) * 100}%`,
    left: `${r.x * 100}%`,
    width: `${r.w * 100}%`,
  }
}

function handleStyle(h: HandleDef): Record<string, string> {
  const r = displayRect(props.geometry)
  const left = r.x + (h.hx === -1 ? 0 : h.hx === 1 ? r.w : r.w / 2)
  const top = r.y + (h.hy === -1 ? 0 : h.hy === 1 ? r.h : r.h / 2)
  return { left: `${left * 100}%`, top: `${top * 100}%` }
}

const clamp01 = (v: number): number => Math.min(1, Math.max(0, v))

/** 指针事件 → 源图归一化坐标（旋转轴交换由 displayToSource 统一吸收）。 */
function toSource(e: PointerEvent): [number, number] {
  const el = rootEl.value ?? (e.currentTarget as HTMLElement)
  const rect = el.getBoundingClientRect()
  const dx = clamp01((e.clientX - rect.left) / rect.width)
  const dy = clamp01((e.clientY - rect.top) / rect.height)
  return displayToSource(props.geometry, dx, dy)
}

/** 规整矩形：允许翻转、钳边界、最小边守卫；不合法返回 null（调用方丢弃该帧）。 */
function normalizeCrop(x0: number, y0: number, x1: number, y1: number): CropRect | null {
  const ax0 = clamp01(Math.min(x0, x1))
  const ax1 = clamp01(Math.max(x0, x1))
  const ay0 = clamp01(Math.min(y0, y1))
  const ay1 = clamp01(Math.max(y0, y1))
  if (ax1 - ax0 < MIN_CROP || ay1 - ay0 < MIN_CROP) return null
  return { x: ax0, y: ay0, w: ax1 - ax0, h: ay1 - ay0 }
}

function emitCrop(c: CropRect | null): void {
  if (!c) return
  emit("update:geometry", { ...props.geometry, crop: c })
}

function capture(e: PointerEvent, el: HTMLElement): void {
  e.preventDefault()
  el.setPointerCapture?.(e.pointerId)
}

function onOverlayPointerDown(e: PointerEvent): void {
  // 裁剪框/工具条已 .stop，走到这里的都是框外拖框手势
  capture(e, e.currentTarget as HTMLElement)
  rootEl.value = e.currentTarget as HTMLElement
  const [sx, sy] = toSource(e)
  drag = { kind: "draw", sx0: sx, sy0: sy }
}

function onBoxPointerDown(e: PointerEvent): void {
  capture(e, e.currentTarget as HTMLElement)
  rootEl.value = (e.currentTarget as HTMLElement).closest(".crop-overlay") as HTMLElement
  const [sx, sy] = toSource(e)
  // crop=null 时裁剪框满幅、不存在「框外」区域：在框体起手即新建拖框，
  // 已有裁剪时框体起手才是平移
  if (props.geometry.crop === null) {
    drag = { kind: "draw", sx0: sx, sy0: sy }
    return
  }
  drag = {
    kind: "move",
    sx0: sx,
    sy0: sy,
    orig: { ...props.geometry.crop },
  }
}

function onHandlePointerDown(e: PointerEvent, h: HandleDef): void {
  capture(e, e.currentTarget as HTMLElement)
  rootEl.value = (e.currentTarget as HTMLElement).closest(".crop-overlay") as HTMLElement
  drag = { kind: "handle", h }
}

function onPointerMove(e: PointerEvent): void {
  if (!drag) return
  const [px, py] = toSource(e)
  if (drag.kind === "draw") {
    emitCrop(normalizeCrop(drag.sx0, drag.sy0, px, py))
    return
  }
  if (drag.kind === "move") {
    const nx = clamp01(drag.orig.x + (px - drag.sx0))
    const ny = clamp01(drag.orig.y + (py - drag.sy0))
    // 钳制保证不越界（宽高不变，clamp 到 1-w/1-h）
    const cx = Math.min(nx, 1 - drag.orig.w)
    const cy = Math.min(ny, 1 - drag.orig.h)
    emitCrop({ x: cx, y: cy, w: drag.orig.w, h: drag.orig.h })
    return
  }
  // handle：固定对边，拖哪边改哪边
  const base = props.geometry.crop ?? FULL_CROP
  let x0 = base.x
  let y0 = base.y
  let x1 = base.x + base.w
  let y1 = base.y + base.h
  if (drag.h.hx === -1) x0 = px
  if (drag.h.hx === 1) x1 = px
  if (drag.h.hy === -1) y0 = py
  if (drag.h.hy === 1) y1 = py
  emitCrop(normalizeCrop(x0, y0, x1, y1))
}

function onPointerUp(): void {
  drag = null
}
</script>

<style scoped>
.crop-overlay {
  position: absolute; inset: 0;
  /* 框外半透明遮罩：裁剪框本身不继承暗化 */
  background: rgba(0, 0, 0, 0.35);
  touch-action: none;
  user-select: none;
  -webkit-user-select: none;
}
.crop-toolbar {
  position: absolute; top: 8px; left: 50%; transform: translateX(-50%);
  display: flex; gap: 6px; z-index: 3;
  background: rgba(20, 20, 20, 0.9); border-radius: 6px; padding: 4px 6px;
}
.crop-toolbar button {
  background: #2a2a2a; color: #eee; border: 1px solid #555;
  border-radius: 4px; padding: 3px 10px; font-size: 12px; cursor: pointer;
}
.crop-box {
  position: absolute;
  border: 1px dashed #fff;
  box-shadow: 0 0 0 1px rgba(0, 0, 0, 0.6);
  cursor: move;
}
.crop-vline {
  position: absolute; width: 0; border-left: 1px solid rgba(255, 255, 255, 0.55);
  top: 0; bottom: 0;
}
.crop-hline {
  position: absolute; height: 0; border-top: 1px solid rgba(255, 255, 255, 0.55);
  left: 0; right: 0;
}
.crop-handle {
  position: absolute; width: 12px; height: 12px;
  background: #fff; border: 1px solid #333; border-radius: 2px;
  transform: translate(-50%, -50%);
  z-index: 2;
}
</style>
```

注意：模板根节点需要承接 `rootEl`  ref——实现中 `onOverlayPointerDown` 已把 `currentTarget` 赋给 `rootEl.value`，因此无需 template ref；若 vue-tsc 对未使用的 `rootEl` 初始化报忧，保留声明（它在 toSource 中被读取）。

- [x] **Step 4: 跑绿 + 类型检查**

Run: `cd frontend && npx vitest run src/tests/crop-overlay.spec.ts`
Expected: PASS（9 个用例全绿）。
Run: `cd frontend && npx vue-tsc --noEmit`
Expected: 无错误。

- [x] **Step 5: Commit**

```bash
git add frontend/src/components/editor/CropOverlay.vue frontend/src/tests/crop-overlay.spec.ts
git commit -m "feat(adjust): CropOverlay 裁剪覆盖层（九宫格/8 手柄/拖框/旋转复位）"
```

---

## Task 6: FilterPreviewView 接线（wrap、覆盖层、几何卡片、rAF、按住看原图绕过几何）

> **真机冒烟导出帧接线（2026-12-13）**：onDownload 与 onDownloadOriginal 在 render/exportJpeg 前调 `renderer.setExportGeometry(geometry.value)`，finally 先同步帧态再恢复纹理（顺序不能反，否则 setImage 重放会按完整几何把预览 backing 钉成裁剪尺寸），最后统一 render。两个视图 mock 同步补 setExportGeometry。
>
> **第四轮真机修正（2026-12-13，「完成」后预览不应用裁剪）**：spec §6.4 要求预览与导出同一变换，双态初版把预览永久剥离 crop，点完成只关 overlay，用户看不到裁剪结果。最终帧态与编辑状态挂钩：视图新增 `syncGeometryFrame()`——`cropMode=true`（编辑中）走 setGeometry 预览帧（完整画面+DOM 选区），`cropMode=false`（点完成/应用态）走 setExportGeometry 完整几何帧（预览直接呈现裁剪结果）；onCropToggle/onCropExit 切换时调用，全部复位、按住看原图恢复、两个下载 finally 统一走该函数；heldGeometry 死变量随之删除。回归两条：完成→setExportGeometry 且再进裁剪→setGeometry；完成态下载 finally 回应用帧（setGeometry 零调用）。
>
> **第五轮真机修正（2026-12-13，裁剪结果区域与选区不一致/纵向裁剪两侧黑边）**：根因是 CSS 盒比例与 canvas backing 脱钩——`.fp-canvas` 用 `max-width/max-height:100% + object-fit:contain`，而 wrap 是 `inline-flex`（高度 auto），canvas 的百分比 max-height 相对 auto 高度父级解析失效；纵向裁剪时 backing 变纵向（如 480×800），CSS 盒宽度停在物理像素、高度被舞台压缩成错误比例（实测 480×487），object-fit 把纵向内容 contain 进错误比例的盒，产生黑边且 wrap（overlay 定位基准）与画面内容错位。试过 flex:none、显式 aspect-ratio、inline-block、height:100% flex 等纯 CSS 组合均因「百分比高度需要确定包含块 + shrink-to-fit 需要 auto 高度」的循环依赖失败。最终方案（真机探针验证）：**JS 显式 contain**——视图新增 `fitCanvas()`，按 `stageEl.clientWidth/Height` 与 `canvas.width/height` 算 `min(sw/cw, sh/ch)` 缩放，直接写 `canvas.style.width/height`；ResizeObserver 观察舞台处理窗口/侧栏 resize；所有 backing 变化点（setImage 各入口、applyGeometry、syncGeometryFrame、档位切换）后调用，100% 档清空样式回物理像素。wrap 简化为 `position:relative; inline-flex` 的 shrink-to-fit 定位容器，与 canvas CSS 盒严格同盒，overlay 百分比定位零偏移。探针实测纵向裁剪 backing 480×800 → CSS 292×487（比例 0.60 精确）、wrap 同盒=true。

**Files:**
- Modify: `frontend/src/views/FilterPreviewView.vue`
- Modify: `frontend/src/tests/filter-preview-view.spec.ts`
- Modify: `frontend/src/tests/filter-preview-local.spec.ts`

**Interfaces:**
- 实施勘误（2026-12-13）：AdjustPanel 的「全部复位」按钮 disabled 原只看标量参数，纯几何脏状态下点击是空操作。给 AdjustPanel 加可选 `dirty?: boolean` prop，视图传 composable 的 `dirty`（含曲线+几何），destructure 同步补 `dirty`。**Boolean prop 缺省被 Vue 转成 `false` 而非 `undefined`（`??` 与 `=== undefined` 都救不回来），最终方案是 `withDefaults(defineProps<...>(), { dirty: undefined })` 显式钉默认 undefined，再用 `props.dirty === undefined ? 标量计算 : props.dirty` 回退。**
- Consumes：Task 3 `renderer.setGeometry`、Task 4 composable 的 `geometry/resetGeometry`、Task 5 CropOverlay 事件、Task 1 `rotateCw/rotateCcw/DEFAULT_GEOMETRY`。
- Produces：裁剪模式 `cropMode` ref；几何卡片（data-test="crop-toggle"）；canvas 外包 `.fp-canvas-wrap`；100% 档隐藏覆盖层（几何仍生效）；全部复位与按住看原图联动几何。

- [x] **Step 1: 两个视图测试 mock 补 setGeometry**

`frontend/src/tests/filter-preview-view.spec.ts` 的 MockRenderer 类在 `precomputeClarity = vi.fn()` 之后加：

```ts
    setGeometry = vi.fn()
```

`frontend/src/tests/filter-preview-local.spec.ts` 的 MockRenderer 类同样位置加同一行。

- [x] **Step 2: 先写图库模式失败测试**

`frontend/src/tests/filter-preview-view.spec.ts` 末尾（最后一个用例之后、describe 闭合之前）追加：

```ts
  it("几何：裁剪开关挂载/卸载 CropOverlay，100% 档隐藏覆盖层", async () => {
    stubLandscapeImage()
    stubUrl()
    vi.stubGlobal("fetch", lutsAwareFetch())
    const w = mount(FilterPreviewView)
    await flushPromises()
    await w.findAll('[data-test="side-tab"]')[1].trigger("click")
    await flushPromises()
    expect(w.findComponent({ name: "CropOverlay" }).exists()).toBe(false)

    await w.get('[data-test="crop-toggle"]').trigger("click")
    await flushPromises()
    expect(w.findComponent({ name: "CropOverlay" }).exists()).toBe(true)
    expect(w.get('[data-test="crop-toggle"]').text()).toContain("退出裁剪")

    // 进 100% 档：覆盖层隐藏（几何仍在渲染器上），回适屏重新出现
    await w.get('[data-test="preview-tier"]').trigger("click")
    await flushPromises()
    expect(w.findComponent({ name: "CropOverlay" }).exists()).toBe(false)
    await w.get('[data-test="preview-tier"]').trigger("click")
    await flushPromises()
    expect(w.findComponent({ name: "CropOverlay" }).exists()).toBe(true)

    await w.get('[data-test="crop-done"]').trigger("click")
    expect(w.findComponent({ name: "CropOverlay" }).exists()).toBe(false)
    vi.unstubAllGlobals()
  })

  it("几何：覆盖层旋转/复位/更新事件经 geometry.ts 进入渲染器 setGeometry", async () => {
    vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
      cb(0); return 1
    })
    stubLandscapeImage()
    vi.stubGlobal("fetch", lutsAwareFetch())
    const w = mount(FilterPreviewView)
    await flushPromises()
    const r = instances()[0]
    await w.findAll('[data-test="side-tab"]')[1].trigger("click")
    await w.get('[data-test="crop-toggle"]').trigger("click")
    await flushPromises()

    await w.get('[data-test="crop-rotate-cw"]').trigger("click")
    let g = r.setGeometry.mock.calls.at(-1)[0]
    expect(g.rotation).toBe(90)
    await w.get('[data-test="crop-rotate-ccw"]').trigger("click")
    g = r.setGeometry.mock.calls.at(-1)[0]
    expect(g.rotation).toBe(0)

    // 裁剪更新（rAF 已同步化）
    const overlay = w.findComponent({ name: "CropOverlay" })
    overlay.vm.$emit("update:geometry", {
      rotation: 0, crop: { x: 0.1, y: 0.1, w: 0.5, h: 0.5 },
    })
    await flushPromises()
    g = r.setGeometry.mock.calls.at(-1)[0]
    expect(g.crop).toEqual({ x: 0.1, y: 0.1, w: 0.5, h: 0.5 })

    // 复位按钮回默认几何
    await w.get('[data-test="crop-reset"]').trigger("click")
    g = r.setGeometry.mock.calls.at(-1)[0]
    expect(g).toEqual({ rotation: 0, crop: null })
    vi.unstubAllGlobals()
  })

  it("几何：全部复位把 DEFAULT_GEOMETRY 同步给渲染器", async () => {
    vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
      cb(0); return 1
    })
    stubLandscapeImage()
    vi.stubGlobal("fetch", lutsAwareFetch())
    const w = mount(FilterPreviewView)
    await flushPromises()
    const r = instances()[0]
    await w.findAll('[data-test="side-tab"]')[1].trigger("click")
    await w.get('[data-test="crop-toggle"]').trigger("click")
    await w.get('[data-test="crop-rotate-cw"]').trigger("click")
    expect(r.setGeometry.mock.calls.at(-1)[0].rotation).toBe(90)

    await w.get('[data-test="reset-all"]').trigger("click")
    await flushPromises()
    expect(r.setGeometry.mock.calls.at(-1)[0]).toEqual({ rotation: 0, crop: null })
    vi.unstubAllGlobals()
  })

  it("几何：按住看原图临时传 DEFAULT_GEOMETRY，松开恢复裁剪几何", async () => {
    stubLandscapeImage()
    vi.stubGlobal("fetch", lutsAwareFetch())
    const w = mount(FilterPreviewView)
    await flushPromises()
    const r = instances()[0]
    await w.findAll('[data-test="side-tab"]')[1].trigger("click")
    await w.get('[data-test="crop-toggle"]').trigger("click")
    await w.get('[data-test="crop-rotate-cw"]').trigger("click")
    const held = r.setGeometry.mock.calls.at(-1)[0]
    expect(held.rotation).toBe(90)

    const holdBtn = w.findAll("button").find((b) => b.text().includes("按住看原图"))!
    await holdBtn.trigger("pointerdown")
    expect(r.setGeometry.mock.calls.at(-1)[0]).toEqual({ rotation: 0, crop: null })
    await holdBtn.trigger("pointerup")
    expect(r.setGeometry.mock.calls.at(-1)[0]).toBe(held)
    vi.unstubAllGlobals()
  })
```

- [x] **Step 3: 跑红**

Run: `cd frontend && npx vitest run src/tests/filter-preview-view.spec.ts src/tests/filter-preview-local.spec.ts`
Expected: FAIL（无 crop-toggle/CropOverlay/setGeometry 调用）；本地模式既有用例保持绿（mock 方法已补）。

- [x] **Step 4: 视图实现——模板与脚本**

`frontend/src/views/FilterPreviewView.vue` 按下述各点修改：

(a) 模板：canvas 包一层 wrap 并挂 CropOverlay。把现有 `<canvas ...></canvas>` 整块替换为：

```html
        <div
          class="fp-canvas-wrap"
          :class="{ 'is-full': previewTier === 'full' }"
          :style="previewTier === 'full'
            ? { transform: `translate(${panX}px, ${panY}px)` }
            : undefined"
        >
          <canvas
            ref="canvasEl"
            class="fp-canvas"
            @pointerdown="onPanStart"
            @pointermove="onPanMove"
            @pointerup="onPanEnd"
            @pointercancel="onPanEnd"
          ></canvas>
          <!-- 裁剪覆盖层仅适屏档挂载：100% 档平移浏览时隐藏，几何效果仍由 shader 承担 -->
          <CropOverlay
            v-if="cropMode && rendererReady && previewTier === 'fit'"
            :geometry="geometry"
            @update:geometry="onGeometryUpdate"
            @rotate="onGeometryRotate"
            @reset="onGeometryReset"
            @exit="cropMode = false"
          />
        </div>
```

（canvas 上原有的 `:class`/`:style` 平移样式迁移到 wrap；pan 事件保留在 canvas。）

(b) 调整 tab 模板内，`<CurveEditor ... />` 之后插入几何卡片：

```html
            <section class="geom-card">
              <div class="geom-head">
                <span>几何</span>
                <button
                  type="button"
                  class="geom-toggle"
                  data-test="crop-toggle"
                  :disabled="!rendererReady"
                  @click="cropMode = !cropMode"
                >{{ cropMode ? "退出裁剪" : "裁剪" }}</button>
              </div>
              <p v-if="cropMode" class="geom-hint">画面上拖框新建裁剪，拖框体移动、拖手柄缩放；工具条旋转与复位</p>
            </section>
```

(c) script import 区加：

```ts
import CropOverlay from "../components/editor/CropOverlay.vue"
import {
  DEFAULT_GEOMETRY,
  rotateCcw,
  rotateCw,
  type GeometryState,
} from "../lib/adjustments/geometry"
```

(d) composable 解构补 `geometry` 与 `resetGeometry`：

```ts
const {
  params: adjustParams,
  curves,
  geometry,
  scheduleRender,
  resetField,
  resetGroup,
  resetAll: resetAdjustments,
  resetChannel,
  resetGeometry,
} = useAdjustments()
```

(e) `heldParams` 旁加几何暂存与裁剪模式：

```ts
/** 按住看原图期间暂存的几何，松开时整体恢复（geometry 只整体替换不改写，存引用即可） */
const heldGeometry = ref<GeometryState>({ ...DEFAULT_GEOMETRY })
/** 裁剪模式：仅控制 CropOverlay 挂载，几何参数本身不受模式开关影响 */
const cropMode = ref(false)
```

实施勘误（2026-12-13）：brief 初稿写深拷贝（`crop: {...}`），但按住测试以 `toBe` 断言松开时回传同一引用；composable 的 geometry 永远整体替换、从不在原对象上改写，故 holdStart 直接 `heldGeometry.value = geometry.value` 存引用，holdEnd 同引用回传。

(f) 在 `onResetAll` 函数内，`renderer?.setCurve(identityCurveLut())` 之后加一行：

```ts
  renderer?.setGeometry(geometry.value)
```

(g) `onCurveCommit` 附近新增三个几何处理函数：

```ts
// ---- 几何（裁剪/旋转）：状态在 composable，rAF 合并上传渲染器 ----
function applyGeometry(): void {
  if (disposed) return
  renderer?.setGeometry(geometry.value)
  renderer?.render(currentMix)
  scheduleHistogram()
}

function onGeometryUpdate(g: GeometryState): void {
  geometry.value = g
  scheduleRender(applyGeometry)
}

function onGeometryRotate(dir: 1 | -1): void {
  const next = dir === 1 ? rotateCw(geometry.value.rotation) : rotateCcw(geometry.value.rotation)
  geometry.value = { ...geometry.value, rotation: next }
  applyGeometry()
}

function onGeometryReset(): void {
  resetGeometry()
  applyGeometry()
}
```

(h) `holdStart` 内在 `heldParams.value = { ...adjustParams.value }` 之后加：

```ts
  heldGeometry.value = {
    rotation: geometry.value.rotation,
    crop: geometry.value.crop ? { ...geometry.value.crop } : null,
  }
  // 绕过几何：展示未裁剪/未旋转的完整原图
  renderer.setGeometry({ ...DEFAULT_GEOMETRY })
```

`holdEnd` 内在恢复曲线/参数之后、`renderer.render(heldMix)` 之前加：

```ts
  renderer.setGeometry(heldGeometry.value)
```

- [x] **Step 5: 视图实现——CSS**

`<style scoped>` 内 `.fp-canvas` 规则之后插入：

```css
/* canvas 包一层 shrink-to-fit 定位容器，裁剪覆盖层据此与画面像素盒对齐 */
.fp-canvas-wrap {
  position: relative;
  display: inline-flex;
  max-width: 100%;
  max-height: 100%;
}
.fp-canvas-wrap.is-full {
  max-width: none;
  max-height: none;
  cursor: grab;
  touch-action: none;
}
.fp-canvas-wrap.is-full:active {
  cursor: grabbing;
}
.geom-card {
  margin: 8px 12px;
  border: 1px solid #2e2e2e;
  border-radius: 8px;
  padding: 10px;
  background: rgba(255, 255, 255, 0.02);
  color: #eee;
  font-size: 13px;
}
.geom-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  color: #ccc;
}
.geom-toggle {
  background: transparent;
  border: 1px solid #555;
  color: #ccc;
  border-radius: 4px;
  padding: 2px 10px;
  font-size: 12px;
  cursor: pointer;
}
.geom-hint {
  margin: 8px 0 0;
  color: #888;
  font-size: 11px;
  line-height: 1.5;
}
```

同时把原 `.fp-canvas.is-full` 两条规则删除（已迁移到 wrap）；`.fp-canvas` 保留 `max-width/max-height/object-fit`。

- [x] **Step 6: 跑绿 + 全文件回归**

Run: `cd frontend && npx vitest run src/tests/filter-preview-view.spec.ts src/tests/filter-preview-local.spec.ts`
Expected: 全绿（既有 setImage 次数、档位、导出、清晰度用例不回归）。

- [x] **Step 7: 类型检查 + Commit**

Run: `cd frontend && npx vue-tsc --noEmit`
Expected: 无错误。

```bash
git add frontend/src/views/FilterPreviewView.vue frontend/src/tests/filter-preview-view.spec.ts frontend/src/tests/filter-preview-local.spec.ts
git commit -m "feat(adjust): 编辑器接线裁剪旋转（覆盖层/几何卡片/按住看原图绕过几何）"
```

---

## Task 7: 全量验证、真机 harness T9/T10 与收尾

**Files:**
- Modify（gitignored，不 commit）：`frontend/webgl-harness/main.ts`
- Create（gitignored，不 commit）：`.superpowers/sdd/phase5/run-webgl-harness.mjs`
- Modify（docs commit）：本计划文件复选框、memory

**Interfaces:** 无生产代码改动；本任务只做验证与收尾。

- [x] **Step 1: 全量单测 + 类型检查**

Run: `cd frontend && npx vitest run`
Expected: 全绿。**实测（2026-12-13）：89 个测试文件 / 752 个测试全绿** = 701 基线 + 51 新增（含真机冒烟四轮修复的 10 条回归：漂移闭环 2、包含块局部坐标 1、预览/导出双态 3、手柄二次抓取坐标空间 2、完成应用帧 2）。
Run: `cd frontend && npx vue-tsc --noEmit`
Expected: 无错误。

- [x] **Step 2: harness 增加 T9/T10**

`frontend/webgl-harness/main.ts` 文件头注释验证清单补：

```ts
 *  T9 旋转 90°：非方形源上 canvas 输出轴交换，GPU 像素 == sourceUvGl 参考（|diff|≤1）
 *  T10 裁剪与旋转+裁剪组合：输出像素尺寸正确、GPU == sourceUvGl 参考、复位后回源尺寸且与基线一致
```

在 T8 用例之后、`renderer.dispose()` 之前插入：

```ts
  // T9：旋转 90°（非方形 64×32 源，验证输出轴交换与 UV 仿射真机正确性）
  const rect = document.createElement("canvas")
  rect.width = 64
  rect.height = 32
  const rctx = rect.getContext("2d")!
  const rimg = rctx.createImageData(64, 32)
  for (let y = 0; y < 32; y++) {
    for (let x = 0; x < 64; x++) {
      const i = (y * 64 + x) * 4
      rimg.data[i] = (x * 4) & 255
      rimg.data[i + 1] = (y * 8) & 255
      rimg.data[i + 2] = ((x + y) * 2) & 255
      rimg.data[i + 3] = 255
    }
  }
  rctx.putImageData(rimg, 0, 0)
  const rectImg = await new Promise<HTMLImageElement>((resolve, reject) => {
    const im = new Image()
    im.onload = () => resolve(im)
    im.onerror = () => reject(new Error("rect image load failed"))
    im.src = rect.toDataURL()
  })
  const rect2d = document.createElement("canvas")
  rect2d.width = 64
  rect2d.height = 32
  rect2d.getContext("2d")!.drawImage(rectImg, 0, 0)
  const rectSource = rect2d.getContext("2d")!.getImageData(0, 0, 64, 32).data

  renderer.setImage(rectImg)
  const g90: GeometryState = { rotation: 90, crop: null }
  renderer.setGeometry(g90)
  // 轴交换：64×32 → 32×64
  const swapped = renderer.canvas.width === 32 && renderer.canvas.height === 64
  renderer.setAdjustments({ ...DEFAULT_PARAMS })
  renderer.render(0)
  const rotOut = readFlipped()
  let rotOver = 0
  for (let oy = 0; oy < 64; oy++) {
    for (let ox = 0; ox < 32; ox++) {
      // 输出像素中心的 GL 归一化坐标（+0.5 像素）
      const gu = (ox + 0.5) / 32
      const gv = 1 - (oy + 0.5) / 64
      const [su, sv] = sourceUvGl(g90, gu, gv)
      const sx = Math.min(63, Math.max(0, Math.round(su * 64 - 0.5)))
      const sy = Math.min(31, Math.max(0, Math.round((1 - sv) * 32 - 0.5)))
      const si = (sy * 64 + sx) * 4
      const oi = (oy * 32 + ox) * 4
      for (const ch of [0, 1, 2]) {
        if (Math.abs(rotOut[oi + ch] - rectSource[si + ch]) > 1) rotOver++
      }
    }
  }
  let rotError = 0
  let re90 = gl.getError()
  while (re90 !== 0) { rotError = re90; re90 = gl.getError() }
  record(
    "T9 旋转 90° 输出轴交换且 GPU 输出 == sourceUvGl 参考（|diff|≤1，无 GL 错误）",
    swapped && rotOver === 0 && rotError === 0,
    `canvas=${renderer.canvas.width}×${renderer.canvas.height}, 超差通道=${rotOver}, glError=${rotError}`,
  )

  // T10：裁剪（rotation=0）+ 旋转裁剪组合，再复位回源尺寸
  const crop: GeometryState = {
    rotation: 0,
    crop: { x: 0.25, y: 0.25, w: 0.5, h: 0.5 },
  }
  renderer.setGeometry(crop)
  const cropSizeOk = renderer.canvas.width === 32 && renderer.canvas.height === 16
  renderer.render(0)
  const cropOut = readFlipped()
  let cropOver = 0
  for (let oy = 0; oy < 16; oy++) {
    for (let ox = 0; ox < 32; ox++) {
      const gu = (ox + 0.5) / 32
      const gv = 1 - (oy + 0.5) / 16
      const [su, sv] = sourceUvGl(crop, gu, gv)
      const sx = Math.min(63, Math.max(0, Math.round(su * 64 - 0.5)))
      const sy = Math.min(31, Math.max(0, Math.round((1 - sv) * 32 - 0.5)))
      const si = (sy * 64 + sx) * 4
      const oi = (oy * 32 + ox) * 4
      for (const ch of [0, 1, 2]) {
        if (Math.abs(cropOut[oi + ch] - rectSource[si + ch]) > 1) cropOver++
      }
    }
  }

  const combo: GeometryState = {
    rotation: 270,
    crop: { x: 0.25, y: 0.25, w: 0.5, h: 0.5 },
  }
  renderer.setGeometry(combo)
  const comboSizeOk = renderer.canvas.width === 16 && renderer.canvas.height === 32
  renderer.render(0)
  const comboOut = readFlipped()
  let comboOver = 0
  for (let oy = 0; oy < 32; oy++) {
    for (let ox = 0; ox < 16; ox++) {
      const gu = (ox + 0.5) / 16
      const gv = 1 - (oy + 0.5) / 32
      const [su, sv] = sourceUvGl(combo, gu, gv)
      const sx = Math.min(63, Math.max(0, Math.round(su * 64 - 0.5)))
      const sy = Math.min(31, Math.max(0, Math.round((1 - sv) * 32 - 0.5)))
      const si = (sy * 64 + sx) * 4
      const oi = (oy * 16 + ox) * 4
      for (const ch of [0, 1, 2]) {
        if (Math.abs(comboOut[oi + ch] - rectSource[si + ch]) > 1) comboOver++
      }
    }
  }

  // 复位：canvas 回 64×32，输出与该源的零参数基线逐字节一致（dither 同坐标 hash）
  renderer.setGeometry({ ...DEFAULT_GEOMETRY })
  const restoredSizeOk = renderer.canvas.width === 64 && renderer.canvas.height === 32
  renderer.render(0)
  // 与 T2 同口径：dither ±0.5/255 会让约 1/3 通道翻转 1 个量化级，逐字节比较必失败；
  // 命名加 geom 前缀：T5 已在同函数作用域声明 restored/restoreMismatch，复用会编译报重复声明
  const geomRestored = readFlipped()
  let restoreOverOne = 0
  for (let p = 0; p < 64 * 32; p++) {
    for (const ch of [0, 1, 2]) {
      if (Math.abs(geomRestored[p * 4 + ch] - rectSource[p * 4 + ch]) > 1) restoreOverOne++
    }
  }
  record(
    "T10 裁剪/旋转组合输出尺寸与像素参考全对、复位回源尺寸且 dither 容差内恢复",
    cropSizeOk && cropOver === 0 && comboSizeOk && comboOver === 0 &&
      restoredSizeOk && restoreOverOne === 0,
    `裁剪尺寸=${cropSizeOk}, 裁剪超差=${cropOver}, 组合尺寸=${comboSizeOk}, 组合超差=${comboOver}, ` +
      `复位尺寸=${restoredSizeOk}, 复位超差通道=${restoreOverOne}`,
  )
```

harness 顶部 import 补：

```ts
import { DEFAULT_GEOMETRY, sourceUvGl, type GeometryState } from "../src/lib/adjustments/geometry"
```

说明：T10 复位对拍与 T2 同口径——逐通道 `|diff|>1` 计数必须为 0（dither ±0.5/255 只允许 1 个量化级差异；实施时实测逐字节不等的通道约占 1/3，故不能用逐字节相等或 1/4 字节阈值）。

- [x] **Step 3: 复制真机驱动到 phase5 目录（换端口）**

新建 `.superpowers/sdd/phase5/run-webgl-harness.mjs`，复制 `.superpowers/sdd/phase4/run-webgl-harness.mjs` 全文，仅改三处常量：

```js
const PORT = 5195
const CDP_PORT = 9338
// ...
"--user-data-dir=C:/Users/space/AppData/Local/Temp/edge-webgl-harness-phase5",
```

- [x] **Step 4: 跑真机 harness**

Run: `node .superpowers/sdd/phase5/run-webgl-harness.mjs`
Expected: T1–T10 全部 PASS，结论「全部通过 ✅」，无页面错误。失败时按 systematic-debugging 定位，不得改阈值放行；优先核对 geometry.ts 系数表与 GLSL sourceUv 的符号。

- [x] **Step 5: 真机手工冒烟（交用户执行或征得同意后驱动浏览器）**

清单（spec §11 与本 phase 相关项）：
- 图库 JPG 进编辑器 → 调整 tab → 裁剪：拖框、手柄缩放、框体移动、九宫格跟随；左旋/右旋四次回到原位；复位与完成。
- 旋转 90/270 后裁剪框位置随 displayRect 正确换位，手柄拖拽方向正确。
- 适屏/100% 切换：100% 档覆盖层隐藏、画面几何效果连续；回适屏覆盖层恢复。
- 1600 下载与原尺寸下载：导出像素尺寸 = 裁剪后尺寸（可用系统属性查看宽高），EXIF 回注不报错。
- 按住看原图：裁剪/旋转临时消失，松开完整恢复。
- 全部复位：滑块/曲线/几何一起归零。
- 本地拖图模式同样可用裁剪旋转。

- [x] **Step 6: 计划复选框回写与 memory 更新**

把本文件所有 `- [x]` 勾为 `- [x]`；更新 memory 文件 `frontend-adjustments-design.md`（Phase 5 完成状态、测试总数、harness T9/T10 结果、未 push 状态）。

- [x] **Step 7: docs commit**

```bash
git add docs/superpowers/plans/2026-12-13-phase5-crop-rotate.md
git commit -m "docs: Phase 5 计划复选框全部勾选（七任务闭环，真机 T1–T10 通过）"
```

---

## Self-Review（计划作者自检，2026-12-13）

**1. Spec 覆盖：**
- §6.1 阶段 1「裁剪/旋转 UV 变换（采样原图之前）」→ Task 1 系数表 + Task 2 GLSL sourceUv，main 首行 ✅
- §6.4 旋转与裁剪合为 shader 最前段 UV 变换、不重传纹理、预览导出同一变换、导出按裁剪后像素重设 canvas → Task 2/3，exportJpeg 继承不覆写、canvas backing 在 setGeometry/setImage 双路径适配 ✅
- §7 模块表 geometry 纯函数 + CropOverlay → Task 1/5；§11 纯函数测试「四角映射、四种旋转、裁剪后归一化」→ Task 1 四角往返 + 网格对拍 ✅
- §8.4 几何组（裁剪模式开关、左旋/右旋、复位）→ Task 5 工具条 + Task 6 几何卡片开关；九宫格 DOM 覆盖层不进 GL → Task 5 ✅
- §9.5 裁剪开启导出 canvas 裁剪后像素尺寸、颗粒坐标 hash 确定性 → Task 3 尺寸测试 + 颗粒仍采 gl_FragCoord（输出空间，天然确定）✅
- §6.1 阶段 12 晕影以裁剪后画面中心为圆心 → 保持 vignetteStage(v_uv) 并加测试锁定 ✅
- §11 fake-GL「裁剪导出时 canvas 宽高为裁剪后像素尺寸」「回归保护：不调新 API 行为不变」→ Task 3 两个专用用例 + 恒等 uniform 用例 ✅
- §11 CropOverlay 组件测试「拖拽归一化坐标、90° 旋转循环、复位」→ Task 5 九用例 ✅
- 清晰度与裁剪的交叉（spec 未明写但必然面对）：模糊图在源 UV 空间生成，clarityStage 必须改采 srcUv → Task 2 显式测试，默认几何零行为变化 ✅

**2. 占位符扫描：** 无 TBD/TODO；每个代码步骤含完整代码或精确锚点替换；Task 6 模板/CSS 给出完整替换块；harness T9/T10 为完整可粘贴代码。

**3. 类型/命名一致性：** `GeometryState/Rotation/CropRect/DEFAULT_GEOMETRY/isDefaultGeometry/rotateCw/rotateCcw/displayRect/displayToSource/uvTransform/sourceUvGl/outputPixelSize/UvTransform/IDENTITY_UV_TRANSFORM` 在七个 Task 中同名；uniform 名 `u_uv_m`/`u_uv_o` 在 geometry 注释、shader、renderer、测试四处锁步；事件名 `update:geometry/rotate/reset/exit` 与 data-test `crop-toggle/crop-rotate-ccw/crop-rotate-cw/crop-reset/crop-done` 在组件与视图测试中一致；渲染器方法 `setGeometry` 与两个视图 mock 同名。

**4. 已知边界（计划内显式接受）：** 100% 档不挂覆盖层（几何仍生效，回适屏可继续编辑）；裁剪最小边 5%；无自由角度旋转（spec 仅 0/90/180/270）；几何不入库、不持久化（spec §1 决策）。
