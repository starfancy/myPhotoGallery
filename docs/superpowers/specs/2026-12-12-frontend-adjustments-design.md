# 前端单图调色（Lightroom 风格参数调整）设计

**日期：** 2026-12-12
**状态：** 已评审，待写实施计划
**作用域：** 纯前端（`frontend/`），零后端改动、零新增 npm 依赖

## 1. 背景与目标

在现有「风格滤镜」（3D LUT）能力之上，引入 Lightroom / Camera Raw 风格的**参数化单图调色**：用户在浏览器内对单张图片做曝光、白平衡、色调曲线、清晰度等调整，实时预览并下载处理后的 JPEG。所有计算在前端完成，修改后的图像可以下载，参数不入库、不回写原图。

### 已确认的关键决策

| 决策点 | 结论 |
|---|---|
| 入口形态 | 扩展现有 `/filter-preview` 页（FilterPreviewView），不新建路由 |
| 功能范围 | T1 十项 + T2 全部（曲线/去雾/晕影/颗粒/裁剪旋转）+ T3 中的清晰度 |
| RAW 导出 | 严格纯前端：RAW 以 1600 长边缩略图为编辑源，导出封顶 1600；不新增后端渲染端点 |
| 渲染架构 | 方案 A：单 fragment shader 集成管线，uniform 驱动 + 两张预计算纹理 |
| 参数持久化 | 仅内存，关页面即丢弃；不做预设保存、不做服务端存储 |

## 2. 非目标（本期明确不做）

- HSL 混色器（8 色相 × H/S/L）
- 局部调整（径向/渐变蒙版、笔刷）
- 锐化、降噪、镜头校正、色散校正
- RAW 域处理（demosaic、RAW 白平衡）——浏览器只能拿到 8-bit sRGB 像素
- 参数预设保存与同步（后续可用 localStorage 单独迭代）
- 服务端持久化、原图覆盖
- 任何后端改动与新 npm 依赖

## 3. 现状资产（复用基础）

| 资产 | 复用方式 |
|---|---|
| `lib/lutRenderer.ts`（WebGL2 渲染器） | 演进为调整+LUT 集成渲染器，旧 API 签名保持兼容 |
| `views/FilterPreviewView.vue` | 新增「调整」tab 与面板，画布/下载/本地模式整体保留 |
| `lib/exif.ts` `injectExif()` | 全尺寸导出继续回注 EXIF 并复位 Orientation |
| `lib/histogram.ts` | 新增「从 canvas/图像元素计算」入口，渲染函数 `drawHistogram` 直接复用 |
| 灯箱「风格滤镜」按钮 | 入口不变，打开的页面能力增强 |
| 全尺寸导出通路（`onDownloadOriginal`） | 模式沿用：拉原图 → 全分辨率换纹理 → 渲染 → toBlob → 回注 → 恢复预览 |

媒体端点约束：`/api/thumb/{sha1}?size=` 仅允许 200/400/600/1600；`/api/image/{id}` 对 RAW 返回原始字节（浏览器无法解码）。因此 RAW 的编辑源与导出上限均为 1600 长边。

## 4. 性能可行性

### 交互预览（1600 长边，约 1.7MP）

- 全部调整为逐像素 ALU 运算，整套 shader 约 50–80 条指令/像素；核显单次 draw 约 1–3ms，独显亚毫秒
- 滑块只改 uniform（一次 `uniform1fv`），不重传纹理、不重编译 shader；rAF 合并输入事件后稳定 60fps
- GPU 绘制不阻塞主线程，不需要 Web Worker

### 全尺寸导出（以 24MP 为例）

- `texImage2D` 上传约 96MB 解码图：50–150ms；全分辨率 draw：20–60ms；`toBlob` JPEG 编码（主线程 CPU，q0.95）：0.5–1.5s。该通路现有 LUT 全尺寸下载已在使用，风险已知
- 内存峰值约 300MB（解码图 + GL 纹理 + canvas backing + 输出 blob）。超过 40MP（RGBA ≈ 160MB+）时导出前弹确认提示，失败则告警并建议 1600 导出

### 实时直方图

独立小 canvas 以 400 长边重渲当前 shader 结果，再走 getImageData 统计；拖动期间 rAF + 150ms trailing 节流（约 7fps 上限），单次 5–10ms。不使用 `readPixels` 同步回读，避免 GPU 管线停顿。

### 固有精度局限

纹理为 RGBA8、运算在 sRGB 空间（非 Lightroom 的线性光/ProPhoto），强拉暗部存在色带风险：shader 输出前加 ±0.5/255 hash 抖动缓解。WebGL2 不可用时不做 CPU 回退（canvas2d 逐像素单次 100–300ms，不具交互性），沿用现有降级提示并禁用面板。

## 5. 渲染管线设计

### 5.1 Shader 阶段顺序（单个 fragment shader，sRGB 0–1 空间）

```text
1. 裁剪/旋转 UV 变换（在采样原图之前）
2. 采样原图
3. 色温/色调：RGB 增益（temp 反向拉 R/B）+ 绿品偏移（tint）
4. 曝光：rgb *= 2^EV
5. 高光/阴影/白色/黑色：亮度权重蒙版 + smoothstep 分区作用
6. 对比度：绕 0.5 枢轴 (c-0.5)*(1+k)+0.5
7. 自然饱和度/饱和度：luma 权重；vibrance 随当前彩度衰减（低彩度增益大）
8. 去雾：对比度+饱和度+微曝光联合的近似模型
9. 色调曲线：采样 256×1 RGBA 的 1D LUT（.r/.g/.b 通道曲线 + .a 主曲线，两次采样）
10. 清晰度：result_luma += clarity * (src_luma - blurred_luma)，模糊图来自预计算纹理
11. 3D LUT：现有 texture(u_lut) + u_mix 逻辑不变
12. 晕影：以裁剪后画面中心为圆心的径向压暗
13. 颗粒：基于像素坐标的 hash 噪声，随亮度加权（确定性，无时间种子）
14. 输出抖动：±0.5/255 hash → clamp 0..1
```

### 5.2 参数与纹理绑定

- 标量参数打包为 `uniform float u_params[N]`，参数索引在 `types.ts` 维护枚举，单次 `uniform1fv` 同步全部滑块
- 纹理单元固定分配：

| unit | 纹理 | 更新时机 |
|---|---|---|
| 0 | 原图 2D texture | 换图/全尺寸导出 |
| 1 | 3D LUT（现有） | 选择滤镜时 |
| 2 | 曲线 1D LUT（256×1 RGBA8） | 仅曲线控制点变化、松手时重建 |
| 3 | 清晰度模糊亮度图（长边 512，RGBA8） | 仅换图时预计算一次 |

### 5.3 预计算纹理

- **清晰度模糊图**：换图时把源图转亮度并降到长边 512，经两遍可分离高斯（水平/垂直各一遍 FBO pass）生成。清晰度是低频操作，512 分辨率足够；全尺寸导出复用同一张、LINEAR 放大，不做全分辨率模糊。仅需 WebGL2 普遍支持的 RGBA8 FBO 附件；framebuffer 不完整时清晰度降级 no-op（console 警告），其余功能不受影响
- **曲线 1D LUT**：`curve.ts` 纯函数把控制点插值为 256 项表，单调三次插值保证不反转；拖点过程只更新 SVG DOM，松手才重新上传纹理

### 5.4 裁剪与旋转

不重传纹理。旋转（0/90/180/270）与裁剪矩形（归一化 x/y/w/h）合为 shader 最前段的 UV 变换；预览与导出走同一变换。导出时按裁剪后像素尺寸重设 canvas backing，同一条 draw 通路出图。

## 6. 模块划分

| 模块 | 职责 | 可测性 |
|---|---|---|
| `lib/adjustments/types.ts` | `AdjustmentParams` 接口、`DEFAULT_PARAMS`、`u_params` 索引枚举、参数范围常量 | 纯数据，直接断言 |
| `lib/adjustments/curve.ts` | 控制点 → 256 项 LUT、单调三次插值、默认线性表 | 纯函数单测 |
| `lib/adjustments/color.ts` | luma、vibrance 权重、色温增益等 TS 参考实现，与 GLSL 数学逐项对应 | 纯函数单测 |
| `lib/adjustments/shaderChunks.ts` | 各阶段 GLSL chunk 字符串 + 完整 vertex/fragment 组装 | 字符串快照/包含断言 |
| `lib/adjustments/adjustRenderer.ts` | 由 LutRenderer 演进：保留 `setImage/loadLut/render/exportJpeg/dispose` 签名，新增 `setAdjustments()`、曲线上传、FBO 模糊预计算、裁剪感知导出 | fake-GL 调用断言 |
| `components/editor/AdjustPanel.vue` | 分组滑块（光效/颜色/效果/细节）、双击单项复位、分组复位、全部复位 | 组件测试 |
| `components/editor/CurveEditor.vue` | SVG 曲线编辑：增点/拖动/删除、主/R/G/B 子 tab | 组件测试 + 与 curve.ts 联测 |
| `components/editor/CropOverlay.vue` | 裁剪框 DOM 覆盖层、九宫格辅助线、90° 旋转、复位 | 组件测试 |

`LutRenderer` 的旧调用方（FilterPreviewView 小样条 `renderThumbs`、现有 lut-renderer 测试）依赖的行为必须不变：未调用 `setAdjustments` 时渲染结果与现状等价（参数为默认值时各阶段恒等）。

### AdjustmentParams 字段与范围

`CurvePoint` 为 `{ x: number; y: number }`，x/y 均归一化到 0..1，同一通道内 x 单调递增。

```ts
interface AdjustmentParams {
  exposure: number      // -2 .. +2（EV，步进 0.01）
  contrast: number      // -100 .. 100
  highlights: number    // -100 .. 100
  shadows: number       // -100 .. 100
  whites: number        // -100 .. 100
  blacks: number        // -100 .. 100
  temperature: number   // -100 .. 100（色温，负冷正暖）
  tint: number          // -100 .. 100（色调，负绿正品）
  vibrance: number      // -100 .. 100（自然饱和度）
  saturation: number    // -100 .. 100（饱和度）
  dehaze: number        // -100 .. 100
  clarity: number       // -100 .. 100
  vignetteAmount: number // -100 .. 100
  vignetteMidpoint: number // 0 .. 100
  grainAmount: number   // 0 .. 100
  rotation: 0 | 90 | 180 | 270
  crop: { x: number; y: number; w: number; h: number } | null // 归一化坐标
  curve: { master: CurvePoint[]; r: CurvePoint[]; g: CurvePoint[]; b: CurvePoint[] }
}
```

`DEFAULT_PARAMS` 中所有数值项为 0（晕影/颗粒同为 0 即无效果）、rotation 为 0、crop 为 null、曲线为首尾两点的线性表。默认值下 shader 输出与原 LutRenderer 等价。

## 7. UI 与交互

### 页面结构（FilterPreviewView 扩展）

- 左侧栏顶部新增 **滤镜 / 调整** 两个 tab，互斥切换；复用现有侧栏宽度拖拽手柄与窄屏折叠状态机；底部 LUT 滤镜条保持原样
- 灯箱「风格滤镜」按钮与本地拖图模式（`?local=1`）入口不变，两种模式下调整能力一致
- LUT 强度滑块与调整参数并存，链路固定为「参数调整 → 3D LUT（mix）→ 输出」

### 调整面板分组

| 分组 | 控件 |
|---|---|
| 光效 | 曝光、对比度、高光、阴影、白色、黑色 |
| 颜色 | 色温、色调、自然饱和度、饱和度 |
| 效果 | 去雾、晕影数量、晕影中点、颗粒数量 |
| 细节 | 清晰度 |
| 色调曲线 | CurveEditor（主曲线/R/G/B 子 tab，右键或双击删点） |
| 几何 | 裁剪模式开关、左旋/右旋 90°、复位 |

面板顶部嵌入实时直方图（调整后画面）。交互约定：

- 双击滑块复位单项；分组标题提供「复位本组」；面板顶部「全部复位」
- 现有「按住看原图」扩展为绕过全部调整与 LUT
- 滑块 `input` 只写 params，rAF 合并为每帧至多一次 `uniform1fv + draw`
- 裁剪框与九宫格辅助线为 DOM 覆盖层，不进 GL
- 下载文件名沿用 `{base}-{suffix}.jpg`，suffix 改为 `edited` / `edited-full`

## 8. 导出与数据流

1. **预览源**：图库模式 1600 缩略图；本地模式 object URL；RAW 同为 1600 缩略图
2. **1600 下载**：当前 canvas `toBlob(0.92)` → 本地模式经 `injectExif` 回注本地源 EXIF → 下载（现有逻辑）
3. **全尺寸下载**（仅可显示格式显示按钮，判断沿用灯箱 `DISPLAYABLE_ORIGINAL_RE` 对 `name` query 校验）。现状该按钮仅按 `!isLocal` 显示，RAW 场景点击后 `/api/image/{id}` 返回浏览器无法解码的原始字节、必然 alert 失败；本规则同时修复这个既有死按钮：
   - `fetch /api/image/{id}` 取原图字节 → `loadImage` → 全分辨率 `setImage`
   - 清晰度模糊图不重建（复用 512 预计算）；同一 params 渲染 → `toBlob(0.95)`
   - `injectExif(原图字节, 导出 JPEG)` 回注并复位 Orientation → 下载 → 恢复 1600 预览纹理
4. **RAW**：不显示全尺寸按钮，1600 导出为唯一通路
5. 裁剪开启时导出 canvas 按裁剪后像素尺寸分配；颗粒为坐标 hash 保证多次导出字节级趋势一致（同参数同输入结果确定）
6. 超 40MP 导出前确认；任何导出失败沿用现有 alert，不残留全屏尺寸状态

## 9. 边界与降级

- WebGL2 不可用：现有 fallback 文案 + 调整面板禁用
- FBO 不完整：清晰度 no-op + console 警告，其他调整正常
- 直方图计算失败：静默隐藏直方图面板，不阻塞编辑
- 原图拉取失败/解码失败：现有 alert 模式，预览保持 1600 状态
- 页面卸载：dispose 所有 GL 资源（含新增 FBO/纹理），沿用现有 `onUnmounted` 清理点

## 10. 测试策略

### 纯函数单测（vitest，无 GL）

- `curve.ts`：默认线性表、控制点插值单调性、端点钳制、输出长度 256
- `color.ts`：luma 系数、vibrance 权重随彩度衰减、中性灰色温增益对称
- `types.ts`：默认值恒等性、参数范围常量、索引枚举唯一
- 裁剪/旋转 UV 变换抽为纯函数：四角映射、四种旋转、裁剪后归一化
- 可显示格式判断（RAW 隐藏全尺寸按钮）

### fake-GL 渲染器测试（沿用 lut-renderer.spec.ts 的 makeFakeGl 模式）

- `setAdjustments` 触发一次 `uniform1fv` 且数组长度匹配枚举
- 曲线更新触发 `texImage2D`（256×1 RGBA）；默认参数不上传额外纹理
- 换图触发 FBO 模糊 pass 的固定调用序列
- 裁剪导出时 canvas 宽高为裁剪后像素尺寸
- **回归保护**：不调用新 API 时，`loadLut/render/exportJpeg` 行为与旧实现一致

### 组件测试（@vue/test-utils）

- AdjustPanel：滑块改值发出 params 更新、双击复位、分组复位、全部复位
- CurveEditor：增点/拖点/删点、通道切换、松手才触发提交
- CropOverlay：裁剪框拖拽归一化坐标、90° 旋转循环、复位
- 滤镜/调整 tab 互斥；RAW 条件下全尺寸按钮隐藏；本地模式全流程
- 现有前端测试套件保持全绿（`npx vitest run` 全量通过）

### 真机冒烟清单

JPG / ORF / 本地文件三个入口；全尺寸导出并校验 EXIF 保留与 Orientation；按住看原图；实时直方图随滑块变化；40MP+ 大图内存提示；WebGL2 降级文案。

## 11. 分期交付

每期独立可上线、测试全绿、单独 commit 序列。

1. **基础管线**：types/color/shaderChunks + 渲染器演进（无 FBO/曲线纹理时的恒等通路）+ T1 十项滑块 + 实时直方图 + 三级复位 + 1600/全尺寸导出适配 + 输出抖动
2. **曲线与效果**：CurveEditor + 1D LUT 纹理上传、去雾、晕影、颗粒
3. **清晰度**：FBO 基础设施 + 两遍高斯预计算纹理 + 清晰度滑块 + FBO 降级
4. **裁剪旋转**：UV 变换纯函数 + CropOverlay + 导出尺寸适配

顺序理由：先打通「参数 → shader → 导出」端到端主干再叠加效果；FBO 是唯一新增的 GL 基础设施，随清晰度独立成期；裁剪同时改预览与导出尺寸，放在最后。
