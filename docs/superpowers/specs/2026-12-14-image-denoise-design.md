# 图像降噪（chroma-split 主力 + NAFNet 可选深度平滑）设计

**日期：** 2026-12-14
**状态：** 待评审，待写实施计划
**作用域：** 后端新引擎 + 渲染端点为主（`backend/`），前端编辑器接入（`frontend/`）；v1 零新增 Python 依赖（opencv-python 已在依赖中）、零新增 npm 依赖、零新增必装模型

## 1. 背景与目标

在单图调色能力（参数调整 + 曲线 + 裁剪旋转，已上线）之上，引入**单图降噪**。用户在编辑器内对高 ISO 照片降噪，实时预览并导出，参数不入库、不回写原图，与现有调整链组成非破坏性编辑。

### 1.1 原型验证结论（`prototypes/denoise_pipeline/`，2026-12）

先评估了深度学习方案 NAFNet-width32（SIDD，已导出 117MB ONNX 并跑通 ORT/OpenVINO 双后端），又实现了经典色度分离方案，在六张样品上做客观指标 + 肉眼复核后，结论与初始假设相反：

| 样品 | relNoise | 内容 | 最优方案 |
| --- | ---: | --- | --- |
| 1.jpg | 0.000 | 干净城市 | 不该降噪（平坦噪声低到除零，处理只毁细节） |
| 2.jpg | 0.005 | 城市天际线 | chroma（纹理损失 14% vs NAFNet 42%，肉眼楼宇更锐） |
| 6.jpg | 0.040 | 星轨（网图，非用户拍摄内容） | 两者接近 |
| 4.png | 0.082 | ISO32000 雪山夜景 | chroma：彩噪清干净、星点/雪纹保留 |
| 5.png | 0.125 | ISO20000 演唱会 | chroma：人脸干净、衣物纹理保留 |
| 3.png | 0.157 | ISO102400 夜景 | chroma：细节损失 42% vs NAFNet 74% |

**chroma-split 在全部样品上最优或持平，NAFNet 从未明显胜出。** NAFNet-SIDD 训练域是普通光照/中低 ISO，对极端高 ISO 夜景超纲；其残余价值仅在用户主动要求"连亮度颗粒一起抹掉/磨皮"的审美场景。

### 1.2 已确认的关键决策

| 决策点 | 结论 |
| --- | --- |
| v1 主力算法 | **chroma-split**（YUV 空间：Y 亮度轻度 NL-means、UV 色度强力 NL-means），仅依赖已有 cv2、CPU 秒级、免模型 |
| NAFNet 定位 | 可选"深度平滑"模式，模型缺失即不可用，**不进 v1 交付**，预留引擎接口与后续异步期 |
| 架构形态 | 降噪是**后端渲染的预处理图源**，不是 WebGL shader 阶段；前端用降噪结果替换调整管线的输入图，调整 shader 零改动 |
| 链路位置 | 降噪固定在调整链最前端（曝光/曲线/clarity/颗粒之前），避免噪声被后续步骤放大 |
| 参数持久化 | 沿用调色决策：仅内存态，不入库、不回写原图、不做预设 |
| 噪声门控 | 以 `relNoise`（暗平坦区相对噪声）引导 UI，不硬阻断；用户始终可强制 |
| 强度档位 | 固定 5 档（0/0.25/0.5/0.75/1），默认 0.5（六样品验证甜点），控制缓存条目数 |

## 2. 非目标（本期明确不做）

- NAFNet 深度平滑的端到端交付（异步作业、进度、前端入口）——仅预留引擎接口，独立后续期
- 批量降噪 CLI（`myphoto denoise run`）——v1 只做编辑器单图按需
- 局部降噪（径向/渐变蒙版、笔刷）、人脸/皮肤专属磨皮
- RAW Bayer 域降噪（ELD/PMRID 等）——v1 对 RAW 作用于其渲染后的 RGB（内嵌预览优先）
- 前端 OpenCV.js / WASM 降噪——不引入重依赖，预览统一走后端
- 降噪执行的真实百分比进度条与请求取消按钮：v1 端点为同步 GET、无阶段进度可上报，状态显示只做 spinner+已用秒数的非阻塞角标；异步作业化、真实进度与 AbortController 取消随 NAFNet 期（见 §14 第 3 期）
- 调整面板内联的第二处状态显示——侧栏可收起，舞台角标保底，不做冗余双显
- 降噪参数入库、预设保存与同步
- 视频降噪、JPEG 块效应专用去块（deblock）
- 新增 Python / npm 依赖；NAFNet 模型不进基础部署与 git

## 3. 现状资产（复用基础）

| 资产 | 复用方式 |
| --- | --- |
| `imaging/decode.py` `load_pil_image()` | 普通图/RAW 统一解码到已转正 RGB PIL，降噪引擎的唯一输入入口 |
| `imaging/thumbnails.py` `ThumbnailGenerator` | 扩展降噪缓存方法，目录/per-key 锁/admin 清理机制共用 |
| `imaging/full_render.py` | RAW 全尺寸 RGB 渲染经验；降噪缓存与其 `full.jpg` 同目录族 |
| `services/inference.py` | NAFNet 后续期复用 `select_ort_providers`/`resolve_backend`/OpenVINO 遥测关闭 |
| `services/tagger.py` | 引擎层模板：懒加载、`available()`/`unavailable_reason()` 只查文件不加载、缺模型时服务照常启动 |
| `api/routes/media.py` `/image/{id}/render` | 端点契约、鉴权链、immutable 缓存头的同族参照 |
| `core/config.py` | 新增 `[denoise]` 段，沿用手改容错与 models_dir 解析惯例 |
| `main.py` `app.state` 装配 | 新增 `app.state.denoiser`，与 tagger/thumbnails 同装配风格 |
| 前端 `lib/adjustments/editorUrls.ts` | 图源 URL 分流的唯一来源，扩展降噪 URL |
| 前端 `lib/adjustments/useAdjustments.ts` | 编辑器状态 composable，新增降噪状态（独立于 15 槽 shader 参数） |
| 前端调整面板"细节"组（`groups.ts`，现仅 clarity） | 新增降噪控件 |
| 原型 `prototypes/denoise_pipeline/smoke_denoise.py` | 算法直接来源：`relative_noise()`、`chroma_split_baseline()`、强度映射常量 |

## 4. 性能与算法基线

### 4.1 实测耗时（i5-11320H + Iris Xe，2026-12）

| 路径 | 单图耗时（量级） | 说明 |
| --- | --- | --- |
| chroma-split，1.2MP | ~2.3s CPU | cv2 NL-means，适屏预览主力 |
| chroma-split，12–20MP（估） | 数秒~十几秒 CPU | 全尺寸导出时一次性，缓存后不再付 |
| NAFNet OpenVINO GPU FP16，12.5MP | 44–47s | 66 个 512 tile；不可交互，故后续期走异步 |
| NAFNet ORT CPU | 数分钟/张 | 仅降级，不面向交互 |

chroma 在适屏档（1600 长边，约 1.7MP）预计亚秒~2 秒，配合松手触发与加载态可接受；全尺寸只在导出/100% 档按需生成并永久缓存。

### 4.2 chroma-split 算法（从原型迁移）

人眼对暗部**彩色噪点**（紫/绿杂点）敏感、对亮度颗粒容忍度高。在 YUV 空间分别处理：

- Y 通道：`cv2.fastNlMeansDenoising`，轻度（强度 0.5 时 h=5）
- U/V 通道：`cv2.fastNlMeansDenoisingColored` 取色度分量，强力（hColor=12）
- 合并后转回 RGB

> 上述三步的色彩空间近似取舍（喂入 YUV 与函数内部 BGR→CIELAB 转换的偏差、h 参数向色度通道的泄漏）见本节下方「已知取舍（2026-12 复核，cv2 5.0.0 实测）」段。

**已知取舍（2026-12 复核，cv2 5.0.0 实测）：** `fastNlMeansDenoisingColored` 内部会先做 BGR→CIELAB 转换，在 CIELAB 内以 h 处理 L、以 hColor 处理 ab 再转回；本引擎喂入的是 YUV 数组，故这一步属色彩空间近似，而非真正的 U/V 独立降噪——第一强度参数 h_luma 会部分影响输出 1/2 通道（实测 h_luma 5→20 时色度输出约 7 个灰度级位移），且存在轻微的 Y→色度泄漏。输出始终为合法图像，六样品目视验证已接受该近似；更干净的逐通道 U/V `fastNlMeansDenoising` 改造作为 fast-follow 跟踪。

强度 `strength∈[0,1]` 线性映射到 NL-means 的 h 参数（原型常量，3060 机标定只改常量）：

| strength | h_luma(Y) | h_color(UV) | 说明 |
| --- | ---: | ---: | --- |
| 0 | — | — | no-op，返回原图副本 |
| 0.25 | 2 | 6 | 轻微 |
| **0.5（默认）** | **5** | **12** | 六样品验证甜点 |
| 0.75 | 8 | 18 | 较强 |
| 1.0 | 10 | 24 | 上限，不超过全通道 NL-means 激进度 |

映射上限常量 `CHROMA_LUMA_H_MAX=10`、`CHROMA_HCOLOR_MAX=24` 集中在引擎模块顶部。

### 4.3 relNoise 噪声门控

`relNoise = median(局部std / 局部mean)`，取暗平坦区（局部 std 处于低 30% 分位且亮度处于该区域低半）。实测锚点：干净图 0.000–0.005，高 ISO 夜景 0.08–0.16。

- **实现口径（2026-12-14 终审对齐）：在 `load_pil_image` 解码出的全分辨率 RGB 上、预览降采样（`thumbnail(1600)`）之前计算 relNoise**。该估计与请求 size 无关、不受降采样低估影响，直接复用原型验证过的 `relative_noise()`，准确度更高；解码本身是每次首渲染的必经步骤，relNoise 不引入额外解码。曾评估"在已缓存的 1600 缩略图上估算（零额外解码、降采样会低估但足以区分两个量级）"的变体，因低估噪声且仍需一次像素读入而**未采用**；3060 真机成本核查见 §13
- 它是 UI 引导信号（默认开关、提示文案），不是硬阻断；阈值初定 `relnoise_hint_threshold ≈ 0.01`，写入 config 可调，待 3060 机更多样品标定

## 5. 总体架构

```text
编辑器开启降噪
   │  strategy=chroma, strength, size
   ▼
GET /api/image/{id}/denoise ──► Denoiser.denoise()
                                   │ load_pil_image（普通图/RAW 统一解码）
                                   │ [可选] relNoise 计算
                                   │ chroma：cv2 YUV 分流 NL-means
                                   ▼
                              JPEG 变体落 .cache（per-key 锁，永久缓存）
   │  返回 image/jpeg + immutable 缓存头（ETag 含策略/强度/尺寸）
   ▼
前端把降噪 URL 作为调整管线的【输入图源】替换原图
   │  现有 WebGL 调整 shader（曝光→…→clarity→颗粒）原样作用于降噪图
   ▼
适屏预览(1600) / 100% 档(full) / 全尺寸导出 复用同一条图源切换机制
```

降噪结果是 `(源文件字节, strategy, strength, size)` 的纯函数，因此可永久缓存、可用内容寻址式 ETag。前端不做任何像素级降噪，只切换图源 URL，调整 shader 与导出链路保持不变。

## 6. 后端引擎层：新文件 `services/denoiser.py`

### 6.1 接口与数据结构

```python
@dataclass(frozen=True)
class DenoiseRequest:
    strategy: str            # "chroma"（v1）；"nafnet" 预留
    strength: float          # 0..1，引擎内量化到 5 档
    size: int | None         # 1600 适屏；None=全尺寸

@dataclass
class DenoiseResult:
    image: PILImage.Image    # 已转正 RGB
    applied: bool            # False=strength=0 或门控短路，内容等同原图
    strategy: str
    strength_q: float        # 量化后的实际档位
    rel_noise: float | None

class Denoiser:
    def __init__(self, models_dir: str | Path, device: str = "auto"): ...
    def chroma_available(self) -> bool: ...        # cv2 在则恒 True
    def nafnet_available(self) -> bool: ...        # 查 nafnet-sidd-w32.onnx，不加载
    def available_strategies(self) -> list[str]: ...
    def unavailable_reason(self, strategy: str) -> str | None: ...
    # 注：实现中没有 rel_noise_from_thumb 方法——relNoise 由模块级纯函数
    # relative_noise(rgb01) 在 denoise() 内对全分辨率解码 RGB（预览降采样前）
    # 计算，口径见 §4.3；DenoiseResult.rel_noise 携带该值
    def denoise(self, source: str, is_raw: bool, req: DenoiseRequest) -> DenoiseResult: ...
```

### 6.2 实现要点

- `denoise()` 内部经 `load_pil_image(source, is_raw)` 解码；`size=1600` 时先 `thumbnail((1600,1600), LANCZOS)` 再降噪（降采样先于降噪，减少处理像素且抑制部分噪声），`size=None` 全尺寸
- `strength=0` 直接返回解码图、`applied=False`，不调用 cv2
- chroma 算法、`relative_noise()`、强度映射从 `prototypes/denoise_pipeline/smoke_denoise.py` 迁移为产品代码，纯函数部分（强度→h 映射、量化、relNoise）不依赖 IO，可直接单测
- NAFNet 分支 v1 抛 `StrategyUnavailable`（含安装/下载提示），`nafnet_available()` 仅查 `backend/models/denoise/nafnet-sidd-w32.onnx` 是否存在；后续期把原型的 `OVRunner`/tile+Hann 融合逻辑迁入，接口不变
- 引擎无状态、可重入；cv2 调用是 CPU-bound，路由层经 `asyncio.to_thread` 调用，不阻塞事件循环
- 中文路径沿用既有结论：cv2 若需直接读文件走 `np.fromfile + cv2.imdecode`；本引擎输入是 PIL 解码后的 numpy，不直接碰路径，规避该坑

## 7. 渲染端点契约

`GET /api/image/{image_id}/denoise`

查询参数：

| 参数 | 取值 | 默认 | 非法处理 |
| --- | --- | --- | --- |
| `strategy` | `chroma`（v1）；`nafnet` 预留 | `chroma` | 未知值 400 |
| `strength` | 0..1 | 0.5 | 越界/非数 400；内部量化到 5 档 |
| `size` | `1600` / `full` | `1600` | 其他值 400 |

行为：

- 鉴权与 `get_image` 完全一致：Image → GalleryRoot → `check_gallery_access`，未授权统一 404 防枚举；身份认证先于一切，处理器内参数值/枚举 400 校验先于 DB 加载，400 与图片 id 无关、不构成枚举侧信道（详见 §7）
- `strategy=nafnet` 但 `nafnet_available()=False` → 409（含"模型未部署"中文提示），前端据此隐藏入口
- 普通格式与 RAW 均可调用；RAW 基于 `load_pil_image` 的渲染 RGB（内嵌 JPEG 预览优先），不做 Bayer 域处理
- 输出 `image/jpeg`：1600 档 q85（与缩略图同），full 档 q92（与 full_render 同）
- 响应头：
  - `Cache-Control: public, max-age=31536000, immutable`
  - `ETag: "{sha1}-{strategy}-{size}-{strength_q}"`（参数化纯函数，ETag 必须含参数，不能复用 `/render` 的裸 sha1）
  - `X-Rel-Noise: <float>`、`X-Denoise-Applied: 0|1`（供前端调试/门控，不依赖 JS 必读）
- 错误：图片/文件缺失 404；解码失败包 `ImageDecodeError` → 500，不泄漏磁盘路径
- 不支持 Range（与 `/render` 同理由，整图加载）
- 参数校验分层（2026-12-14 终审对齐实现）：
  - **值域/枚举违规**（未知 strategy、strength 越界、size 非 1600/full）由处理器内手工校验，返回应用统一 400 信封（`{"error": {"code", "message"}}`）；这些检查在 DB 加载之前执行
  - **类型错误的查询值**（如 `strength=abc`、`image_id` 非整数）在进入处理器前由 FastAPI/Pydantic 拒绝，返回框架原生 422 信封；目前尚无全局 `RequestValidationError` 处理器，422→应用统一信封的收敛记为房源级（house-level）fast-follow
  - 鉴权依赖 `current_user` 仍先于一切：未登录先拿 401，无权/缺失统一 404；400 只反馈参数本身、不携带图片 id 是否存在的信息，因此不构成 id 枚举侧信道

## 8. 缓存与并发

扩展 `ThumbnailGenerator`：

- 路径：`.cache/thumbnails/{sha1[:2]}/{sha1}/denoise/{strategy}-{size_tag}-{strength_tag}.jpg`
  - 例：`chroma-1600-s050.jpg`、`chroma-full-s050.jpg`；strength_tag 取零填充三位 `s000/s025/s050/s075/s100`
- `denoise_cache_path(sha1, strategy, size_tag, strength_tag)` 与 `async ensure_denoise(...)`
- per-(sha1,参数) `asyncio.Lock` 合并并发首请求，双检后再渲染；锁字典随 key 累积（与现有 `_full_locks` 同取舍）
- 渲染走 `asyncio.to_thread`
- 与缩略图/full.jpg 同根目录，`ThumbCacheUsage` 统计与 admin 清理端点（含 symlink/逃逸守卫）自动覆盖，零额外清理代码
- 5 档强度 × 2 尺寸 × 每策略，单图缓存条目有上界（chroma 最多 10 个文件），不会因连续滑块无限膨胀

## 9. 配置：新增 `[denoise]` 段

```toml
[denoise]
# 总开关。chroma 仅依赖 cv2，默认 true；false 时端点返回 409、前端隐藏入口
# enabled = true
# relNoise 低于该值时前端默认不预开降噪、显示"噪声很低"提示（不硬阻断）
# relnoise_hint_threshold = 0.01
# NAFNet 深度平滑（后续期）；device 复用 auto|cpu|cuda 语义
# nafnet_device = "auto"
```

`AppConfig` 增加 `denoise_enabled`、`denoise_relnoise_hint_threshold`、`denoise_nafnet_device`，手改容错沿用现有 `_as_bool`/钳制风格；`[tagging].models_dir` 下的 `denoise/` 子目录存放可选 NAFNet 模型，不新增独立 models_dir。

## 10. 前端设计

### 10.1 状态模型（扩展 `useAdjustments.ts`）

降噪状态独立于 15 槽 shader 滑块参数（它改变的是图源而非 uniform）：

```ts
interface DenoiseState {
  enabled: boolean
  strategy: "chroma"            // v1 固定；nafnet 入口后续期按 available 条件渲染
  strength: number              // 0..1，滑块 0-100 映射，吸附 5 档
}
```

- 默认 `enabled=false`；编辑器加载时根据后端返回的 relNoise 决定是否给出"建议降噪"提示，但不自动开启（避免替用户改图）
- `dirty` 计算纳入 `denoise.enabled`，复位/全部复位联动

### 10.2 图源切换（`editorUrls.ts` 扩展）

```ts
export function denoiseImageUrl(imageId: number, strategy: string,
                                strength: number, size: "1600" | "full"): string
export function editorSourceUrl(imageId, isRaw, denoise: DenoiseState | null, size): string
// denoise 有效 → /api/image/{id}/denoise?...；否则沿用 fullSizeImageUrl 分流
```

- 开启降噪：调整管线输入图换成 denoise 端点 URL；关闭：换回原 `/api/image/{id}` 或 `/render`
- 适屏档请求 `size=1600`；100% 档与全尺寸导出请求 `size=full`
- 现有 shader、曲线、裁剪、导出代码不感知降噪，只读到不同的图源 URL

### 10.3 面板与交互（"细节"组）

| 控件 | 行为 |
| --- | --- |
| 降噪开关 | 切换 `enabled`；关时强度滑块禁用 |
| 方式选择 | v1 仅"色度分离（推荐）"；NAFNet 项仅在后端 available 时出现（后续期） |
| 强度滑块 | 0–100，映射 strength 并吸附 5 档；双击复位到默认 0.5 |
| 噪声提示 | relNoise 低于阈值时开关下显示"该图噪声很低，通常无需降噪"，仍允许手动开启 |

交互约定：

- 滑块 `input` 只更新本地 state，**松手 `change` 才发起后端请求**（chroma 适屏亚秒~2s，不逐帧请求）；请求期间保留旧画面 + 非阻塞状态角标（形态与文案见 §10.5），完成后替换图源
- 切换档位/强度触发新 URL，浏览器与服务端两层 immutable 缓存兜底；同参数二次切换零请求
- 「按住看原图」绕过降噪与全部调整（沿用现有机制，临时切回原始图源）
- WebGL2 不可用不影响降噪本身（降噪在后端），但调整面板整体仍按现有降级规则禁用

### 10.4 导出链路

- 全尺寸导出时若降噪开启，先确保 `size=full` 降噪变体就绪（端点自身缓存），再以其为输入纹理走现有 `toBlob(0.95)` 与 `injectExif` 流程
- EXIF 回注：降噪产物是重新编码的 JPEG，导出时 `injectExif` 从原始源字节回注，与 demosaic 兜底路径行为一致（无 EXIF 则原样返回）
- 下载 suffix 在 `edited`/`edited-full` 基础上不强制改名（降噪是编辑链的一环，不单独命名）

### 10.5 执行状态显示（2026-12-15 增补）

降噪单次等待量级 2s（适屏）至十几秒（全尺寸首次），仅有「降噪图加载中...」纯文本角标不足以让用户判断系统仍在工作。本期把分散在三处的等待态统一为一个**非阻塞状态角标**：纯前端实现，零后端改动、零新增 npm 依赖；真实百分比进度与取消明确不做（见 §2），随 NAFNet 异步作业期再设计。

**新模块 `lib/adjustments/denoiseStatus.ts`**（与 `denoise.ts` 同目录，纯函数与 composable 分离）：

```ts
export type DenoiseWaitKind = "fit-reload" | "full-tier" | "export-prep"

// 纯函数：文案与阈值，无 IO，可直接单测
export const SLOW_HINT_AFTER_MS = 8000        // 集中常量，3060 标定只改这里
export function statusText(kind: DenoiseWaitKind, elapsedMs: number): string

// composable：封装 1s 节拍 interval 的生命周期
export function useDenoiseStatus(): {
  status: Ref<{ active: boolean; kind: DenoiseWaitKind | null; elapsedMs: number }>
  begin(kind: DenoiseWaitKind): number   // 返回代次 token；重复调用=代次取代：kind/计时重置，角标不闪烁
  end(token: number): void               // 仅最新代次可收口，旧请求的 finally 是空操作
  dispose(): void                        // 卸载清 interval
}
```

- 计时节拍 1s，文案显示整数秒；spinner 由 CSS `@keyframes spin` 自转，不依赖节拍
- `begin()` 的代次语义与现有 `sourceLoadToken` 一致：连续松手提交新强度时角标保持挂载、计时从头计，不出现消失再出现的闪烁

**文案表**（场景文案 + 已用秒数；超过 `SLOW_HINT_AFTER_MS` 追加慢等待安抚）：

| kind | 触发场景 | 基础文案示例 | ≥8s 追加 |
| --- | --- | --- | --- |
| `fit-reload` | 开关翻转/强度松手后的适屏换源、导出在途结束后的补刷 | `降噪预览生成中 · 3s` | `（请稍候…）` |
| `full-tier` | 降噪开启时切 100% 档（含档内 1600→full 串行两段，共用一条计时） | `全尺寸降噪生成中 · 6s` | `（首次生成较慢，请稍候）` |
| `export-prep` | 降噪开启时「下载原尺寸 JPEG」前的全尺寸变体准备 | `导出准备：全尺寸降噪生成中 · 10s` | 同上 |

**挂载规则**：仅在 `isDenoiseActive()` 为真时 `begin()`——关闭降噪、全部复位触发的普通图源回载不挂降噪角标；「按住看原图」的临时加载短暂且静默，不显示；非降噪的 100% 切换与普通导出同样不显示。按钮既有的「加载中.../处理中...」文案全部保留，作为次级信号。

**接入点（均在 `FilterPreviewView.vue`）**：

- `reloadSourceImage()`：入口按 active 决定 `begin("fit-reload")`，`finally` 内 `end(token)`，取代裸的 `sourceLoading` 布尔翻转；失败降级（alert + 关降噪 + 回退原图，见 §12）逻辑不动，角标在 finally 统一收口（alert 弹出期间保持挂载，恢复加载结束后关闭）
- 100% 档切换（现有 `tierLoading` 段）：降噪激活时 `begin("full-tier")`，同 `finally` 收口
- `onDownloadOriginal`：现有 `denoiseOn` 为真时 `begin("export-prep")`，`finally` 收口；导出在途拦截记账的 `sourceRefreshPending` 补刷自然归入 fit-reload
- `onUnmounted` 调 `dispose()`，无 interval 泄漏

**呈现与可访问性**：

- 位置沿用舞台右上角标，保留 `data-test="source-loading"` 测试钩子（现有断言零改动），新增 `role="status"` + `aria-live="polite"`
- 项目首个 `@keyframes spin`：12px 描边旋转圈，沿用角标现有蓝色系（#3b82f6/#93c5fd），spinner 与文案横排药丸
- 秒数 span 加 `aria-hidden`：屏幕阅读器只播报一次场景文案、慢等待提示出现时再播报一次，不每秒打扰
- 保持 `pointer-events: none` 与旧画面保留策略：角标不挡画布交互，新纹理落地前画面不破裂

## 11. 数据流

1. 进入编辑器：拉取图片详情（任何图片详情端点均不携带 relNoise）→ 渲染默认（未降噪）图源；relNoise 口径为全分辨率解码 RGB 在预览降采样前估算（见 §4.3），前端在 `/api/image/{id}/denoise` 首渲染响应的 `X-Rel-Noise` 头中取得该值，与 `[denoise].relnoise_hint_threshold` 比较以决定"噪声很低"提示；该阈值的下发/配置读取路径留待 Phase 2 决定，本期不规定
2. 用户开启降噪、选强度（松手）→ 请求 `/denoise?strategy=chroma&strength=..&size=1600` → 命中缓存或同步渲染 → 替换适屏输入图
3. 调整 shader 在降噪图上实时作用（现有 60fps 通路不变）
4. 切 100% 档 / 全尺寸导出：请求 `size=full` 变体（首次数秒~十几秒，缓存后等同静态文件）→ 复用为全分辨率输入 → 现有导出通路
5. 关闭降噪：图源切回原始 URL，调整参数保留，立即恢复未降噪基底

## 12. 边界与降级

- cv2 异常/解码失败：端点 500，前端 alert 并自动回退原始图源，不停留在破图
- `strength=0`：引擎 no-op（`applied=False`、内容等同原图），**实现上端点仍走统一渲染路径重编码并缓存该 no-op 变体**（缓存条目有上界，单图最多 10 个文件，与计划验收口径一致）；最初草图的"302 跳到原始图源 URL、零重编码"未采用——统一路径让 ETag/缓存头/前端图源切换只有一条逻辑，重编码损耗经 q85/q92 可接受且每参数只付一次
- relNoise 极低：仅 UI 提示，不硬阻断；用户显式开启仍执行
- NAFNet 未部署：`nafnet_available()=False`，前端不渲染该方式，端点被直接调用返回 409
- 全尺寸降噪耗时：仅首次且永久缓存；适屏预览始终走 1600 小图保证响应；不做前端超时取消（Image 原生加载可中止）；等待期间由 §10.5 统一角标显示 spinner+计时，超过 8s 追加慢等待文案
- 状态角标代次：连续操作（拖滑块多次松手、开关快切）以最新 `begin()` 重置 kind 与计时，旧请求完成时因 token 代次不匹配不落地、也不提前 `end()` 别人的角标；只有当前代次的 `finally` 能收口
- 状态角标卸载：`onUnmounted` 必须 `dispose()` 计时 interval；卸载后在途 fetch 静默结束，不触碰已销毁视图
- RAW：基于渲染 RGB 降噪；内嵌预览缺失走 demosaic，耗时计入首次渲染并被缓存
- 缓存目录不可写：复用缩略图既有错误处理，端点 500 + 日志，前端回退原图
- 页面卸载：无新增 GL 资源（降噪不在前端），沿用现有清理点

## 13. 测试策略

### 后端（pytest）

纯函数（无 IO，直接断言）：

- 强度→h 参数映射：5 档值正确、`strength=0` no-op、越界钳制、输出随强度单调
- relNoise：合成平坦+噪声图给出正值、纯净图接近 0、暗区选择正确
- 缓存键/文件名：strategy/size/strength 组合唯一且无路径穿越字符

引擎与端点（TestClient + monkeypatch，沿用 test_routes_media 模式）：

- chroma 输出形状/模式/值域正确，`applied` 标志在 strength=0 时为 False
- 端点 200 + JPEG + immutable 头 + 含参 ETag；参数非法 400 矩阵；未知 strategy 400；nafnet 不可用 409
- 鉴权：跨图库未授权统一 404；身份认证先于一切，处理器内参数值/枚举 400 校验先于 DB 加载，400 与图片 id 无关、不构成枚举侧信道（详见 §7）
- 缓存命中不重复渲染（spy）；并发 `ensure_denoise` 只渲染一次；RAW 与普通图各一条路径
- 门控：relNoise 提示字段在干净图/高噪图上的取值区分

### 前端（vitest，无 GL）

- `editorUrls`：降噪开/关、1600/full、isRaw 组合下的 URL 正确；关闭时与现有 `fullSizeImageUrl` 等价（回归保护）
- 强度滑块：0–100 → strength 映射与 5 档吸附；`input` 不发请求、`change` 才发（防抖）
- `DenoiseState` 纳入 dirty、复位联动；`strength=0` 走原始图源
- 组件：开关/方式/滑块的渲染与事件；relNoise 提示文案；nafnet 入口按 available 条件渲染
- 状态显示（§10.5）：
  - 纯函数 `statusText`：三 kind 文案正确、秒数取整与拼接、8s 阈值前后慢等待提示出现/不出现
  - `useDenoiseStatus`（fake timers）：tick 后计时递增、`end` 清零并置 inactive、二次 `begin` 重置 kind/计时、`dispose` 清除 interval
  - 视图规格：三场景（适屏换源/100% 档/导出准备）角标挂载且文案与 kind 对应；非降噪等待与「按住看原图」不挂载；失败降级路径 `finally` 必然清除角标；现有 `data-test="source-loading"` 断言保持绿
- 现有调整测试套件保持全绿，不调用降噪新 API 时图源与行为同现状

### 真机冒烟（3060 主机）

- 高 ISO 样品（3/4/5）端到端：适屏降噪响应、100% 档与全尺寸导出画质、EXIF 保留
- 干净图（1/2）：提示出现、强制开启的代价、强度 5 档主观标定
- 缓存二次命中耗时/响应头；并发首请求只渲染一次；RAW 样品通路
- （2026-12-14 终审补项）全分辨率 relNoise 成本核查：在 20MP+ 样品上测量 1600 预览请求中 `relative_noise()`（全分辨率解码 RGB、降采样前）的耗时与内存；若成本可见，fast-follow 把该调用移到 `thumbnail()` 降采样之后
- 顺带补 NAFNet CUDA 计时（后续期输入）与中间档 relNoise 阈值标定

## 14. 分期交付

每期独立可上线、测试全绿、单独 commit 序列。

1. **后端引擎 + 端点 + 缓存**：`services/denoiser.py`（chroma + relNoise + 强度映射，NAFNet 仅接口与 available）、`ThumbnailGenerator.ensure_denoise`、`[denoise]` 配置、`/denoise` 端点与全套后端测试。此期结束可用 HTTP 直接取降噪 JPEG
2. **前端编辑器接入**：`DenoiseState` + `editorUrls` 图源切换 + "细节"组控件 + 松手防抖/加载态 + relNoise 提示 + 100% 档与导出链路 + 前端测试
   - **2b.（fast-follow，2026-12-15 增补）执行状态显示**：§10.5 的 `denoiseStatus.ts` + 统一状态角标（spinner/计时/分场景文案），在 `feat/denoise` 分支追加 commit，不改动后端与端点契约
3. **（后续期，不在 v1）NAFNet 深度平滑**：迁入原型 tile/OpenVINO/ORT 引擎、异步作业与进度（参照 tagging_jobs 模式）、前端方式入口与作业态 UI、可选模型部署文档

顺序理由：先交付零模型依赖、秒级、六样品验证最优的 chroma 主干并独立产生价值；前端接入后闭环；NAFNet 的异步作业是唯一显著新增复杂度，且证据显示其边际价值有限，故隔离为可选后续期，不拖累主线。

## 15. 待定与标定项（移机 3060 后）

- `relnoise_hint_threshold` 与 5 档强度的主观甜点：当前锚点来自 6 张样品，中间档（relNoise 0.01–0.04）样品不足
- chroma 的 `CHROMA_*_H_MAX` 常量按真机效果微调（改动局限引擎模块顶部）
- NAFNet CUDA EP 实测计时，决定后续期异步作业的超时与进度粒度
- 是否需要面向全库的批量 `myphoto denoise run`（v1 明确不做，视真机使用反馈再定）
