# Phase 3B：色调曲线编辑器与四通道 1D LUT 接线设计

**日期：** 2026-12-12
**状态：** 已评审（brainstorming 五项决策经用户确认），待写实施计划
**作用域：** 纯前端（`frontend/`），零新增 npm 依赖、后端零改动
**上游：** `docs/superpowers/specs/2026-12-12-frontend-adjustments-design.md`（总 spec，下称「主 spec」）§6.1 stage 9/13、§6.2、§7、§8.4、§12 分期 3
**前置：** Phase 3A 已在 `feat/raw-full-render` 完成（9 提交 e0ec715..da0b854，649 测试全绿）：14 槽参数、`curve.ts` 单调三次与 256 灰度 LUT、TS/GLSL 效果数学、AdjustRenderer unit2 曲线纹理与 `setCurve()`

## 1. 背景与目标

3A 把曲线的无头能力建完了：`monotoneCubic` 插值、256×1 RGBA8 烘焙、unit2 纹理上传、shader `curveStage`，但只有主曲线且无任何生产调用方——渲染器构造时上传恒等 LUT，画面永远透传。效果组四个滑块（去雾/晕影数量/晕影中点/颗粒）经通用 AdjustPanel 数据驱动已经即时生效。

3B 交付用户可见的曲线编辑闭环：

1. **CurveEditor.vue**：SVG 拖点编辑器，主/R/G/B 四个子通道，增点/拖点/删点/通道复位
2. **四通道 RGBA 打包 1D LUT**：一张 256×1 RGBA8 纹理承载主曲线（.a）与三通道曲线（.r/.g/.b），shader 每通道两次采样，落实主 spec §6.1 stage 9 的原始契约
3. **曲线状态与复位体系**：接入 useAdjustments，全部复位与「按住看原图」覆盖曲线
4. **颗粒亮度加权**：补齐主 spec §6.1 stage 13「随亮度加权」措辞（3A 实现为均匀加性噪声）

参数仍只存内存、关页面即丢弃（主 spec 既定决策不变）。

## 2. 非目标（本期明确不做）

- 清晰度（Phase 4，FBO 基础设施）、裁剪旋转（Phase 5）
- 曲线预设保存/导入导出、localStorage 持久化
- 曲线编辑器的键盘精细操作（方向键移点等）；本期只保证指针交互与基础可达性
- 直方图与曲线叠加显示（直方图面板维持现状）
- 后端任何改动；新 npm 依赖
- HSL 混色器、局部调整等主 spec §2 已排除项

## 3. 关键决策（brainstorming 用户裁定 2026-12-12）

| # | 决策点 | 结论 |
|---|---|---|
| 1 | 编辑器范围 | 主曲线 + R/G/B 四通道一次做全，对齐主 spec §7 `curve: {master,r,g,b}` |
| 2 | LUT 打包 | 单张 256×1 RGBA8：r/g/b 纹素 = 通道曲线、a 纹素 = 主曲线；unit2 不变，不占 unit3（unit3 按主 spec §6.2 预留给清晰度模糊图） |
| 3 | 控制点 y 约束 | 自由 y，仅约束 x 严格递增；允许非单调 y（反转类特效）。与主 spec §7「x 单调递增」明文一致，不额外强制 y |
| 4 | 状态归属 | 扩展 useAdjustments，曲线状态与 14 个标量参数同一个 composable，dirty/全部复位/按住绕过单点协调 |
| 5 | 颗粒加权 | 并入 3B：grainStage/grainDelta 改为随亮度加权，TS/GLSL 同构 |

## 4. 数据模型与纯函数

### 4.1 类型与默认值（`lib/adjustments/curve.ts` 扩展）

```ts
export interface CurvePoint { x: number; y: number }
export type CurveChannel = "master" | "r" | "g" | "b"
export interface CurveSet {
  master: CurvePoint[]
  r: CurvePoint[]
  g: CurvePoint[]
  b: CurvePoint[]
}
export const CURVE_CHANNELS: CurveChannel[] = ["master", "r", "g", "b"]
export const CURVE_POINT_LIMIT = 16
```

- `createDefaultCurveSet(): CurveSet`：四个通道各自独立的两点直线 `[{x:0,y:0},{x:1,y:1}]`（独立数组，避免共享引用）
- `isDefaultCurve(points: CurvePoint[]): boolean`：恰为两点且等于默认两点（容差 1e-12）
- `isDefaultCurveSet(set: CurveSet): boolean`：四通道全默认
- 保留 `CurvePoint / CURVE_LUT_SIZE=256 / monotoneCubic / identityCurveLut`
- `monotoneCubic` 的 y 单调不减前置条件**降级为文档说明**：自由 y 决策下不做运行时校验；Fritsch–Carlson 圆条件对任意 y 仍是合法的保形 Hermite 插值（抑制过冲），烘焙端字节 clamp 0..255 兜底。补非单调 y 测试：不抛错、输出全部落在 0..255

### 4.2 控制点编辑纯函数（新建 `lib/adjustments/curvePoints.ts`）

全部不可变更新（返回新数组，不改入参），坐标归一化 0..1：

```ts
/** 按 x 有序插入；与任一邻点 x 间距 < 0.005 或已达 16 点上限时返回原数组（拒绝）。 */
export function addPoint(points: CurvePoint[], p: CurvePoint): CurvePoint[]

/** 移动第 i 点：y 钳 0..1；x 钳在左右邻点之间保持严格递增；首尾端点 x 锁死 0/1（y 可动）。 */
export function movePoint(
  points: CurvePoint[], index: number, x: number, y: number,
): CurvePoint[]

/** 删除第 i 点；首尾端点禁止删除（返回原数组），保证定义域全覆盖。 */
export function removePoint(points: CurvePoint[], index: number): CurvePoint[]
```

边界常量：`CURVE_MIN_GAP = 0.005`。拒绝场景由返回值同一性（`===` 原数组）表达，调用方据此决定是否提示；不抛异常、不弹 UI（纯函数不碰 DOM）。

### 4.3 RGBA 打包烘焙（`curve.ts` 改造）

```ts
/** 四通道烘焙为 256x1 RGBA8：r/g/b=通道曲线字节，a=主曲线字节。 */
export function buildCurveSetLut(set: CurveSet): Uint8ClampedArray
```

- 每通道各自 `monotoneCubic` 插值，输入横坐标 `i/255`，输出 clamp 0..1 后 `Math.round(*255)`
- 纹素布局：`out[i*4+0]=r字节、+1=g、+2=b、+3=master字节`
- **恒等契约变更（3A→3B）**：`identityCurveLut()` 从「rgb=i、a=255」改为 **rgba 四通道均 = i**（第 i 纹素 a=i 而非 255）。3A 的灰度 `buildCurveLut(points)` 删除（无生产调用方），其旧测试改写为面向 `buildCurveSetLut` 的用例
- `createDefaultCurveSet()` 烘焙结果必须与 `identityCurveLut()` 字节级相等（测试锁定，保证默认状态透传）

## 5. Shader 与 TS 参考数学

### 5.1 GLSL curveStage 重写（`shaderChunks.ts`）

主 spec §6.1 stage 9「两次采样」：

```glsl
// 阶段 9：色调曲线，先主曲线(.a)后通道曲线(.r/.g/.b)，1D LUT 两级采样
vec3 curveStage(vec3 c) {
  float mr = texture(u_curve, vec2(c.r, 0.5)).a;
  float mg = texture(u_curve, vec2(c.g, 0.5)).a;
  float mb = texture(u_curve, vec2(c.b, 0.5)).a;
  return vec3(
    texture(u_curve, vec2(mr, 0.5)).r,
    texture(u_curve, vec2(mg, 0.5)).g,
    texture(u_curve, vec2(mb, 0.5)).b
  );
}
```

- 纹理参数沿用 3A：CLAMP_TO_EDGE + LINEAR，越界安全、相邻纹素线性插值
- 恒等 LUT（rgba=i）下两次采样级联严格恒等：`tex(x)=x` 嵌套仍为 x
- shader spec 加结构断言：主曲线采样 `.a` 先于通道 `.r/.g/.b`、共 6 次 `texture(u_curve,...)`、u_curve 声明仍在 unit2

### 5.2 TS 参考数学（`color.ts`）

与 GLSL 同构，纯函数可单测：

```ts
/** 在 RGBA 打包的 256 级 1D LUT 上查指定通道（0=r,1=g,2=b,3=a），输入输出 0..1。 */
export function evalCurveLutChannel(
  lut: Uint8ClampedArray, channel: 0 | 1 | 2 | 3, x: number,
): number

/** 两级曲线：先主曲线(a)再各通道(r/g/b)，镜像 GLSL curveStage。 */
export function applyCurveSet(lut: Uint8ClampedArray, rgb: Rgb): Rgb
```

- 3A 的 `evalCurveLut`（固定查红通道）由 `evalCurveLutChannel(lut, 0, x)` 取代，旧测试迁移
- 线性插值、输入 clamp、i+1 越界钳制沿用 3A 实现
- 恒等 LUT 下 `applyCurveSet` 输出与输入逐分量相等（测试锁定）

## 6. 颗粒亮度加权

主 spec §6.1 stage 13 原文「基于像素坐标的 hash 噪声，随亮度加权」。

- 新常量（TS/GLSL 逐值一致，测试锁定）：`GRAIN_LUMA_SHADOW = 0.5`
- 权重公式：`w = GRAIN_LUMA_SHADOW + (1 - GRAIN_LUMA_SHADOW) * luma`，即暗部半幅、亮部满幅、区间 [0.5, 1]
- GLSL `grainStage`：

```glsl
vec3 grainStage(vec2 fragCoord, vec3 c) {
  float amount = u_params[P_GRAIN_AMOUNT] / 100.0;
  float w = GRAIN_LUMA_SHADOW + (1.0 - GRAIN_LUMA_SHADOW) * lumaOf(c);
  float g = (hash21(fragCoord) - 0.5) * 2.0 * GRAIN_MAX * amount * w;
  return c + vec3(g);
}
```

- TS `grainDelta` 签名扩展为 `grainDelta(x, y, amount, luma): number`，同公式；零量纲恒等不变（amount=0 时 g=0，与权重无关）
- 确定性不变：仍无时间种子，同参数同输入导出字节可复现
- 测试：零量恒等、满量暗部（luma=0）幅度恰为亮部（luma=1）的一半、上界仍受 GRAIN_MAX 约束；GLSL 常量/公式结构断言同步

## 7. 状态管理（`useAdjustments.ts` 扩展）

```ts
const curves = ref<CurveSet>(createDefaultCurveSet())
function resetChannel(ch: CurveChannel): void  // 单通道回两点直线
function resetCurves(): void                    // 四通道全复位
// resetAll()：params 回 DEFAULT_PARAMS 且 curves 回 createDefaultCurveSet()
// dirty：14 个标量任一非零 OR 曲线集非默认
```

- `resetGroup` 维持现状（只管标量分组；曲线不属于任何滑块组，由 CurveEditor 自己的复位按钮与全部复位管辖）
- 补 3A 终审挂账：use-adjustments.spec 增加 `resetGroup("effect")` 直测
- 曲线状态不进 `u_params`（仍走纹理），composable 不直接碰渲染器，保持纯状态职责

## 8. CurveEditor.vue 组件

主 spec §7 模块表既定组件，新建 `components/editor/CurveEditor.vue`。

### 8.1 结构

- SVG 画布，`viewBox="0 0 1 1"`，`preserveAspectRatio="none"`；屏幕坐标 ↔ 归一化坐标用 `getBoundingClientRect()` 换算（x/y 均按各自维度线性映射，jsdom 下 rect 为 0 时测试以 stub 处理）
- 四个子 tab：主/R/G/B（`CurveChannel`），主曲线用白色、R/G/B 用对应色系描边
- 折线（polyline）连接当前通道控制点；每个控制点一个可拖拽小圆（含首尾端点）
- 通道级「复位」按钮（disabled 当该通道已默认）；背景对角虚线提示恒等线 y=x

### 8.2 交互

| 操作 | 行为 |
|---|---|
| 背景单击 | `addPoint`（点击坐标换算为归一化点）；被拒绝（间距/上限）时静默无变化 |
| 指针在控制点上按下并拖动 | `movePoint` 实时更新响应式点数据 → SVG 即时重绘；**拖拽过程不 commit、不上传纹理** |
| 指针抬起（pointerup） | emit 一次 `commit`，由视图层烘焙+上传 |
| 控制点双击 / 右键（contextmenu，preventDefault） | `removePoint`；首尾端点无反应 |
| 通道 tab 切换 | 只换显示通道，未 commit 的拖拽不允许跨通道（pointerup 先于 tab 点击） |
| 通道复位按钮 | emit `reset-channel` |

- Props：`curves: CurveSet`；Emits：`update:curves`（拖拽/增删后的新 CurveSet，不可变更新）、`commit`（pointerup/增点/删点/复位后）、`reset-channel`（通道名）
- 增点与删点立即改变数据并随 `commit` 上传（无拖拽中介态）；只有拖点走「拖动只改 SVG、松手才重建 LUT」（主 spec §6.3）
- 组件不持有渲染器、不知道 LUT 烘焙，只产出 CurveSet

## 9. FilterPreviewView 接线

- 调整 tab 内 AdjustPanel 下方挂载 `<CurveEditor>`，区块标题「色调曲线」
- 事件流：
  - `update:curves` → 写回 `curves.value`（响应式）
  - `commit` → `renderer.setCurve(buildCurveSetLut(curves.value))` → `renderer.render(currentMix)` → 尾随 150ms 直方图（沿用 scheduleHistogram）
  - `reset-channel` → `resetChannel(ch)` 后走同一 commit 通路
- `onResetAll`：滑块归零 + 曲线回默认 + 重传 `identityCurveLut()`（或等价的默认烘焙），一次 render
- **按住看原图扩展**（主 spec §8.4「绕过全部调整与 LUT」）：holdStart 额外暂存当前 LUT 并 `setCurve(identityCurveLut())`；holdEnd 恢复 `buildCurveSetLut(curves.value)`。与现有 setAdjustments(DEFAULT_PARAMS)、render(0) 同次序
- 组件挂载时若 curves 非默认（理论上不会，状态不持久化）不主动上传；渲染器构造已自带恒等 LUT
- 本地模式（?local=1）行为不变，曲线能力同样可用（纯前端）

## 10. 测试策略（vitest，无真实 GL）

### 纯函数单测（无 DOM/GL）

- `curvePoints.spec.ts`：增点有序插入、间距拒绝、16 点上限、移点 x 钳制与端点 x 锁死、y 钳 0..1、删点端点保护、不可变更新（入参不被修改）、拒绝时返回同一引用
- `adjustment-curve.spec.ts` 改造：RGBA 纹素布局（r/g/b/a 各归各位）、默认 CurveSet 与 identityCurveLut 字节相等、恒等 LUT 四通道均 i、非单调 y 不崩溃且字节不越界
- `adjustments-color.spec.ts`：evalCurveLutChannel 四通道、applyCurveSet 两级流程与恒等、grainDelta 新 luma 入参（暗半亮满、零量恒等、上界）
- `adjustments-shader.spec.ts`：curveStage 6 次采样与先 a 后 rgb 顺序、GRAIN_LUMA_SHADOW 常量 name=value 正则（沿用 3A 加固后的断言风格）、grainStage 含 lumaOf 加权

### 组件测试（@vue/test-utils）

- `curve-editor.spec.ts`：四 tab 渲染与切换、背景单击增点、拖点只发 update 不发 commit、pointerup 才 commit、双击/右键删点与端点保护、通道复位 disabled 态、坐标换算（stub getBoundingClientRect）
- `use-adjustments.spec.ts`：curves 默认值、resetChannel/resetCurves、resetAll 覆盖曲线、dirty 含曲线、resetGroup("effect")
- `adjust-panel.spec.ts` 等既有组件测试零回归
- FilterPreviewView 接线 spec（fake-GL 渲染器）：commit 触发 setCurve 的 texImage2D、全部复位重传恒等 LUT、按住看原图期间 setCurve 收到恒等 LUT 且松开恢复

### 渲染器

- 3A 的 adjust-renderer.spec 已锁 setCurve 尺寸校验/unit2/dispose；3B 不改 AdjustRenderer API，仅恒等 LUT 字节含义变化，补一条「identityCurveLut 第 i 纹素 a===i」断言

### 全局门禁

- 每个任务聚焦 spec 红→绿；最后一个任务跑全量 `npx vitest run` + `npx vue-tsc --noEmit`，现有 649 测试零回归
- 真机 GLSL 编译与拖动手感仍属人工冒烟（jsdom 不编译 shader、无真实指针布局），并入既有真机冒烟清单

## 11. 任务拆分预览（实施计划细化）

1. 曲线数据模型 + curvePoints 纯函数 + RGBA 烘焙（恒等契约变更、旧 buildCurveLut 测试迁移）
2. TS/GLSL 两级曲线采样改造（color.ts + shaderChunks + 双侧测试）
3. 颗粒亮度加权（GRAIN_LUMA_SHADOW，TS/GLSL 同构）
4. useAdjustments 曲线状态与复位体系（含 effect 组直测）
5. CurveEditor.vue 组件
6. FilterPreviewView 接线（commit 上传、全部复位、按住绕过）
7. 全量回归与恒等链终验

## 12. 风险与缓解

- **恒等 LUT 契约变化影响 3A 测试**：a 从 255 变 i，3A 相关断言在任务 1 一次性迁移；渲染器 API 与纹理尺寸不变，风险收敛在测试与烘焙函数
- **自由 y 产出反转曲线**：属用户显式操作；monotoneCubic 圆条件防过冲、字节 clamp 防越界，不会产生 NaN/纹理错误
- **SVG 坐标在 jsdom 无布局**：组件测试统一 stub `getBoundingClientRect`，真机手感进冒烟清单
- **拖拽期状态与 commit 不一致窗口**：组件内拖拽只改本地响应式点，pointerup 单次 commit；切 tab/卸载发生在拖拽中时以 pointerup/cancel 兜底（pointercancel 等同 pointerup 处理）
