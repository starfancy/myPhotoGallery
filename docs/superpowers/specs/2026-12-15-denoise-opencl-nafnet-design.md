# 降噪二期：OpenCL 加速 chroma-split 与 NAFNet 产品化设计

**日期：** 2026-12-15
**状态：** 待评审，待写实施计划
**前置：** [2026-12-14-image-denoise-design.md](2026-12-14-image-denoise-design.md)（一期 chroma-split，以下简称「一期 spec」）已在 `feat/denoise` 分支实现完毕，本设计是其 §14 分期中的第 3 期（NAFNet）外加一条原 spec 未规划的 OpenCL 加速线
**作用域：** 后端引擎重构 + GPU 执行器 + 新能力端点（`backend/`），前端策略入口与联动修复（`frontend/`）；零新增必装 Python 依赖（openvino/onnxruntime 已在依赖中）、零新增 npm 依赖、NAFNet 模型仍为可选部署

## 1. 背景与目标

一期落地后，2026-12-15 在本机（i5-11320H + Iris Xe）对两条技术路线做了源码级与运行期核实，产生三条新事实，构成本期的动因：

1. **OpenCV 5 官方 wheel 已内置 NL-means 的 OpenCL 内核**（`fast_nlmeans_denoising_opencl.hpp`，4.x 无此实现），UMat 路径在 Iris Xe 上实测 1600 档提速 2–3 倍，无需自编译
2. **OCL 路径受 OpenCL 设备 `maxMemAllocSize` 单 buffer 分配上限约束**（本机 4 GiB），超大图静默/硬异常回退，需要按公式预算守卫与分块；机制已通过 OpenCV 5.0.0 源码、全部扫点与官方 issue opencv#17789 钉死
3. **NAFNet 双推理栈（OpenVINO / ORT-CUDA）在原型中已跑通**，产品化的剩余工作是迁入引擎、懒加载与前端入口；实测本机 Iris Xe 上 NAFNet 慢于 chroma，其价值场景在 3060 机器与"深度平滑"审美需求

目标：

- chroma-split 增加 OpenCL 执行器，1600 适屏档与全尺寸大图都覆盖；按主机自动选择 GPU，任何环节失败都回退现有 CPU 路径，用户无感知
- NAFNet 作为第二种降噪策略端到端接入，复用同一端点/缓存/角标契约，推理后端按主机在 ORT-CUDA、OpenVINO、CPU 间自动选择
- 两策略的输出按实际执行后端进入不同缓存键，结果可复现

## 2. 已确认的关键决策（头脑风暴 2026-12-15）

| 决策点 | 结论 |
| --- | --- |
| 交付组织 | 一份 spec 两期实施：**先 OpenCL chroma，后 NAFNet**；共享分块/融合/runner 抽象 |
| 分支策略 | 先完成 `feat/denoise` 真机冒烟并 ff 合并 main，再从 main 切新分支；不在未冒烟基线上堆叠 |
| NAFNet 作业模型 | **同步 GET，与 chroma 同端点契约**；异步作业/真实进度/取消列为 fast-follow，不建作业子系统 |
| 缓存键 | 路径与 ETag **加执行后端维度**，OCL 与 CPU、OV 与 ORT 各自独立缓存；旧格式文件自然孤儿化，靠 admin purge 清理 |
| 设备选择 | 启动自动探测为主；两个引擎各留一个 config 强制覆盖键（`chroma_device`、`nafnet_device`），默认 auto |
| NAFNet 强度 | strength 5 档直接映射原型的 α 混合系数，每档独立缓存，不做 α=1 基底复用 |
| 架构形态 | 执行器注册表式小包（方案 A）：纯函数/分块/执行器/门面分文件，`Denoiser` 外部类名与 dataclass 契约不变 |

## 3. 非目标（本期明确不做）

- 异步降噪作业、真实百分比进度条、请求取消按钮（维持一期 §2 口径，随 NAFNet 真机反馈单独立项）
- 批量降噪 CLI、局部降噪、RAW Bayer 域降噪、视频降噪
- 自编译带 CUDA 的 OpenCV / 第三方 OpenCV wheel——chroma 的 GPU 加速只走 OpenCL（厂商中立，Intel/NVIDIA 通吃）
- CPU 路径的分块改造：CPU 无 OpenCL 单 buffer 分配上限，分块只引入接缝风险
- 前端展示实际执行后端标签（`X-Denoise-Backend` 仅作调试响应头）
- NAFNet 跨强度档的基底 memo/复用；NAFNet 会话的显式卸载 API
- 旧缓存格式的迁移脚本
- OpenCL 设备的运行时热切换（计划在进程启动/首次请求解析一次，改 config 重启生效）

## 4. 实测基线（2026-12-15，本机 Iris Xe，样图 P1221494.JPG 5184×3888 20.2MP）

### 4.1 chroma-split 各路径耗时

| 路径 | 1600 适屏 | 全尺寸 20MP |
| --- | ---: | ---: |
| CPU（现役） | 3.49s | 32.0s |
| OpenCL Iris Xe 整图 | 0.72–1.0s（colored 稳态，2–3.3×） | 不可用（回退 CPU） |
| OpenCL 竖切两条分块 | — | ~10s（两条各 4.7–5.0s，3.2×） |

OCL 与 CPU 输出像素差：mean 1.4 / max 8（255 量程，JPEG 不可见），非逐位一致，是缓存键加后端维度的直接原因。

### 4.2 scratch 天花板与预算公式（根因已钉死）

失败内核参数经 `nlmeans.cl` 签名逐参数核对为 arg 9，即 hpp 中列和临时 buffer：

```cpp
Size upColSumSize(size.width, 441 * nblocksy);
Size colSumSize(nblocksx * 7, 441 * nblocksy);
UMat buffer(upColSumSize + colSumSize, CV_32SC(cn));   // nblocksx=⌈W/32⌉, nblocksy=⌈H/32⌉
```

OpenCV `Size::operator+` 宽高各自相加，UMat 按相加后的保守矩形一次性分配 cl_mem，**真实分配字节**为：

```text
alloc 字节 = (W + 7·⌈W/32⌉) × (2 · 441 · ⌈H/32⌉) × 4 × cn
```

（searchWindow=21 → 441，templateWindow=7，BLOCK=32；`fastNlMeansDenoisingColored` 内部拆 Lab 后跑 cn=1 的 L 平面与 cn=2 的 ab 平面，cn=2 的分配最大、最先失败。）

该值超过 OpenCL 设备可查询属性 `CL_DEVICE_MAX_MEM_ALLOC_SIZE` 时 cl_mem 创建失败。本机 Iris Xe 该属性 = 4 GiB−4 KiB，全部观测点与公式精确吻合：

| 尺寸 | cn | 预测分配 | 上限 4.00 GiB | 实测 |
| ---: | ---: | ---: | --- | --- |
| 1600×1200 | 2 | 0.49 GiB | 内 | 成功 |
| 4416×3312 | 2 | 3.68 GiB | 内 | 成功 |
| 4800×3600 | 2 | 4.34 GiB | 超 | 失败回退 |
| 5184×3888 | 2 | 5.07 GiB | 超 | 失败 |
| 5184×3888 | 1 | 2.53 GiB | 内 | 成功（4.4s） |

结论：**不是神秘的 2 GiB 天花板，而是标准设备属性 `maxMemAllocSize` 限制**；同机通用算子 2.72 GiB 纯 device buffer 成功也与此自洽（2.72 < 4 GiB）。因此产品守卫不硬编码字节数，而是运行时读取 `cv2.ocl.Device.getDefault().maxMemAllocSize()`，按公式预算并留安全系数（初定 0.9，应对池对齐与驱动保留），跨厂商自适应——NVIDIA 卡该属性接近独显显存，分块会更少触发。Python 层无法感知 OpenCV 的静默回退，预算守卫是唯一可靠关口。

两种失败行为都实测存在，实现必须全覆盖：cn=3 输入的 colored 路径打 ERROR 日志后静默回退；直接 cn=2 调用抛 `cv2.error(-5:Bad argument)` 硬异常。官方 issue opencv#17789 记录了同症状（`CL_MEM_OBJECT_ALLOCATION_FAILURE` 后静默回退 CPU），维护者结论为缓冲池/异步释放机制所限、OpenCV 层不修，推荐分块。

### 4.3 NAFNet 计时（tile=512 overlap=64，108 tiles）

| 后端 | 20MP 稳态墙钟 | 1600 档 |
| --- | ---: | ---: |
| OpenVINO GPU Iris Xe FP16 | 70.0s（首遍 74.9s，608ms/tile） | 9.75s（12 tiles，冷启 11.8s） |
| OpenVINO CPU fp32 | 143.2s（持续满载降频） | — |
| ORT CUDA（3060） | 待测，原型 README 预期 5–15s | — |

NAFNet 模型原始输出值域约 [-2.93, 2.45]，最终靠 uint8 钳制收口，为原型路径既有行为；α 混合在钳制前的 float 域完成。

## 5. 后端架构：`services/denoiser.py` 重构为 `services/denoise/` 小包

外部契约保持不变：`DenoiseRequest`、`DenoiseResult`、`StrategyUnavailable`、`Denoiser` 类名与构造签名（`models_dir, device=`）全部保留。原 `services/denoiser.py` 改为一行 re-export 垫片，`media.py`、`main.py`、现有测试 import 零改动。

```text
services/denoise/
├── __init__.py    # re-export 对外契约
├── types.py       # DenoiseRequest/Result、StrategyUnavailable、PREVIEW_LONG_EDGE、VALID_STRATEGIES
├── pure.py        # quantize_strength、chroma_h_params、strength_tag、relative_noise、blend_alpha（纯函数）
├── tiling.py      # scratch_budget()、plan_tiles()、hann_window()、merge_tiles()（全纯函数，零 GPU 依赖）
├── chroma_cpu.py  # 现役 chroma_split 原样迁入
├── chroma_ocl.py  # OCL 设备探测、plan 解析、UMat 全链路执行器、守卫与分块调度
├── nafnet.py      # NafnetRunner：OV/ORT 子 runner 懒加载、分块推理、α 混合
└── facade.py      # Denoiser 门面：执行计划缓存、请求分发、统一 try/except 回退
```

### 5.1 执行器协议

```python
class Executor(Protocol):
    backend_tag: str          # "cpu" | "opencl" | "openvino" | "ort-cuda" | "ort-cpu"
    def render(self, image: PILImage.Image, req: DenoiseRequest) -> PILImage.Image: ...
```

门面 `denoise()` 流程不变（解码 → 全幅 relNoise → 可选 1600 缩放 → strength=0 短路 → 执行器渲染 → 回 PIL），仅把最后一步换成执行器查表。

### 5.2 执行计划解析（进程内缓存一次）

- `resolve_chroma_plan(config_value) -> ChromaPlan`：`cv2.ocl.haveOpenCL()` 为真且枚举到设备时选 opencl，否则 cpu；多设备时独显优先（按 `cv2.ocl.Device` 的 type（dGPU > iGPU）与 `globalMemSize` 排序）。config `chroma_device`：`auto`（默认）探测、`opencl` 强制（不可用则警告回 cpu，不拒绝启动）、`cpu` 恒 CPU
- `resolve_nafnet_plan(config_value) -> NafnetPlan`：模型文件门控先行（沿用 `nafnet_available()` 只查文件不加载）；有 CUDA EP → `ort-cuda`；否则 OpenVINO 可见 GPU → `openvino`；否则 `ort-cpu`/OpenVINO CPU 兜底。`nafnet_device = auto|cpu|cuda` 语义沿用一期 config，cuda 不可用维持现有 BackendUnavailable 中文提示风格
- 计划解析结果挂在 Denoiser 实例上，首次请求时惰性解析（避免导入 cv2/OpenVINO 失败影响无关启动路径），解析失败按 cpu 降级并记日志

## 6. OpenCL chroma 执行器（`chroma_ocl.py`）

### 6.1 渲染路径

1. RGB numpy → UMat，`cvtColor` RGB→YUV 留在 GPU 侧；Python UMat 不支持切片，取通道用 `cv2.extractChannel`
2. 渲染前调 `tiling.scratch_budget(W, H, cn=2)`（§4.2 公式），与设备预算 `maxMemAllocSize × OCL_ALLOC_SAFETY(0.9)` 比较：
   - 预算内：整图 UMat 链路，Y 平面 `fastNlMeansDenoising` + 三通道 `fastNlMeansDenoisingColored` 取色度分量，合并后 GPU 侧 cvtColor 回 RGB，末尾一次 `.get()` 回主机
   - 超预算：进分块调度（§6.2）；设备属性读取失败时回退保守常量兜底（`OCL_FALLBACK_BUDGET = 1.5 GiB`）
3. 任何 cv2 异常（含硬异常与可检测的失败）向上抛给门面，门面捕获后用 `chroma_cpu` 执行器对**原图整图**重试一次，重试结果以 `cpu` 标签落缓存；重试再失败才让异常穿到路由层成 500

### 6.2 大图分块

- 竖条切分（沿 W 切，保持 H 不变使每条的 ⌈H/32⌉ 因子固定），从"单条预测分配 ≤ 设备预算 × 0.9"反推条数，向上取整
- 相邻条 **overlap=64px**（NLM 感受野 = searchHalf+templateHalf = 14px，64px 两倍余量），Hann 2D 窗融合， machinery 与原型 NAFNet 分块同构，落在共享的 `tiling.py`
- 条间在同一工作线程内顺序执行，UMat 随条释放；单条失败即整图放弃 OCL 回 CPU（不做条级 CPU 兜底，避免同图混合后端产生接缝）
- 实测锚点：20MP 切两条（2592×3888，每条 1.27 GiB）全图 ~10s；硬拼接缝相邻列 mean diff 6.87/255，overlap 融合后接缝不可见作为真机目验项

### 6.3 跨厂商适配

- 代码厂商中立，同一份 UMat 实现跑 Intel NEO 与 NVIDIA OpenCL 驱动；守卫阈值运行时从设备 `maxMemAllocSize` 读取、不写死任何厂商数字，显存更大的 N 卡上限更高、只会更少触发分块；1.5 GiB 常量仅在属性读取失败时兜底
- 混合显卡机器依赖 §5.2 的独显优先排序；`OPENCV_OPENCL_DEVICE` 环境变量仍作为最终兜底手段
- OCL JIT 二进制缓存由 OpenCV 按设备指纹自行管理（`%TEMP%/opencv/5.x/opencl_cache/`），应用层不干预

## 7. NAFNet 执行器（`nafnet.py`）

### 7.1  runner 与懒加载

- 模型路径沿用 `models_dir/denoise/nafnet-sidd-w32.onnx`；`NafnetRunner` 在首次 nafnet 请求时构造，之后进程内常驻
- 三个子 runner 与原型 `smoke_denoise.py` 同构：`OVRunner`（OpenVINO，静态形状 reshape + `CACHE_DIR`，GPU 时 FP16 提示，遥测关闭复用 `disable_openvino_telemetry()`）、`ORTRunner`（providers 复用 `select_ort_providers()`，CUDA 前复用 `preload_cuda_dlls()` 的 PATH 守卫）
- 引擎模块运行时才 import torch 系依赖的禁令维持：本模块只 import onnxruntime/openvino，且放在方法内部按需 import

### 7.2 线程安全（服务化与原型的关键差异）

- ORT `InferenceSession.run` 线程安全，会话共享
- **OpenVINO infer request 非线程安全**：禁止沿用原型"按形状缓存 infer request"的做法。compiled model 共享，每次调用 `create_infer_request()`；形状缓存仍保留在 compiled model 层（按输入形状 reshape 后编译的模型字典），请求对象随调用创建随释放
- 不同图片的并发请求不被 per-key 缓存锁互斥，上述规则必须成立；真机冒烟含并发项

### 7.3 推理与强度语义

- tile=512、overlap=64、Hann 融合，全部走共享 `tiling.py`；pad 到 16 的倍数规则与原型一致
- strength 5 档量化值即 α：`out = (1-α)·原图01 + α·NAFNet输出01`，在 float 域混合后再 uint8 钳制；α=0 由门面统一短路不进 runner
- 输出 `DenoiseResult.applied=True`、strategy="nafnet"；relNoise 仍由门面在全幅解码图上统一计算，runner 不关心

## 8. 缓存键与并发改造（`imaging/thumbnails.py`）

文件名与锁键从三段改四段：

```text
旧：denoise/{strategy}-{size_tag}-{strength_tag}.jpg
新：denoise/{strategy}-{backend_tag}-{size_tag}-{strength_tag}.jpg
例：chroma-opencl-1600-s050.jpg、chroma-cpu-full-s050.jpg
    nafnet-ort-cuda-full-s050.jpg、nafnet-openvino-1600-s025.jpg
```

- `denoise_cache_path()` 与 `ensure_denoise()` 签名加 backend_tag；锁键同步加该段，不同后端首请求互不阻塞
- backend_tag 由门面根据**实际产出结果的执行器**传入：OCL 重试回 CPU 时写 cpu 键，标签与内容永远一致
- ETag 加 backend 段：`"{sha1}-{strategy}-{backend}-{size}-{strength_tag}"`
- 旧三段格式文件不读取、不删除、不迁移，成为孤儿，admin purge 整库时清掉；`ThumbCacheUsage` 递归统计天然覆盖，无代码改动
- 永久缓存、per-key asyncio.Lock + 双检、`to_thread` 卸载、immutable 头全部维持一期口径

## 9. HTTP 契约

### 9.1 `GET /api/image/{id}/denoise`（改造，无入参变化）

- 查询参数 `strategy/strength/size` 与校验分层（400/422 信封）完全不变
- 新增响应头 `X-Denoise-Backend: <backend_tag>`，与 `X-Denoise-Applied`、`X-Rel-Noise`（仅新渲染）同列；缓存命中时 backend 由缓存键计划标签/实际同族文件标签带回，不依赖引擎结果
- nafnet 策略的 409 条件保持：功能总开关关、模型不可用、推理后端不可用；chroma 不因 GPU 不可用而 409（恒有 CPU 兜底）
- NAFNet 首次请求的会话初始化/形状编译耗时计入本次请求，被前端现有角标覆盖

### 9.2 `GET /api/denoise/capabilities`（新增）

普通登录用户可访问（非 admin），本地文件模式不调用。响应：

```json
{
  "enabled": true,
  "strategies": [
    {"name": "chroma", "available": true, "backend": "opencl"}
  ],
  "plans": {"chroma": "opencl", "nafnet": null}
}
```

- **模型文件缺失时不返回 nafnet 策略条目**（Phase 4 Global Constraints：能力清单隐藏 NAFNet），`plans.nafnet=null`；模型存在但计划解析失败（如强制 cuda 无 CUDA EP）时返回 `{"name":"nafnet","available":false,"reason":"…"}` 条目，`plans.nafnet=null`
- 数据来自 §5.2 的计划解析（触发一次惰性解析并缓存），reason 文案复用 `unavailable_reason()` / `NafnetUnavailable`
- 仅读操作，天然幂等，不挂缓存头（计划进程内不变，前端挂载时拉一次）

## 10. 配置（`core/config.py` 扩展 `[denoise]` 段）

```toml
[denoise]
# enabled = true
# relnoise_hint_threshold = 0.01
# nafnet_device = "auto"      # 既有：auto|cpu|cuda
# chroma_device = "auto"      # 新增：auto|opencl|cpu；非法值回 auto 并 warning
```

引擎标定常量（不进 config，集中模块顶部，同 `CHROMA_*_H_MAX` 风格）：`OCL_ALLOC_SAFETY = 0.9`（占 maxMemAllocSize 的安全系数）、`OCL_FALLBACK_BUDGET = 1.5 GiB`（设备属性读不到时的兜底）、`OCL_TILE_OVERLAP = 64`、`NAFNET_TILE = 512`、`NAFNET_TILE_OVERLAP = 64`。

## 11. 前端联动

### 11.1 capabilities 接入

- 编辑器挂载（图库模式）拉 `GET /api/denoise/capabilities`，替代 [FilterPreviewView.vue](../../../frontend/src/views/FilterPreviewView.vue) 现硬编码的 `:available-strategies="isLocal ? [] : ['chroma']"`；拉取失败按仅 chroma 可用降级，不阻断编辑器
- AdjustPanel 现有 nafnet 条件渲染（`availableStrategies.includes('nafnet')`）零改动即可生效

### 11.2 策略切换 reload 缺口修复

现役 `onDenoiseUpdate()` 仅在 enabled 翻转时调 `reloadSourceImage()`，降噪已开启时切换 strategy 只改 state 不换源，画面停留旧策略纹理。修复：**enabled 翻转或 strategy 变化都触发 reload**；纯 strength 变化维持松手 commit 才请求的现状。URL 含 strategy 参数，浏览器 immutable 缓存按策略自然分流。

### 11.3 失败语义分级

- 409（能力类：nafnet 模型缺失/后端不可用/总开关关）：把 denoise.strategy 切回 `"chroma"` 并以现有角标/提示样式告知，**保持降噪开启**，重新触发一次 chroma 换源；正常路径下 capabilities 已隐藏不可用项，409 只在竞态（部署变化）时出现
- 其他错误（500/404/解码失败）：维持一期行为——alert 中文提示、关闭降噪开关、回退非降噪原图
- 角标文案表（`denoiseStatus.ts`）不新增 kind；NAFNet 的长等待自然命中现有 8s 慢等待文案

## 12. 错误处理矩阵

| 故障 | 服务端行为 | 用户感知 |
| --- | --- | --- |
| 无 OpenCL 设备/初始化异常 | chroma plan 落 cpu，日志 | 无感知，功能正常 |
| config 强制 opencl 但不可用 | warning 后回 cpu，不拒绝启动 | 无感知 |
| scratch 预测超设备预算（maxMemAllocSize×0.9） | 不试整图，直接分块 | 仅耗时变化 |
| 分块中单条 OCL 失败 | 整图放弃 OCL，CPU 整图重试，写 cpu 键 | 无感知（角标耗时变长） |
| CPU 重试也失败 | 500 通用信封，不泄漏路径 | alert + 关开关回原图 |
| NAFNet 模型缺失 | 不进 capabilities；直调 409 | 入口隐藏；竞态下自动切 chroma |
| NAFNet 推理失败/OOM | 500 | alert + 关开关回原图 |
| NAFNet CUDA 不可用且 config 强制 cuda | plan 阶段给 unavailable reason，capabilities 标不可用 | 入口隐藏带原因 |
| 缓存目录不可写 | 沿用缩略图错误处理 → 500 | alert + 回原图 |

## 13. 并发与资源生命周期

- OCL context 跨线程共享、执行上下文线程局部：`to_thread` 工作线程首次使用自动初始化；单次渲染的全部 UMat 操作封闭在同一线程内
- NAFNet：§7.2 的 request 规则；会话与 compiled model 字典常驻，无显式卸载；117MB 模型的内存代价仅在首次 nafnet 请求后发生
- 缓存锁字典随 key 累积的取舍沿用一期；分块渲染期间持有 per-key 锁，同参数并发仍合并为一次渲染
- 真机冒烟新增：并发不同图片的 NAFNet 请求（验证 OV request 规则）、并发 OCL 分块渲染（验证 UMat 线程封闭性）

## 14. 测试策略

### 14.1 纯函数单测（零硬件，CI 必跑）

- `tiling.scratch_budget`：以 §4.2 公式手算值为锚点（1600 cn=2→0.49 GiB、4416→3.68 GiB、4800→4.34 GiB、5184 cn=2→5.07 GiB、cn=1→2.53 GiB），并断言 4 GiB 预算下前两个/后两个的整图/分块分流结果
- 设备预算判定：假 maxMemAllocSize 注入，验证安全系数、属性读取失败走 1.5 GiB 兜底常量两条分支
- `plan_tiles`：条数反推、overlap 起点、最后一条吸附边缘；Hann 窗权重和严格为正、融合形状还原
- `blend_alpha`：α=0/1 端点、线性关系、float 域钳制
- 既有量化/h 映射/relNoise 测试随搬家平移，断言不变

### 14.2 plan 解析（monkeypatch，无硬件）

- 独显优先排序、无设备回 cpu、config 三分支、nafnet 三栈选择与不可用 reason

### 14.3 执行器（带能力门控）

- OCL：无 GPU 环境自动 skip 的集成测试；有 GPU 时验证 1600 整图路径、强制小阈值注入分块、注入异常断言落 cpu 缓存键；分块 vs 整图的 mean/p99 diff 接缝对照（原型 seam_check 方法）
- NAFNet：duck-type 假 session 验证 tile 调度、α 档输出、并发调用下 infer request 不共享；真模型计时只进冒烟

### 14.4 端点与前端

- 缓存四段键/锁/ETag：各 backend 独立文件、回退写 cpu 键、旧格式孤儿不被读取
- capabilities：开关/缺模型/双计划四态矩阵
- 前端：capabilities 拉取与降级、nafnet 条件渲染、**策略切换触发 reload 的回归测试**、409 自动切 chroma、现有 812+927 测试保持全绿

### 14.5 真机冒烟

- Iris Xe 机：OCL 1600 目验（与 CPU 输出对比）、20MP 分块接缝目验、`X-Denoise-Backend` 头核对、并发压测、JIT 冷启动与二次命中
- 3060 机：NAFNet ORT-CUDA 全链路计时（补 §4.3 空缺）、OCL 在 NVIDIA OpenCL 驱动上的守卫行为、nafnet 五档 α 目验、两策略缓存目录并存核对

## 15. 分期交付

前置：`feat/denoise` 完成一期真机冒烟 → ff 合并 main → 从 main 切新分支（建议名 `feat/denoise-gpu`）。

**Phase 3 — OpenCL chroma（前端零功能变化）**

1. 小包重构：纯搬家 + re-export 垫片，现有测试全绿
2. `tiling.py` 纯函数与单测
3. `chroma_ocl.py`：设备探测、plan、UMat 链路、守卫、分块、回退
4. config `chroma_device`、缓存四段键、`X-Denoise-Backend`
5. 后端测试与本机 Iris Xe 冒烟

**Phase 4 — NAFNet 产品化**

1. `nafnet.py` 双栈 runner（含 OV request 线程安全规则）与 α 语义
2. capabilities 端点与计划解析接入
3. 前端：capabilities 拉取、策略入口、reload 缺口修复、409 分级
4. 模型部署文档（models/denoise/README 或部署指南章节）
5. 前后端测试 + 两机冒烟

每期独立可上线、测试全绿、单独 commit 序列；Phase 3 合并后即使 Phase 4 暂缓，chroma 提速已独立产生价值。

## 16. 待定与标定项

- 0.9 安全系数在 3060（NVIDIA OpenCL）上的实测校准：maxMemAllocSize 与真实可分配量之间的驱动保留余量，真机数据再定
- OCL 分块的目验接缝阈值（mean/p99）在真实照片上的可接受界，冒烟后量化
- NAFNet 在 3060 的实测计时决定是否需要把异步作业提前
- `relnoise_hint_threshold` 中间档样品标定（一期遗留，与本期无耦合）
