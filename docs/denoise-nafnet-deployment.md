# 降噪执行后端部署：OpenCL chroma 与 NAFNet

本文说明两种降噪策略的运行条件、模型部署、配置项、缓存布局与故障排查。
设计依据见 `docs/superpowers/specs/2026-12-15-denoise-opencl-nafnet-design.md`。

## 1. chroma（默认，无需模型）

`chroma` 使用 OpenCV 的 NL-means 色度分离路径，始终可用。

- `chroma_device = "auto"`（默认）：检测到可用 OpenCL 设备时走 T-API/UMat；
  大图按设备单 buffer 上限进行竖条分块；任何 OCL 硬异常整图回退 CPU。
- `chroma_device = "opencl"`：强制要求 OpenCL；不可用时记录 warning 并回退 CPU，
  不拒绝服务启动。
- `chroma_device = "cpu"`：始终使用 CPU。

OpenCV 5 的 Python 绑定把 `cv2.ocl.Device` 的成员暴露为方法
（如 `name()`、`maxMemAllocSize()`），运行时已兼容方法式与属性式两种形态。
设备预算按 spec §4.2 的内核 scratch 分配公式预测，并乘 `0.9` 安全系数；
读取不到上限时使用 `1.5 GiB` 兜底预算。

> 已知取舍：CPU 成品缓存一旦存在，opencl 计划的请求会直接复用它，
> 即使之后 GPU 恢复也不会自动重渲染升级。需要重新生成 GPU 版本时，
> 用 admin 清理降噪缓存。

## 2. NAFNet（可选，需部署 ONNX）

NAFNet-width32 是第二种策略 `nafnet`，适合高强度深度平滑。运行时不依赖
torch；`onnxruntime` 与 `openvino` 均为现有依赖，无需额外安装。

### 2.1 模型文件

放置路径（相对 `[app].models_dir`，默认 `backend/models/`）：

```text
backend/models/denoise/nafnet-sidd-w32.onnx
```

文件约 117 MB，已被 `.gitignore` 覆盖，不随仓库分发。缺失时：

- `/api/denoise/capabilities` 不返回 `nafnet` 策略项，`plans.nafnet` 为 `null`；
- 前端不显示「深度平滑」选项；
- 直接请求 `strategy=nafnet` 返回 `409 strategy_unavailable`，服务其余功能不受影响。

### 2.2 从官方权重导出

在**准备模型的机器**上执行一次（CPU 版 torch 即可）：

```bash
pip install torch onnx onnxruntime
```

1. 打开 NAFNet 官方仓库 <https://github.com/megvii-research/NAFNet>，
   在 README 的 Pre-trained Models 表中下载 **Denoising / SIDD / NAFNet-width32**
   权重（不要下成 GoPro 去模糊或 width64）。
2. 将 `NAFNet-SIDD-width32.pth` 放到 `backend/models/denoise/`。
3. 在仓库根目录运行：

```bash
python scripts/export_denoise_onnx.py
```

导出脚本会从 checkpoint 反推结构参数，并生成上述 ONNX 路径。模型输入为
NCHW RGB float32、值域 `[0,1]`，H/W 必须为 16 的倍数；运行时会在 numpy 侧
pad 到 16 的倍数并按 512×512、overlap 64 分块，再裁回原尺寸。

### 2.3 执行栈选择

`config.toml` 的 `[denoise]` 段：

```toml
[denoise]
# auto | cpu | cuda
nafnet_device = "auto"
# auto | opencl | cpu
chroma_device = "auto"
```

`nafnet_device` 语义：

| 值 | 行为 |
| --- | --- |
| `auto` | 有 CUDA Execution Provider → `ort-cuda`；否则探测 OpenVINO GPU → `openvino`（GPU/FP16）；再否则 `openvino` CPU |
| `cpu` | 强制 OpenVINO CPU（原型实测通常快于 ORT CPU），不会重新探测并改用 GPU |
| `cuda` | 强制 ORT-CUDA；环境没有 CUDA EP 时抛 `NafnetUnavailable`，capabilities 显示不可用、降噪请求返回 409 |

实际 backend 标签：`ort-cuda`、`openvino`、`ort-cpu`。正常自动计划的
CPU 路径为 `openvino`；`ort-cpu` 仅保留给显式构造的 ORT CPU 适配器与
测试，**当前没有 OpenVINO 失败后自动回退 ORT-CPU 的执行链**。

模型与会话均在首次 NAFNet 请求时惰性加载。OpenVINO compiled model 按输入
形状缓存，但 **infer request 每次调用新建**，不跨线程共享；ORT session 可共享。

## 3. 缓存与响应头

降噪 JPEG 缓存路径：

```text
<cache>/<sha1前2位>/<sha1>/denoise/{strategy}-{backend}-{size}-{strength}.jpg
```

示例：

```text
chroma-opencl-1600-s050.jpg
chroma-cpu-full-s100.jpg
nafnet-openvino-1600-s050.jpg
nafnet-ort-cuda-full-s075.jpg
```

- `size`：`1600` 或 `full`；`strength`：量化后的五档 `s000/s025/s050/s075/s100`。
- `strength=0` 不执行任何推理，统一使用 `cpu` 标签（如 `nafnet-cpu-1600-s000.jpg`），
  因此不会随推理设备变化产生重复缓存。
- 旧三段文件名（无 backend 段）不迁移、不读取；admin「清空缩略图缓存」会
  rmtree 整个 `thumbnails` 缓存根，各图片下的 `denoise/` 目录与新旧文件都会被回收。
- 响应头 `X-Denoise-Backend` 与 ETag 中的 backend 段表示实际产出该文件的执行器；
  OCL 运行中失败回退 CPU 时，结果按 `cpu` 键落盘并返回。

OpenVINO 的编译缓存位于系统临时目录：

- Windows：`%TEMP%\myphoto-ov-cache`
- Linux/macOS：`$TMPDIR`/`/tmp/myphoto-ov-cache`

该目录可跨进程复用；删除后首次请求会重新编译，不影响正确性。

## 4. 能力清单

`GET /api/denoise/capabilities`（普通登录用户可读）返回：

```json
{
  "enabled": true,
  "strategies": [
    {"name": "chroma", "available": true, "backend": "opencl"},
    {"name": "nafnet", "available": true, "backend": "openvino"}
  ],
  "plans": {"chroma": "opencl", "nafnet": "openvino"}
}
```

- 模型文件缺失：不返回 nafnet 条目，`plans.nafnet=null`。
- 模型存在但计划不可行（如强制 cuda 却无 CUDA EP）：返回
  `{"name":"nafnet","available":false,"reason":"..."}`，`plans.nafnet=null`。
- `enabled=false`：仍返回 200 与 `enabled=false`，前端隐藏整块；
  图片降噪端点本身继续返回既有 409。

## 5. 故障排查

| 现象 | 检查 |
| --- | --- |
| chroma 一直用 CPU | 看启动/首次请求日志中的 OpenCL 设备名与 `maxMemAllocSize`；无设备时 auto 会记录回退原因。也可用 `OPENCV_OPENCL_DEVICE` 固定/排除设备 |
| 大图比预期慢、日志出现 `OCL 大图分块` | 正常的预算保护；每条竖条独立执行并在线性 ramp 重叠区融合。若设备驱动静默回退 CPU，像素仍正确，仅失去加速 |
| nafnet 选项不出现 | 确认 ONNX 路径与 `models_dir`；刷新编辑器页面重新拉取 capabilities |
| nafnet 返回 409 | 查看响应 `error.message`：模型缺失、强制 cuda 无 EP、会话初始化或 OpenVINO 形状编译失败均会归一为 `strategy_unavailable` |
| 首次 nafnet 请求慢 | 包含模型加载与形状编译；OpenVINO 编译缓存目录可加速后续进程。1600 档首次约 10 秒量级，20MP 全尺寸明显更慢 |
| 切策略后仍显示旧图 | 前端在激活态切换策略会立即重新拉取；若 nafnet 因能力竞态返回 409，会自动切回 chroma 并保持降噪开启 |

真实模型的两栈最小验证（仓库根目录）：

```bash
python - <<'PY'
from pathlib import Path
from PIL import Image
from myphoto.services.denoise.nafnet import resolve_nafnet_plan, NafnetRunner

m = Path("backend/models/denoise/nafnet-sidd-w32.onnx")
plan = resolve_nafnet_plan("auto", m)
img = Image.new("RGB", (160, 128), (120, 120, 120))
out = NafnetRunner(m, plan).render(img, 0.5)
print(plan, out.size, out.mode)
PY
```
