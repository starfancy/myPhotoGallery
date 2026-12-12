# 前端单图调色（Lightroom 风格参数调整）设计

**日期：** 2026-12-12
**状态：** 已评审，待写实施计划
**作用域：** 前端为主（`frontend/`）+ 一个后端 RAW 全尺寸渲染端点；零新增 npm 依赖、零新增 Python 依赖（rawpy 已在依赖中）

## 1. 背景与目标

在现有「风格滤镜」（3D LUT）能力之上，引入 Lightroom / Camera Raw 风格的**参数化单图调色**：用户在浏览器内对单张图片做曝光、白平衡、色调曲线、清晰度等调整，实时预览并下载处理后的 JPEG。参数不入库、不回写原图。

同时补齐 RAW 能力缺口：现状 RAW 在前端的位图天花板是 1600 长边（`/api/thumb` 的 `ALLOWED_SIZES` 上限），全尺寸端点 `/api/image/{id}` 对 RAW 返回浏览器无法解码的原始字节。本次新增后端 RAW 全尺寸渲染端点，并让单图浏览、LUT、调色三处都具备 100% 档。

### 已确认的关键决策

| 决策点 | 结论 |
|---|---|
| 调色入口形态 | 扩展现有 `/filter-preview` 页（FilterPreviewView），不新建前端路由 |
| 调色功能范围 | T1 十项 + T2 全部（曲线/去雾/晕影/颗粒/裁剪旋转）+ T3 中的清晰度 |
| 渲染架构 | 单 fragment shader 集成管线，uniform 驱动 + 两张预计算纹理 |
| 参数持久化 | 仅内存，关页面即丢弃；不做预设保存、不做服务端存储 |
| RAW 全尺寸 | 新增后端端点 `GET /api/image/{id}/render`（方案 A，与 `/api/image/{id}` 同族，thumb 端点保持纯 int 尺寸契约） |
| RAW 解码策略 | 内嵌全尺寸 JPEG 直通优先；缺失/偏小时 rawpy 全量 demosaic 兜底；不提供 mode 切换参数 |
| 100% 档覆盖范围 | 灯箱浏览（放大自动换图）、LUT/调色编辑器（适屏/100% 两档切换） |

## 2. 非目标（本期明确不做）

- HSL 混色器（8 色相 × H/S/L）
- 局部调整（径向/渐变蒙版、笔刷）
- 锐化、降噪、镜头校正、色散校正
- RAW 域人工控制（demosaic 参数、RAW 白平衡微调、高光恢复等）——服务端只提供固定管线的全尺寸渲染
- 渲染模式切换参数（embedded/demosaic 二选一不暴露给前端，策略内建）
- 参数预设保存与同步（后续可用 localStorage 单独迭代）
- 服务端持久化调整参数、原图覆盖
- 新 npm 依赖、新 Python 依赖

## 3. 现状资产（复用基础）

| 资产 | 复用方式 |
|---|---|
| `lib/lutRenderer.ts`（WebGL2 渲染器） | 演进为调整+LUT 集成渲染器，旧 API 签名保持兼容 |
| `views/FilterPreviewView.vue` | 新增「调整」tab、适屏/100% 档，画布/下载/本地模式整体保留 |
| `components/ImageLightbox.vue` | `originalSrc` 按 `is_raw` 分流，换图/预取/回退机制复用 |
| `lib/exif.ts` `injectExif()` | 全尺寸导出继续回注 EXIF 并复位 Orientation；源 JPEG 无 EXIF 时原样返回 |
| `lib/histogram.ts` | 新增「从 canvas/图像元素计算」入口，渲染函数 `drawHistogram` 直接复用 |
| `imaging/decode.py` `load_pil_image()` | 缩略图/打标的统一解码入口；新渲染模块复用其 rawpy 经验但独立实现（需内嵌 JPEG 字节直通，不能走 decode.py 的 PIL 重开路径） |
| `imaging/thumbnails.py` `ThumbnailGenerator` | 扩展全尺寸缓存方法，缓存目录与统计/清理机制共用 |
| 灯箱「风格滤镜」按钮 | 入口不变，URL 增加 `raw=1` query |

媒体端点现状：`/api/thumb/{sha1}?size=` 仅允许 200/400/600/1600，所有格式共用、按 `is_raw` 内部分流，统一输出 q85 JPEG；`/api/image/{id}` 返回原始文件字节（支持 Range、`?download=1`），JPEG 的 100% 浏览与导出都走它。

## 4. 性能可行性

### 前端交互预览（1600 长边，约 1.7MP）

- 全部调整为逐像素 ALU 运算，整套 shader 约 50–80 条指令/像素；核显单次 draw 约 1–3ms，独显亚毫秒
- 滑块只改 uniform（一次 `uniform1fv`），不重传纹理、不重编译 shader；rAF 合并输入事件后稳定 60fps
- GPU 绘制不阻塞主线程，不需要 Web Worker
- 100% 档下 24MP 纹理的单次 draw 仍只有几 ms，交互流畅度不变，成本主要在首次源图下载与纹理上传（50–150ms）

### 前端全尺寸导出（以 24MP 为例）

- `texImage2D` 上传约 96MB 解码图：50–150ms；全分辨率 draw：20–60ms；`toBlob` JPEG 编码（主线程 CPU，q0.95）：0.5–1.5s。该通路现有 LUT 全尺寸下载已在使用，风险已知
- 内存峰值约 300MB（解码图 + GL 纹理 + canvas backing + 输出 blob）。超过 40MP（RGBA ≈ 160MB+）时导出前弹确认提示，失败则告警并建议 1600 导出

### 后端 RAW 全尺寸渲染

- 内嵌 JPEG 直通（常见路径）：rawpy 读取 + 抽取 + 落盘约 100–300ms，以 IO 为主，无重编码、保留原厂色彩与 EXIF
- demosaic 兜底：24MP 约 2–5s CPU，经 `asyncio.to_thread` 不阻塞事件循环；结果永久缓存，每 sha1 只付一次
- 缓存体积：full.jpg 单张通常 5–15MB，与缩略图同目录，管理后台缓存统计/清理自动覆盖

### 实时直方图

独立小 canvas 以 400 长边重渲当前 shader 结果，再走 getImageData 统计；拖动期间 rAF + 150ms trailing 节流（约 7fps 上限），单次 5–10ms。不使用 `readPixels` 同步回读，避免 GPU 管线停顿。

### 固有精度局限

纹理为 RGBA8、运算在 sRGB 空间（非 Lightroom 的线性光/ProPhoto），强拉暗部存在色带风险：shader 输出前加 ±0.5/255 hash 抖动缓解。WebGL2 不可用时不做 CPU 回退（canvas2d 逐像素单次 100–300ms，不具交互性），沿用现有降级提示并禁用面板。

## 5. 后端设计：RAW 全尺寸渲染端点

### 5.1 端点契约

`GET /api/image/{image_id}/render` → 全尺寸 JPEG（`image/jpeg`）

- 仅对 RAW 生效：`img.is_raw` 为假时返回 400（前端只在 `is_raw` 时调用，服务端仍强制校验）
- 鉴权与 `get_image` 完全一致：Image → GalleryRoot → `check_gallery_access`
- 响应头仿缩略图：`Cache-Control: public, max-age=31536000, immutable`、`ETag=sha1`（渲染结果是源文件字节的纯函数）
- 错误：图片/文件缺失 404；渲染失败 500（包成 AppError，不泄漏磁盘路径）
- 不支持 Range（首版不需要；PhotoSwipe 换图与编辑器都是整图加载）

### 5.2 渲染模块（新文件 `backend/src/myphoto/imaging/full_render.py`）

`render_full_jpeg(source: str, out: Path) -> None`，三级策略：

1. `rawpy.imread(source)` → `extract_thumb()`；内嵌预览格式为 JPEG 时，用 PIL 只读尺寸：**内嵌 JPEG 长边 ≥ postprocess 全尺寸长边则直通**——内嵌 JPEG 字节原样写入 `out`，零重编码、原厂 EXIF/色彩完整保留
2. 内嵌预览缺失、非 JPEG 或尺寸偏小 → `raw.postprocess(use_camera_wb=True, no_auto_bright=False, output_bps=8)` 全量 demosaic → PIL `fromarray` → 存 JPEG q92
3. 任何解码异常统一包 `ImageDecodeError`，由路由层转 500

直通的尺寸守卫防止个别相机内嵌低分辨率预览时把小图当全尺寸交付。

### 5.3 缓存与并发

- 扩展 `ThumbnailGenerator`：
  - `full_cache_path(sha1)` → `.cache/thumbnails/{sha1[:2]}/{sha1}/full.jpg`
  - `async ensure_full(sha1, source_path, is_raw)`：命中即返回；未命中时 per-key `asyncio.Lock` 合并并发首请求（demosaic 兜底避免双份 CPU），渲染走 `asyncio.to_thread`
- 与四个缩略尺寸同目录：`ThumbCacheUsage` 统计与 admin 清理端点（含 symlink/逃逸守卫）自动覆盖 full.jpg，零额外清理代码
- admin 概览文案「缩略图缓存」顺手改为「图片缓存」（统计口径已含 full.jpg）
- `ALLOWED_SIZES` 与 `/api/thumb` 路由不动

### 5.4 后端测试（pytest）

沿用 test_imaging.py 的 fake-rawpy monkeypatch 与 test_routes_media.py 的 TestClient 模式：

- 直通分支：内嵌全尺寸 JPEG 时输出与内嵌字节一致、无重编码
- 尺寸偏小/非 JPEG/无内嵌预览：走 postprocess 兜底，输出为合法 JPEG 且尺寸正确
- 缓存命中不重复渲染（spy 渲染调用次数）；并发 `ensure_full` 只渲染一次
- 端点 200 + immutable 头 + ETag；非 RAW 调端点 400（鉴权通过后才校验格式）；跨图库未授权统一 404 防枚举（与 get_image/get_thumb 同口径，不返回 403）；文件缺失 404；渲染失败 500

## 6. 前端渲染管线设计

### 6.1 Shader 阶段顺序（单个 fragment shader，sRGB 0–1 空间）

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

### 6.2 参数与纹理绑定

- 标量参数打包为 `uniform float u_params[N]`，参数索引在 `types.ts` 维护枚举，单次 `uniform1fv` 同步全部滑块
- 纹理单元固定分配：

| unit | 纹理 | 更新时机 |
|---|---|---|
| 0 | 原图 2D texture | 换图/切换 100% 档/全尺寸导出 |
| 1 | 3D LUT（现有） | 选择滤镜时 |
| 2 | 曲线 1D LUT（256×1 RGBA8） | 仅曲线控制点变化、松手时重建 |
| 3 | 清晰度模糊亮度图（长边 512，RGBA8） | 仅换图时预计算一次（100% 档不重建，复用同一 512 图） |

### 6.3 预计算纹理

- **清晰度模糊图**：换图时把源图转亮度并降到长边 512，经两遍可分离高斯（水平/垂直各一遍 FBO pass）生成。清晰度是低频操作，512 分辨率足够；100% 档与全尺寸导出都复用同一张、LINEAR 放大，不做全分辨率模糊。仅需 WebGL2 普遍支持的 RGBA8 FBO 附件；framebuffer 不完整时清晰度降级 no-op（console 警告），其余功能不受影响
- **曲线 1D LUT**：`curve.ts` 纯函数把控制点插值为 256 项表，单调三次插值保证不反转；拖点过程只更新 SVG DOM，松手才重新上传纹理

### 6.4 裁剪与旋转

不重传纹理。旋转（0/90/180/270）与裁剪矩形（归一化 x/y/w/h）合为 shader 最前段的 UV 变换；预览与导出走同一变换。导出时按裁剪后像素尺寸重设 canvas backing，同一条 draw 通路出图。

## 7. 模块划分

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
| 后端 `imaging/full_render.py` | RAW 全尺寸 JPEG 三级渲染策略 | fake-rawpy 单测 |
| 后端 `imaging/thumbnails.py`（修改） | `full_cache_path` / `ensure_full` + per-key 锁 | 单测 |
| 后端 `api/routes/media.py`（修改） | `GET /api/image/{id}/render` | TestClient |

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

## 8. UI 与交互

### 8.1 灯箱（ImageLightbox）100% 档

- `originalSrc` 规则：`is_raw` 为真 → `/api/image/{id}/render`；否则维持 `/api/image/{id}`（浏览器不可显示的格式如 HEIC 仍为 null）
- PhotoSwipe 既有机制全部复用：显示尺寸超 1600 缩略图像素 1.05 倍自动换图、加载中保留旧图、`loadError` 回退缩略图、放大到 100% 按钮
- 「在新标签页打开原图」对 RAW 改开 `/render`
- 预取守卫（5MB / saveData / 4g）不动：RAW 的 `size_bytes` 是 ORF 体积，通常天然超 5MB，自动只按需加载
- 首次 demosaic 兜底可能数秒：换图期间旧缩略图持续显示，无需额外加载 UI（PhotoSwipe 自带 spinner）

### 8.2 编辑器（FilterPreviewView）页面结构

- 左侧栏顶部新增 **滤镜 / 调整** 两个 tab，互斥切换；复用现有侧栏宽度拖拽手柄与窄屏折叠状态机；底部 LUT 滤镜条保持原样
- 灯箱入口 URL 增加 `raw=1`（取 `ImageRow.is_raw`）；本地拖图模式（`?local=1`）不显示全尺寸相关控件
- LUT 强度滑块与调整参数并存，链路固定为「参数调整 → 3D LUT（mix）→ 输出」

### 8.3 适屏 / 100% 两档

底部控制条新增档位按钮：

- **适屏**（默认）：1600 纹理，现状行为
- **100%**：按 `isRaw` 拉全尺寸源（RAW `/api/image/{id}/render`，其他 `/api/image/{id}`）→ `setImage` 换全分辨率纹理；LUT 与调色参数持续实时生效；切档中按钮显示加载态、1600 画面保留
- 100% 档 canvas 以原生像素呈现，支持指针拖拽平移，提供「回到适屏」；直方图始终走独立 400 buffer，与档位无关
- 切回适屏释放全尺寸解码图与纹理内存（24MP RGBA ≈ 96MB+）；再次进入重新拉取（HTTP  immutable 缓存兜底）
- 全尺寸导出时若已在 100% 档，直接复用已加载源，不重复 fetch

### 8.4 调整面板分组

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

## 9. 导出与数据流

1. **预览源**：图库模式 1600 缩略图；本地模式 object URL；RAW 同为 1600 缩略图
2. **1600 下载**：当前 canvas `toBlob(0.92)` → 本地模式经 `injectExif` 回注本地源 EXIF → 下载（现有逻辑）
3. **全尺寸下载**（按钮显示条件：`!isLocal && imageId && (DISPLAYABLE_ORIGINAL_RE 命中 name || isRaw)`）：
   - 源 URL 按 `isRaw` 分流：RAW `/api/image/{id}/render`，其他 `/api/image/{id}`
   - 已在 100% 档则复用已加载源；否则 fetch 源字节 → `loadImage` → 全分辨率 `setImage`
   - 清晰度模糊图不重建（复用 512 预计算）；同一 params 渲染 → `toBlob(0.95)`
   - `injectExif(源字节, 导出 JPEG)`：直通 JPEG 自带原厂 EXIF 时正常回注并复位 Orientation；demosaic 产物无 EXIF 时函数原样返回，不报错
   - 下载 → 恢复 1600 预览纹理（100% 档除外，见 8.3）
4. 现状缺陷修复：该按钮当前仅按 `!isLocal` 显示，RAW 场景点击后拉到无法解码的 ORF 字节必然 alert 失败；新规则下 RAW 改走 `/render`，死按钮复活（HEIC 等仍隐藏）
5. 裁剪开启时导出 canvas 按裁剪后像素尺寸分配；颗粒为坐标 hash 保证同参数同输入结果确定
6. 超 40MP 导出前确认；渲染端点 500/拉取失败沿用现有 alert，预览保持当前档位不残留半切换状态

## 10. 边界与降级

- WebGL2 不可用：现有 fallback 文案 + 调整面板禁用
- FBO 不完整：清晰度 no-op + console 警告，其他调整正常
- RAW 渲染端点失败（500/解码异常）：灯箱回退 1600 缩略图（现有 loadError 路径）；编辑器 alert 并留在适屏档
- demosaic 兜底秒级耗时：仅首次，immutable 缓存后后续请求等同静态文件；不做前端超时取消（PhotoSwipe/Image 原生加载自身可中止）
- 直方图计算失败：静默隐藏直方图面板，不阻塞编辑
- 页面卸载：dispose 所有 GL 资源（含新增 FBO/纹理），沿用现有 `onUnmounted` 清理点

## 11. 测试策略

### 后端（pytest）

见 5.4：三条渲染分支、缓存命中与并发锁、端点状态码/头/鉴权矩阵。

### 前端纯函数单测（vitest，无 GL）

- `curve.ts`：默认线性表、控制点插值单调性、端点钳制、输出长度 256
- `color.ts`：luma 系数、vibrance 权重随彩度衰减、中性灰色温增益对称
- `types.ts`：默认值恒等性、参数范围常量、索引枚举唯一
- 裁剪/旋转 UV 变换抽为纯函数：四角映射、四种旋转、裁剪后归一化
- 全尺寸 URL 选择：`isRaw` 分流 `/render` 与 `/api/image/{id}`；按钮可见性（RAW 复活、HEIC 仍隐藏、本地模式隐藏）

### fake-GL 渲染器测试（沿用 lut-renderer.spec.ts 的 makeFakeGl 模式）

- `setAdjustments` 触发一次 `uniform1fv` 且数组长度匹配枚举
- 曲线更新触发 `texImage2D`（256×1 RGBA）；默认参数不上传额外纹理
- 换图触发 FBO 模糊 pass 的固定调用序列
- 裁剪导出时 canvas 宽高为裁剪后像素尺寸
- **回归保护**：不调用新 API 时，`loadLut/render/exportJpeg` 行为与旧实现一致

### 前端组件测试（@vue/test-utils）

- AdjustPanel：滑块改值发出 params 更新、双击复位、分组复位、全部复位
- CurveEditor：增点/拖点/删点、通道切换、松手才触发提交
- CropOverlay：裁剪框拖拽归一化坐标、90° 旋转循环、复位
- 滤镜/调整 tab 互斥；`raw=1` 下全尺寸按钮与 100% 档走 `/render`；本地模式全流程
- **灯箱测试反转**：lightbox-original.spec.ts 现有「RAW：originalSrc=null，放大也不换」断言改为断言 `/render` URL、放大换图、新标签按钮 URL；非 RAW 行为回归
- 现有前端测试套件保持全绿（`npx vitest run` 全量通过）

### 真机冒烟清单

后端：ORF 首调（直通路径）与缓存二次命中的耗时/头；人为构造无内嵌预览的假 RAW 走 demosaic。
前端：JPG / ORF / 本地文件三个入口；灯箱 RAW 放大到 100% 换图；编辑器适屏/100% 切换的内存释放；全尺寸导出并校验 EXIF 保留与 Orientation；按住看原图；实时直方图；40MP+ 大图提示；WebGL2 降级文案。

## 12. 分期交付

每期独立可上线、测试全绿、单独 commit 序列。

1. **后端 RAW 全尺寸 + 灯箱 100% 档**：`full_render.py` + `ensure_full` + `/render` 端点与测试；ImageLightbox 按 `is_raw` 分流（含新标签按钮）；反转 lightbox-original 断言；admin 缓存文案。此期独立交付后 RAW 浏览已补齐
2. **调色基础管线**：types/color/shaderChunks + 渲染器演进（恒等通路）+ T1 十项滑块 + 实时直方图 + 三级复位 + 编辑器适屏/100% 两档 + 1600/全尺寸导出适配（按 isRaw 分流）+ 输出抖动；灯箱入口 URL 加 `raw=1`
3. **曲线与效果**：CurveEditor + 1D LUT 纹理上传、去雾、晕影、颗粒
4. **清晰度**：FBO 基础设施 + 两遍高斯预计算纹理 + 清晰度滑块 + FBO 降级
5. **裁剪旋转**：UV 变换纯函数 + CropOverlay + 导出尺寸适配

顺序理由：后端端点与灯箱改动独立成期、先交付价值；再打通「参数 → shader → 导出」端到端主干；FBO 是唯一新增的 GL 基础设施，随清晰度独立成期；裁剪同时改预览与导出尺寸，放在最后。
