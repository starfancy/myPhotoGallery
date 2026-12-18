# myPhotoGallery 部署指南

[English](../README.md) · [简体中文](../README.zh-CN.md)

本文介绍两种典型部署形态：

1. **家庭局域网 HTTP**：使用随仓库提供的 `Caddyfile`，Caddy 在 80 端口
   直接提供 HTTP 服务，适合家里 Wi-Fi / 内网使用，无需域名与证书。
2. **公网域名 + 自动 HTTPS**：把 Caddy 的监听地址换成域名，Caddy 自动
   向 Let's Encrypt 申请并续期证书，自动把 HTTP 跳转到 HTTPS。

> 提示：不使用 Caddy 也能运行。`myphoto serve` 本身会直接托管
> `frontend/dist/` 与 `/api`；全新安装默认监听 `0.0.0.0:8080`，局域网内
> 直接访问 `http://<局域网 IP>:8080` 即可。仓库不提供 `config.toml`，
> 它在首次运行时自动生成，默认即监听 `0.0.0.0:8080`；形态二会介绍如何
> 在 Caddy 后方把 `listen_host` 改为 `127.0.0.1`。Caddy 方案的好处是
> 80 端口、压缩、静态资源缓存与统一入口。

## 前置准备

两种形态都需要先准备好后端与前端产物：

```bash
# 1) 后端可运行（详见 README 快速开始）
myphoto serve
# 默认读取项目根 config.toml，监听 0.0.0.0:8080

# 2) 构建前端（在项目根执行）
pnpm --dir frontend install
pnpm --dir frontend build
# 产物在 frontend/dist/
```

另外需要安装 [Caddy](https://caddyserver.com/docs/install)（Windows 上
把 `caddy.exe` 放到 PATH 或项目根即可）。

---

## 形态一：家庭局域网 HTTP（随仓库 Caddyfile）

仓库根目录的 `Caddyfile` 已配置为监听所有网卡的 80 端口（`:80`，仅
HTTP）。**在项目根目录**启动 Caddy（文件中的相对路径
`./frontend/dist` 相对于启动时的工作目录）：

```bash
caddy run          # 前台运行，日志直接输出，便于首次调试
caddy start        # 后台运行
caddy reload       # 修改 Caddyfile 后热加载
caddy validate     # 不启动，仅检查配置语法
```

启动顺序：先后端 `myphoto serve`，再启动 Caddy（顺序反了也不会报错，
但在后端就绪前打开页面 API 会失败）。

### Caddyfile 的四项职责

1. **静态托管**：把 `frontend/dist/` 作为站点根目录，并对 JS/CSS/SVG
   等文本资源启用 gzip / zstd 压缩。
2. **SPA 回退**：不存在的文件路径一律回退 `index.html`
   （`try_files`），刷新 `/browse/...` 这类前端路由不会 404。
3. **缓存策略**：`/assets/*`（Vite 产物文件名带内容哈希）强缓存一年；
   `index.html` 不缓存，保证发版后立即引用到新哈希资源。
4. **API 反向代理**：`/api/*` 原样转发到本机
   `127.0.0.1:8080`（不剥离 `/api` 前缀），并自动附带
   `X-Forwarded-For` / `X-Forwarded-Proto`。

### 访问

在同一局域网的设备上打开：

```text
http://<服务器局域网 IP>/
```

例如 `http://192.168.1.20/`。服务器本机也建议用局域网 IP 访问（见下方
常见问题）。

### 常见问题

#### 本机 80 端口被 Watt Toolkit（Steam++）占用

开发机上安装 Watt Toolkit 后，它的加速功能会占用本机回环的 80 端口，
此时在服务器本机用浏览器打开 `http://127.0.0.1/` 或
`http://localhost/` 看到的是 Watt Toolkit 而不是相册。处理办法：

- **办法一（推荐）：用局域网 IP 访问。** 在本机或其他设备上打开
  `http://<局域网 IP>/`，请求走物理网卡而非回环，即可直达 Caddy。
- **办法二：改 Caddy 监听端口。** 把 `Caddyfile` 第一行的 `:80` 改成
  其他端口（如 `:8088`），执行 `caddy reload`，然后访问
  `http://<局域网 IP>:8088/`。
- **办法三：退出 Watt Toolkit（或关闭其网络加速）后再启动 Caddy。**

若 `caddy run` 启动时直接报 80 端口 bind 失败，说明 80 端口被整体
占用，只能使用办法二或办法三。

#### 其他设备无法访问（Windows 防火墙）

首次运行 `caddy run` 时 Windows 通常会弹出防火墙授权提示，请勾选
“专用网络”。也可以用管理员 PowerShell 手动放行：

```powershell
New-NetFirewallRule -DisplayName "myPhotoGallery Caddy HTTP" `
  -Direction Inbound -Protocol TCP -LocalPort 80 -Action Allow -Profile Private
```

同时确认手机 / 其他电脑与服务器连在同一网段，且服务器使用的是专用
（家庭）网络配置文件。改用其他端口（如常见问题中的 `:8088`）时，请把
规则中的 `-LocalPort 80` 改成对应端口；不经过 Caddy、直接用
`myphoto serve` 的 8080 端口对外提供访问时，则需另行添加一条放行 TCP
8080 入站的规则。

---

## 形态二：公网域名 + 自动 HTTPS

### 1. 修改 Caddyfile

把第一行的 `:80` 改成你的域名：

```caddyfile
photos.example.com {
    # 块内其余内容保持不变
}
```

确认域名的 A / AAAA 记录已指向本机，且公网入站 80、443 端口开放。
执行 `caddy reload`（或重启 Caddy）后，Caddy 会自动向 Let's Encrypt
申请证书、续期，并把 HTTP 请求自动重定向到 HTTPS，无需其他配置。

### 2. 后端必须配置 trusted_proxies

经过反向代理后，后端看到的 TCP 对端永远是 `127.0.0.1`，真实客户端 IP
需要从 `X-Forwarded-For` 获取。请在项目根 `config.toml` 中设置：

```toml
[security]
trusted_proxies = ["127.0.0.1", "::1"]

[app]
# 与 Caddy 同机部署时建议只监听回环，8080 不对公网暴露
listen_host = "127.0.0.1"
listen_port = 8080
```

语义：只有来自可信代理（此处即本机 Caddy）的 `X-Forwarded-For` 才会
被采纳；未配置时后端忽略该请求头，所有请求都会被判定为来自
`127.0.0.1`，导致局域网 / 远程访问范围（access_scope）判定失真。该
项也可以在管理后台「设置 → 可信代理」中修改。

### 3. viewer 账号的访问范围（lan_only / remote_allowed）

每个账号都有访问范围属性：

- `lan_only`（默认）：只允许在局域网内使用。有效客户端 IP 不属于私网
  地址段时，**登录环节即被拒绝**（HTTP 403 `access_scope_violation`），
  已登录会话的后续 API 请求同样会被拒绝。被判定为“局域网”的范围是
  `10.0.0.0/8`、`172.16.0.0/12`、`192.168.0.0/16`、`127.0.0.0/8`、
  `fc00::/7` 与 `::1`。
- `remote_allowed`：不限制网络位置，可经公网访问（viewer 仍需被授予
  具体图库权限；未授权图库返回 404）。

因此对公网部署：

- 初始 admin 账号默认是 `remote_allowed`，确保你首次能从公网登录；
  登录后可按需改回 `lan_only`。
- 需要远程使用的 viewer 账号，请在「用户管理」中把访问范围改为
  `remote_allowed`；其余账号保持 `lan_only`，即使站点暴露在公网也无法
  从外部登录。

---

## 进程常驻

### Windows

Caddy 本身支持后台运行：

```bash
caddy start     # 后台启动
caddy stop      # 停止
```

后端 `myphoto serve` 没有内置服务模式，推荐用「任务计划程序」在登录
时自动启动。可用管理员 PowerShell 注册：

```powershell
$repo = "E:\code\claude\myPhotoGallery"
$action = New-ScheduledTaskAction `
  -Execute "$repo\.venv\Scripts\myphoto.exe" `
  -Argument "serve" `
  -WorkingDirectory $repo
$trigger = New-ScheduledTaskTrigger -AtLogOn
Register-ScheduledTask -TaskName "myPhotoGallery" `
  -Action $action -Trigger $trigger
```

日志默认只输出到控制台。需要留存日志时，不要直接调用 `myphoto.exe`，
改为把 `-Execute` 设为 `pwsh.exe`（或 `powershell.exe`）并把
`-Argument` 设为带重定向的命令字符串，例如
`-NoProfile -Command "& '$repo\.venv\Scripts\myphoto.exe' serve *>> '$repo\serve.log'"`。
Caddy 也可以用同样方式注册计划任务执行
`caddy run --config Caddyfile`，避免手工 `caddy start`。

### Linux（可选 systemd 示例）

```ini
# /etc/systemd/system/myphoto.service
[Unit]
Description=myPhotoGallery backend
After=network.target

[Service]
Type=simple
WorkingDirectory=/opt/myPhotoGallery
Environment=MYPHOTO_CONFIG=/opt/myPhotoGallery/config.toml
ExecStart=/opt/myPhotoGallery/.venv/bin/myphoto serve
Restart=on-failure
RestartSec=3
User=www-data

[Install]
WantedBy=multi-user.target
```

```bash
sudo systemctl daemon-reload
sudo systemctl enable --now myphoto
```

注意：服务账号（此处为 `www-data`）必须对 `data_dir`（默认即
`config.toml` 所在目录）及其 `.cache/` 子目录拥有写权限，否则缩略图
缓存与数据库写入会失败；同时还要对每个图库 root 下的 `.trash/` 目录
拥有写权限，否则界面中的删除 / 还原操作会失败。

Caddy 在各发行版上有官方安装包，安装后通常自带 systemd service；把
仓库内的 `Caddyfile` 内容合入 `/etc/caddy/Caddyfile` 并
`sudo systemctl reload caddy` 即可。

本项目不提供 Docker 镜像或容器部署配置。

---

## 图像降噪后端与 NAFNet 模型（可选）

### 1. 功能与请求形态

编辑器「调整 → AI 降噪」提供两种策略：

- **`chroma`（默认，推荐）**：色度分离 NL-means，无需模型。亮度通道
  轻度降噪、色度通道强力降噪，适合高 ISO 夜景和彩色噪点。
- **`nafnet`（可选）**：NAFNet-width32 SIDD 深度平滑，需要约 117 MB 的
  ONNX 权重；更偏整体平滑，可能损失细纹理，推理也明显更慢。

降噪只用于**图库模式**，在服务端解码后的 RGB 图像上执行；RAW 优先使用
内嵌 JPEG 预览，不是 Bayer 域降噪。本地图片模式（`local=1`）不上传，
因此不显示降噪区块。结果不回写原图，也不进入前端调色参数。

强度量化为 `0 / 0.25 / 0.5 / 0.75 / 1` 五档，默认关闭、开启后为 0.5。
`size=1600` 必要时先把长边缩至 1600px 再降噪（JPEG q85），`size=full`
处理原尺寸（JPEG q92）。降噪缓存本身不带 EXIF，导出时由原有导出流程从
原图重新注入。前端松手提交强度，切换策略或重新开启会立即换源；100%
查看和导出会按需请求 full 版本。

相关接口均要求登录并校验图库权限：

```text
GET /api/denoise/capabilities
GET /api/image/{image_id}/denoise?strategy=chroma&strength=0.5&size=1600
```

`size` 仅接受 `1600` 或 `full`。新渲染响应中的 `X-Denoise-Backend` 是
实际产出后端（`opencl`、`cpu`、`openvino` 或 `ort-cuda`），可用于确认
加速是否生效；`X-Rel-Noise` 仅在新渲染时返回，缓存命中时省略。

### 2. 配置

在项目根 `config.toml` 中配置（首次生成的模板已有 `[denoise]` 段头，
具体键为注释状态）：

```toml
[denoise]
enabled = true
# 低噪声提示阈值；当前前端固定使用默认 0.01，修改此值不会改变页面提示
# relnoise_hint_threshold = 0.01
chroma_device = "auto"   # auto | opencl | cpu
nafnet_device = "auto"   # auto | cpu | cuda
```

- `enabled = false`：前端隐藏入口，降噪接口返回 409；其他编辑功能不受
  影响。
- 非法设备值记录 warning 并回退 `auto`；配置在服务启动时读取，修改后
  重启服务。
- NAFNet 模型目录复用 `[tagging].models_dir`（默认 `backend/models/`，
  相对 `config.toml` 所在目录解析）。即使 `[tagging] enabled = false`，
  只要 NAFNet 文件就位，降噪仍可使用。
- 服务账号必须对 `<data_dir>/.cache/` 可写；OpenVINO 还需能在系统临时
  目录创建 `myphoto-ov-cache/`（通常默认即可）。

### 3. chroma：OpenCL 与 CPU

`chroma` 随 `opencv-python`、NumPy、Pillow 等常规依赖安装，不需要额外
模型。`auto` 检测到可用 OpenCL 设备时使用 OpenCV UMat/T-API 路径；否则
使用 CPU。执行过程中发生 OpenCL 异常时，整图自动回退 CPU 重试，不会把
半条 OpenCL 结果和另一条 CPU 结果混在同一张图里。

大图会按设备 `CL_DEVICE_MAX_MEM_ALLOC_SIZE × 0.9` 和 NL-means scratch
预算逐段判断；超过单 buffer 上限时沿宽度切成竖条，相邻条 overlap 64px，
在线性 ramp 权重下融合。设备属性读取失败时使用 1.5 GiB 保守预算。
排查驱动问题或希望固定 CPU 时设置：

```toml
[denoise]
chroma_device = "cpu"
```

要获得已验证的 OpenCL NL-means 加速，建议使用 **OpenCV 5.x 官方 wheel**
（本机验证版本为 5.0.0）；OpenCV 4.x 不保证包含同一套 OpenCL NL-means
内核。OpenCL 静默回退 CPU 时像素仍正确，只是没有加速，可通过响应头
`X-Denoise-Backend` 与日志辨认。

### 4. NAFNet：模型准备与部署

模型文件不随 git 分发。目标服务器上的最终路径必须是：

```text
<[tagging].models_dir>/denoise/nafnet-sidd-w32.onnx
# 默认：backend/models/denoise/nafnet-sidd-w32.onnx（约 117 MB）
```

准备步骤：

1. 在另一台准备机上打开 [NAFNet 官方仓库](https://github.com/megvii-research/NAFNet)，
   从 README 的 Pre-trained Models 表下载 **Denoising / SIDD /
   NAFNet-width32** 权重，保存为
   `backend/models/denoise/NAFNet-SIDD-width32.pth`。不要使用 GoPro
   去模糊权重。
2. 准备机需一次性安装 `torch`、`onnx`、`onnxruntime`，然后在仓库根执行：

   ```bash
   python scripts/export_denoise_onnx.py
   ```

   导出脚本会从 checkpoint 反推并严格核对网络结构，生成上述 ONNX，
   还会比较 PyTorch 与 ORT CPU 输出。
3. 只把 ONNX 拷到服务器即可；`.pth` 和 PyTorch 均不需要。推理使用的
   `openvino` 与 `onnxruntime` 已在 `pyproject.toml` 中声明。
4. 重启服务并重新打开编辑器。模型缺失时 `/api/denoise/capabilities`
   不返回 `nafnet` 策略项，前端隐藏「深度平滑」；文件存在但后端计划或
   初始化失败时，能力清单会给出不可用原因。

后端选择：

| `nafnet_device` | 实际行为 |
| --- | --- |
| `auto`（默认） | 有 CUDA Execution Provider 时选 `ort-cuda`；否则探测 OpenVINO GPU（Intel GPU 使用 FP16），再否则 OpenVINO CPU。 |
| `cpu` | 固定 OpenVINO CPU，不再探测 ORT/CUDA 或 OpenVINO GPU。 |
| `cuda` | 强制 ORT-CUDA；环境没有 CUDA EP，或会话创建后实际 providers 不含 CUDA 时返回 409，不静默按 CPU 成功处理。 |

注意：NAFNet **没有 OpenVINO → ORT-CPU 的自动回退链**。OpenVINO 初始化、
形状编译或推理失败时，本次请求失败；前端会自动切回 `chroma` 并保持降噪
开启。需要纯 CPU 时显式使用 `nafnet_device = "cpu"`。

NVIDIA CUDA 加速的 `onnxruntime-gpu` 互斥安装、CUDA Toolkit / cuDNN 版本
与 DLL 预加载步骤见下文[智能标签 CUDA 章节](#2-cuda-加速nvidia-显卡可选)，
两套功能共用同一 ORT 运行环境。升级 ORT 或显卡驱动后，用实际降噪响应的
`X-Denoise-Backend: ort-cuda` 确认。

OpenVINO 按输入形状缓存 compiled model，但每次推理新建 infer request，
可安全处理并发请求。首次遇到新 tile 形状需要编译；编译缓存在：

```text
Windows: %TEMP%\myphoto-ov-cache
Linux:   $TMPDIR/myphoto-ov-cache 或 /tmp/myphoto-ov-cache
```

删除该目录不会影响模型或图库，只会在下次请求时重新编译。

### 5. 性能参考

以下为 2026-12 在 i5-11320H + Iris Xe 上的实测量级，不是所有图片的
保证值；首次请求还包含模型加载 / 编译：

| 任务 | 参考耗时 |
| --- | ---: |
| chroma 1600 档，OpenCL 暖缓存 | 约 0.7–1.0 s |
| chroma 1600 档，CPU | 约 3.5 s |
| chroma 20MP 全尺寸，CPU | 约 32 s |
| NAFNet 1600 档，OpenVINO GPU FP16 | 约 10 s（12 tiles） |
| NAFNet 20MP 全尺寸，OpenVINO GPU FP16 | 约 70 s |
| NAFNet 20MP 全尺寸，OpenVINO CPU | 约 143 s |

NAFNet 全尺寸是同步按需请求，首次等待较长；结果落盘后再次访问直接命中
缓存。CUDA 收益需在目标 NVIDIA 主机实测。

### 6. 缓存、升级与故障排查

缓存文件位于：

```text
<data_dir>/.cache/thumbnails/<sha1前2位>/<sha1>/denoise/
  {strategy}-{backend}-{size}-{strength}.jpg

例：nafnet-openvino-1600-s025.jpg
    chroma-opencl-full-s050.jpg
    chroma-cpu-1600-s050.jpg
```

- 缓存键包含图片 sha1、策略、**实际后端**、尺寸与量化强度；ETag 同样
  包含这些维度，响应为一年 immutable 缓存。
- chroma 计划为 `opencl` 时，如果同参数 `cpu` 成品已存在，会直接复用
  CPU 同族文件；此后即使 GPU 恢复也不会自动重渲染升级，需清理缓存。
- 缓存没有模型版本或算法版本字段。**替换 NAFNet ONNX、修改推理/融合
  算法后，旧 JPEG 仍会命中**；请通过管理后台清理缩略图缓存，或在停服
  后删除对应图片的 `denoise/` 目录，再重新生成。
- 缓存可完全重建，备份时无需包含 `.cache/`；清理缩略图缓存也会删除
  已生成的降噪变体，不影响原图、数据库或 LUT。

常见问题：

| 现象 | 处理 |
| --- | --- |
| 没有「AI 降噪」区块 | 确认不是 `local=1` 本地模式；检查 `[denoise] enabled`、图库权限与 `/api/denoise/capabilities`。 |
| 没有「深度平滑」选项 | 检查 ONNX 是否位于 `<models_dir>/denoise/nafnet-sidd-w32.onnx`；模型存在但不可用时查看 capabilities 的 reason 与服务日志。 |
| NAFNet 返回 409 | 多为强制 CUDA 不可用、CUDA/cuDNN 缺失、实际 EP 不符，或 OpenVINO 初始化/形状编译失败。按日志处理；前端会自动切回 chroma。 |
| chroma 一直走 CPU / 大图很慢 | 检查 OpenCL 设备、OpenCV 版本与 `maxMemAllocSize`；大图会触发竖条分块，CPU 全尺寸本身较慢。 |
| 更换模型后画面仍是旧结果 | 旧降噪缓存命中，按上文清理对应缓存。 |

更细的模型导出与历史原型说明另见
[降噪执行后端部署说明](denoise-nafnet-deployment.md)。

---

## 智能标签模型部署（可选）

智能标签（CLIP 场景分类 / YOLO 人数检测 / InsightFace 人脸聚类）完全
在本机推理，但模型文件**不随 git 分发**，需要单独部署。不部署也不
影响相册的其他功能：服务照常启动，后台扫描自动跳过打标并打印一条
`tagging models not available` 日志。功能与 CLI 的完整说明见
[README.zh-CN.md 的「智能标签」章节](../README.zh-CN.md#智能标签可选)。

### 1. Python 依赖

打标依赖已写入 `pyproject.toml`，随 `pip install -e ".[dev]"` 一并
安装（openvino、onnxruntime、insightface、opencv-python、
transformers、numpy）。注意点：

- **openvino 锁定 2024.6.0**：2026.x 版本 API 不兼容，不要手动升级。
- **不要安装 optimum**：它会连带升级 openvino，破坏运行环境。
- **不需要、也不要安装 PyTorch**：推理全部走 OpenVINO / onnxruntime，
  transformers 只用于 `CLIPProcessor` 的 PIL/numpy 预处理，运行时不
  加载任何 HF 模型类。无 torch 环境下 transformers 会打印
  `PyTorch was not found. Models won't be available ...` 的 advisory
  警告——这只是提示而非报错，打标照常工作，tagger 已通过官方环境变量
  `TRANSFORMERS_NO_ADVISORY_WARNINGS` 自动抑制它；为消除警告而安装
  torch（CUDA 版 wheel 数 GB）没有必要。
- 国内网络拉取大 wheel 超时时，改用阿里镜像：

  ```bash
  pip install -e ".[dev]" -i https://mirrors.aliyun.com/pypi/simple/
  ```

### 2. CUDA 加速（NVIDIA 显卡，可选）

默认安装的 onnxruntime 只含 CPU provider，即使在 NVIDIA 主机上打标也
全部跑 CPU。需要 CUDA 加速时按下述步骤切换：

- **互斥安装 GPU 版 ORT**（`onnxruntime` 与 `onnxruntime-gpu` 两个包
  不能共存，顺序不能反）：

  ```bash
  pip uninstall onnxruntime
  pip install onnxruntime-gpu
  ```

- **系统前置**：NVIDIA 驱动与 CUDA 运行库（cudart、cuBLAS），版本由
  onnxruntime-gpu wheel 决定——看它搜索的 DLL 名后缀即可判断：
  `cudart64_12.dll` = CUDA 12 构建，`cudart64_13.dll` = CUDA 13 构建
  （ORT 1.31 的 GPU wheel 已是 CUDA 13 目标，配 CUDA Toolkit 13.x）。
  两种安装方式任选：

  1. **系统级 Toolkit（Windows 常见）**：官网装 CUDA Toolkit，安装程序
     会把其 `bin` 目录加入 PATH（路径含 "Program Files" 等空格没有问题）。
     注意 CUDA 13 的 Windows 安装把运行库放在 `bin/x64` 子目录，程序
     对 PATH 目录及其 `x64` 子目录都会查找；检测到 cudart 后跳过 ORT
     自带预加载，直接走标准 DLL 搜索。
  2. **纯 pip 环境（无系统 Toolkit）**：按需安装
     `nvidia-cuda-runtime-cu12`、`nvidia-cublas-cu12`、
     `nvidia-cudnn-cu12`（CUDA 13 环境把包名后缀换成 `-cu13`）；打标器
     创建 CUDA 会话前调用 ORT 的 `preload_dlls()` 自动从
     `site-packages/nvidia/*/bin` 加载（显式指定 providers 时 ORT 不会
     自己预加载，所以这一步由程序完成）。

  cuDNN 与 Toolkit 是两个独立下载项（**Toolkit 不含 cuDNN**），同样
  可二选一：pip 装 `nvidia-cudnn-cu12`（或 `-cu13`），或官网装系统级
  cuDNN 9（DLL 名 `cudnn64_9.dll`）并把 `bin` 加入 PATH。
- **常见报错与日志排查**：

  - `LoadLibrary failed for cudnn64_9.dll with error 2`：找不到 cuDNN 9
    （error 2 = 文件不存在），按上面任一方式安装即可。
  - `Failed to load cublas64_13.dll / cudart64_13.dll ... Please follow
    https://onnxruntime.ai/...`：这是 `preload_dlls()` 在 pip 包目录里
    没找到库时的提示。两种情形：
    1. 你用的是系统级 Toolkit（PATH 上本来就有 cudart），该提示纯属
       噪音——会话随后经标准 DLL 搜索正常加载全局库，CUDA 照常工作。
       程序会遍历 PATH 目录（含 CUDA 13 Windows 的 `bin/x64` 子目录）
       直接查找 cudart 文件：命中则跳过预加载，不打印这组提示。注意
       不能用 `shutil.which` 做这个判断——Python 3.12 的 which 只匹配
       PATHEXT 可执行扩展名，对 `.dll` 恒返回 None。
    2. 两种安装方式都没做时，这是真实缺库信号，按上面的步骤安装。
    区分二者不要只看这组提示，用下面的"确认 GPU 真的在工作"探针。
  - `4 Memcpy nodes are added to the graph ... for
    CUDAExecutionProvider` 与 `No registered plugin EP device found ...
    device_id=0`：均为 ORT 的一次性提示（拷贝节点 / 插件式 EP 注册
    日志），batch=1 打标场景可忽略，不影响正确性。
  - 确认 GPU 真的在工作（最直接，无需跑全量）：

    ```powershell
    .venv\Scripts\python -c "import onnxruntime as ort; s=ort.InferenceSession(r'backend\models\yolo11n.onnx', providers=['CUDAExecutionProvider','CPUExecutionProvider']); print(s.get_providers())"
    ```

    输出含 `CUDAExecutionProvider` 即 GPU 会话可用；只剩
    `CPUExecutionProvider` 说明运行库仍未就位（静默回退 CPU，结果正确
    但慢）。也可翻打标启动日志里的 `... ORT providers=...` 行，或用
    bench 脚本对比同机 `TAGGER_DEVICE=cpu` 与默认（cuda/auto）的耗时。
- **启用配置**：`config.toml` 的 `[tagging]` 段设 `device = "cuda"`；
  保持默认 `auto` 时，探测到 `CUDAExecutionProvider` 也会自动启用。
- **额外模型文件**：cuda 计划需要 `backend/models/clip-onnx/visual.onnx`
  （约 350MB，不进 git）。在任一装了 CPU 版 torch 的机器上执行
  `python scripts/export_clip_onnx.py --models-dir backend/models` 导出，
  再随其他模型一起拷贝到 NVIDIA 主机；OpenVINO 主机不需要该文件。
- cuda 计划下四个模型全部走 ORT GPU；CLIP text 塔始终留在 OpenVINO
  CPU——它只在启动时预计算一次提示词向量，不影响单张打标耗时。
- **验证**：`myphoto tag status` 应打印
  `inference backend: cuda (ONNX Runtime GPU)`，且打标加载日志列出各
  会话的实际 providers。
- **显式 `device = "cuda"` 但环境不具备时**：web 服务照常启动、打标
  禁用并写 warning 日志；CLI `tag run` / `tag relabel` 直接报错，消息
  含 onnxruntime-gpu 安装提示。
- 想退回 CPU：`pip uninstall onnxruntime-gpu && pip install onnxruntime`，
  或把配置改为 `device = "cpu"`（无需卸载 GPU 包，强制所有 ORT 会话走
  CPU provider）。

### 3. 模型文件目录布局

模型总计约 **900 MB**（cuda 计划另需约 350MB 的 visual.onnx），放到
`config.toml` 中 `[tagging].models_dir`
指向的目录（默认 `backend/models/`，相对路径相对配置文件所在目录
解析）。目录结构必须与下方一致——程序启用打标前会逐个检查文件是否
就位：

```text
backend/models/
├── clip-ov/
│   ├── visual.xml + visual.bin     # CLIP 视觉塔 OpenVINO IR（约 168 MB；openvino 计划需要）
│   └── text.xml + text.bin         # CLIP 文本塔 OpenVINO IR（约 121 MB；两个计划都需要）
├── clip-onnx/
│   └── visual.onnx                 # CLIP 视觉塔 ONNX（约 350 MB；仅 cuda 计划需要，导出脚本生成）
├── clip-vit-base-patch32/          # HF tokenizer/processor 配置 + pytorch_model.bin（约 580 MB）
├── yolo11n.onnx                    # YOLO11n（COCO person 类）ONNX（约 10 MB）
└── insightface/
    ├── det_500m.onnx               # SCRFD 500m 人脸检测（约 2.5 MB）
    └── w600k_mbf.onnx              # ArcFace w600k 人脸识别（约 13 MB）
```

文件来源：`yolo11n.onnx` 由 Ultralytics YOLO11n 导出 ONNX；
`clip-ov/` 由 HuggingFace `openai/clip-vit-base-patch32` 转换为
OpenVINO IR（visual / text 两个塔），`clip-vit-base-patch32/` 保留
HF tokenizer / processor 配置与原始 PyTorch 权重；两个 InsightFace
文件来自 InsightFace 官方模型库（与 buffalo 系列模型包同源）。仓库
不提供下载脚本，也不托管模型文件，请自行获取 / 转换后按上述结构
拷贝。

> **许可证提示**：模型权重的许可证独立于本项目的 MIT 许可证——
> YOLO11n 为 AGPL-3.0，InsightFace 预训练模型仅限非商业研究用途，
> CLIP 为 MIT。完整条款与商用授权方式见
> [THIRD_PARTY_NOTICES.md](../THIRD_PARTY_NOTICES.md)。

### 4. 验证与开关

模型放好后，用 CLI 验证（只检查文件，不加载模型）：

```bash
myphoto tag status
# 首行输出 "models ready: yes" 即全部就位；NO 时按提示检查目录路径
```

`config.toml` 的 `[tagging]` 段在首次生成的模板里是注释状态，默认值
即如下，通常无需修改：

```toml
[tagging]
enabled = true            # 总开关；false 时扫描器与 CLI 都不打标
scan_on_import = true     # 后台扫描时对新增/变化图片同步打标
cluster_on_import = true  # 扫描收尾自动增量聚类人脸（与 tag cluster 同一函数）
models_dir = "backend/models"
# device = "auto"         # auto | cpu | cuda；cuda 需 onnxruntime-gpu，见第 2 节
```

低性能主机想彻底关闭该功能，设 `enabled = false` 即可，其余服务
不受影响。

### 5. 硬件与性能

- 两套加载计划按 `[tagging].device` 切换（默认 auto 自动探测）：
  - **openvino 计划**（无 CUDA 时的默认）：CLIP / YOLO 走 OpenVINO，
    探测到 Intel GPU 就用 GPU（已在 i5-11320H + Iris Xe 核显上验证），
    否则回退 CPU；人脸两个模型走 onnxruntime CPU provider。
  - **cuda 计划**（安装 onnxruntime-gpu 且探测到 CUDA EP）：四个模型
    全部走 onnxruntime 的 CUDAExecutionProvider（带 CPU 回退），适配
    RTX 3060 等 NVIDIA 主机，配置方法见第 2 节。
- 参考性能（上述 i5 + 核显，openvino 计划）：含解码与磁盘 IO 稳态约
  350ms / 张，2923 张全量 17 分钟、0 失败（576 张脸聚成 269 簇），
  折合万张约 1 小时。其中人脸段（512px 样本、暖缓存）SCRFD 检测
  约 15ms、每张脸 ArcFace 约 8ms。cuda 计划的加速比依显卡而异，请在
  目标主机实测。
- 模型在首次打标时懒加载并常驻内存，web 服务启动阶段不加载模型，
  因此缺模型不会拖慢启动。

### 6. 存量图库打标

新图入库时由 `myphoto serve` 的后台扫描器自动打标；存量图片用 CLI
批量补打，支持断点续跑（已打标、未变化的自动跳过，历史失败默认
跳过，可用 `--retry-failed` 只重试失败项、或 `--force` 全量重打）：

```bash
myphoto tag run --gallery "我的照片"            # 打完自动增量聚类
myphoto tag run --gallery G --folder "旅行/成都"  # 只打某个子文件夹
myphoto tag run --gallery G --retry-failed       # 只重试历史失败项（如修复解码器后的 RAW）
myphoto tag run --gallery G --force              # 模型升级后强制重打（含成功项）
myphoto tag cluster                              # 手动补跑增量聚类（扫描已自动聚类，此命令用于旧库/关闭自动聚类时）
myphoto tag relabel                              # 用已存向量秒级重算场景标签
myphoto tag gc                                   # 清理 --force 重打后的孤儿人物簇
```

普通 run 没有可处理图片（scanned=0）而范围内存在失败项时，命令会
直接打印 `--retry-failed` 提示，避免误判为命令失效。

Web 后台扫描（`myphoto serve`）在每轮根目录扫描收尾自动跑一次与
`tag cluster` 相同的增量人脸聚类（`[tagging].cluster_on_import = true`，
默认开启；关闭后需手动执行 `myphoto tag cluster`）。首次启用时若库内
存在历史遗留的未聚人脸，会在下一次扫描的收尾阶段一次性补齐，
扫描状态会短暂显示"人脸聚类中"。

注意：命令行 `myphoto rescan` 不挂载打标器，不会触发模型；命令行
场景的打标统一走 `myphoto tag run`。

### 7. 隐私

`app.db` 中的 `face_embeddings` 表保存人脸生物特征向量，不要把数据
库上传到任何公开位置，做异地备份时同样注意保密。全部推理离线完成，
程序不会向任何 AI 云服务发起请求。

---

## 备份与升级

- 备份（`<data_dir>/app.db`，默认为项目根目录下的 `app.db`，加上
  `config.toml`）与升级步骤
  （`git pull` → `pip install -e ".[dev]"` → `pnpm --dir frontend build`
  → 重启，启动时自动建表补列）见 README 的
  [Data & backups](../README.md#data--backups) 与
  [Upgrading](../README.md#upgrading) 章节。
- 中文说明见 [README.zh-CN.md](../README.zh-CN.md) 的「数据与备份」与
  「升级」章节。
