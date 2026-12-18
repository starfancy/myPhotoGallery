# myPhotoGallery

[English](README.md) · [简体中文](README.zh-CN.md)

面向家庭网络的自托管照片库 Web 查看器。把磁盘上存放照片的目录登记进来，
即可在流畅的网页界面中浏览；原始照片始终保留在原位。

## 功能特性

- 支持多个图库（gallery），每个图库可挂载任意数量的文件系统根目录
  （root）。扫描以只读方式进行——程序仅有的文件移动操作是：你在界面中
  删除照片时把文件移入该 root 自己的 `.trash/` 目录，以及把它从回收站
  还原。
- 两种角色（admin / viewer）：viewer 按图库授权访问；每个账号还可设置
  局域网 / 远程访问范围（access scope）。
- 回收站保留期可配置：到期前可还原，到期后由每日定时任务自动清理。
- 网格浏览（等高流水 / 瀑布流布局），灯箱内置 EXIF 侧边面板与 RGB
  直方图面板。
- 单图调色：灯箱顶栏按钮打开独立调色页，纯前端 WebGL 2 实时渲染，调整只保存在
  浏览器内存、不写回原始照片，也不引入新的运行时依赖。能力分三块——① 基础调整：
  曝光、对比度、高光 / 阴影、白场 / 黑场、色温 / 色调、自然饱和度 / 饱和度、去雾、
  晕影数量 / 中点、颗粒、清晰度共 15 个滑块，配合主 / R / G / B 四通道色调曲线（控制点
  拖拽编辑，松手才烘焙为 1D LUT）与实时 RGB 直方图；② 胶片滤镜：3D-LUT 胶片
  模拟与上述调整在同一 shader 管线内叠加，保留强度滑块、按住对比原图与按滤镜族
  分组的缩略条；③ 裁剪与旋转：90° 步进旋转加归一化裁剪框（九宫格、八个手柄、
  框外暗化），编辑时在完整画面上框选，点“完成”后预览即应用裁剪，导出按裁剪后
  像素输出。另提供适屏 / 100% 两档预览与指针平移、按住看原图绕过全部调整；
  RAW 的 100% 档与原尺寸导出由后端 `/api/image/{id}/render` 全尺寸渲染端点
  支撑（内嵌 JPEG 直通优先、rawpy demosaic 兜底）。可一键导出 1600px 预览图
  或原分辨率 JPEG 并自动回注 EXIF；本地图片（`local=1`）无需上传即可在浏览器
  内完成整套处理。LUT 文件放在 `<data_dir>/luts/<分组>/` 下；admin 在
  `/admin/luts` 页面按分组勾选启用、改名、排序，支持整组全选。
- 编辑器内置服务端图像降噪：默认的 `chroma` 色度分离无需模型，OpenCL
  加速失败时自动回退 CPU；部署可选 NAFNet 后可切换“深度平滑”。提供五档
  强度、1600px 适屏与原尺寸输出，结果按参数永久缓存，且不修改原照片。
  本地图片模式（`local=1`）不上传图片，因此不提供该服务端降噪。
- 文件名 / 文件夹名搜索，范围限定在单个图库 root 内（可锚定某个子目录
  子树）。
- 多图批量打包 ZIP 下载：流式输出、支持 zip64 大文件，服务端限制单次
  打包数量。
- 管理与安全事件审计日志：保留期可配置，可在管理后台审计页导出 CSV。
- 智能标签：完全使用本机模型推理，不访问任何外部服务。CLIP 零样本
  场景分类采用内置两级提示词体系（9 个一级大类、43 个二级细类，带
  置信度），YOLO11n 检测照片人数，InsightFace（SCRFD + ArcFace）
  检测人脸、提取向量并按余弦相似度自动聚类。配套"人物"页
  （`/people`，人物簇可重命名）、浏览页场景分面筛选（状态写入 URL，
  同时过滤图片与子文件夹）、搜索的场景 / 日期筛选，以及管理后台的
  标签分布统计。该功能可选：缺少模型文件时服务照常运行，行为与未
  启用时完全一致。
- 时间线（`/timeline`）：跨所有已授权图库、按拍摄日期浏览。顶部为可横向
  滚动的年份条（两侧边缘箭头按钮，也支持触屏滑动），下方是 12 个月块与
  紧凑日块——日块默认只显示一周，点击展开按钮弹出整月浮层。每个年 / 月 /
  日单元都标注照片数量，无照片的日期禁用，邻月填充日暗色弱化。四种可分享
  的 URL 上下文（`?year=`、`?month=`、`?date=`、`?unknown=1`）让任意视图
  都能生成链接，其中"未知日期"桶收纳没有 EXIF 时间戳的照片。时间线网格
  完整复用常规浏览页的灯箱、多选与批量下载能力。
- 浅色 / 深色主题跟随系统设置；手机端 44px 触控目标，支持键盘与屏幕
  阅读器等无障碍访问。

## 架构

前端是 Vue 3 + Pinia + vue-router 单页应用，由 Vite 构建到
`frontend/dist/`。托管方式二选一：直接由 FastAPI 托管（内置
`StaticFiles` 挂载与 SPA 回退），或使用随仓库提供的 `Caddyfile`，由
Caddy 托管静态资源并把 `/api/*` 反向代理到后端。

后端为 FastAPI + SQLAlchemy（异步），使用单个 SQLite 数据库
（`<data_dir>/app.db`，默认即项目根目录下的 `app.db`，详见
[数据与备份](#数据与备份)）。缩略图尺寸固定
为 200 / 400 / 1600 px，按需生成并缓存于磁盘
`<data_dir>/.cache/thumbnails/`，缓存可随时重建。后台扫描器遍历各 root，
计算文件哈希、读取 EXIF，不改动原始文件。

## 快速开始

需要 Python 3.11+ 与 [pnpm](https://pnpm.io/)。运行期 SQLite 需 ≥ 3.38.0
（时间线功能依赖 `strftime` 的 `unixepoch` 修饰符，版本过低时服务会在启动时
直接报错中止；Windows/macOS 官方 Python 自带兼容 DLL，Linux 用户请使用内置
新版 SQLite 的 Python 环境）。

```bash
python -m venv .venv
source .venv/Scripts/activate        # Windows Git Bash；PowerShell 用 .venv\Scripts\Activate.ps1
pip install -e ".[dev]"

cd frontend
pnpm install
pnpm build                           # vue-tsc --noEmit && vite build，产物在 frontend/dist/
cd ..

myphoto add-gallery Home
myphoto add-root Home Main /path/to/photos
myphoto rescan Home
myphoto serve                        # host/port 取自 config.toml（默认 0.0.0.0:8080）
```

打开 <http://localhost:8080>。首次启动会随机生成 admin 密码并只在标准
输出打印一次——请记下它，登录后在界面中修改。

其他 CLI 命令：

```bash
myphoto list                                      # 查看图库、root 与图片数量
myphoto rescan-exif [GALLERY] [ROOT_LABEL] [--force]   # 回填 EXIF / 宽高
myphoto reset-password [--username admin] [--password NEW]
```

覆盖配置示例：

```bash
myphoto serve --host 127.0.0.1 --port 9000
myphoto serve --reload                            # 开发模式自动重启（只监视 backend/）
MYPHOTO_CONFIG=/path/to/config.toml myphoto serve
myphoto --config /path/to/config.toml list
```

## 配置

标准配置文件是项目根目录的 `config.toml`。首次运行时自动生成（含随机
`jwt_secret`）；除非通过 `--config` / `MYPHOTO_CONFIG` 另行指定，CLI
与服务端无论在哪个工作目录下启动，都使用该文件。部分运行期取值也可以
在管理后台的设置页修改。

### 配置项参考

| 配置段 · 键 | 默认值 | 合法值 | 说明 |
| --- | --- | --- | --- |
| `[app] listen_host` | `"0.0.0.0"` | IP 地址 | 监听地址。与反向代理同机部署时建议设为 `127.0.0.1`。 |
| `[app] listen_port` | `8080` | 整数（合法 TCP 端口） | 监听端口。 |
| `[app] jwt_secret` | 首次运行随机生成 | 字符串 | 会话 JWT 的 HMAC 密钥，必填；更换后所有现有会话失效。 |
| `[app] session_hours` | `8` | 整数小时（设置页限制 1–720） | 会话有效时长，对新登录生效。 |
| `[app] data_dir` | 配置文件所在目录（自动生成的模板不含此键；可自行设置 `data_dir = "db"`，把 `app.db`/`.cache/` 收进 `db/` 目录） | 目录路径 | 存放 `app.db` 与 `.cache/`；相对路径相对于 `config.toml` 所在目录解析。 |
| `[trash] retention_days` | `30` | 整数天数；`0` = 永不自动清理（设置页提供 7 / 30 / 90 / 0） | 已删除图片可还原的保留天数。 |
| `[trash] purge_hour` | `3` | `0`–`23` | 每日定时清理的本地时间小时。 |
| `[trash] purge_minute` | `30` | `0`–`59` | 每日定时清理的本地时间分钟。 |
| `[security] trusted_proxies` | `[]` | IP / CIDR 字符串数组 | 仅信任来自这些来源的 `X-Forwarded-For`；留空表示忽略该请求头（防止伪造）。 |
| `[security] login_lockout_threshold` | `5` | 整数（设置页限制 1–100） | 连续登录失败达到该次数后临时锁定。 |
| `[security] login_lockout_minutes` | `15` | 整数（分钟） | 锁定时长；仅可在配置文件中修改（设置页未提供）。 |
| `[scanner] hash_workers` | 注释状态——源码默认 `min(8, CPU 核数)` | 正整数 | 扫描时计算哈希、读取 EXIF 的工作线程数；机械硬盘或 SMB/NFS 网络盘可调小（如 `2`）。 |
| `[download] batch_limit` | `100` | `10`–`200`（越界自动钳制） | 单次批量 ZIP 下载的图片数上限，对所有用户生效。 |
| `[audit] retention_days` | `180` | `0`、`30`、`90`、`180`、`365`（`0` = 永不清理；其他整数钳制到最近的合法值） | 审计日志保留天数；启动时与每日定时任务都会清理过期记录。 |
| `[tagging] enabled` | `true` | 布尔值 | 智能标签总开关；为 false 时后台扫描器与 `myphoto tag` CLI 都不加载任何模型。 |
| `[tagging] scan_on_import` | `true` | 布尔值 | 服务端后台扫描器对新增 / 变化图片同步打标；未变化文件不会进入模型。`enabled = false` 或模型缺失时无效。 |
| `[tagging] cluster_on_import` | `true` | 布尔值 | 每轮根目录扫描成功后自动跑一次增量人脸聚类（与 `myphoto tag cluster` 同一函数，只处理未分配人脸）。设为 `false` 可改回手动聚类。 |
| `[tagging] models_dir` | `"backend/models"` | 目录路径 | 打标模型所在目录；相对路径相对于 `config.toml` 所在目录解析。见[智能标签（可选）](#智能标签可选)。 |
| `[tagging] device` | `"auto"` | `auto` / `cpu` / `cuda` | 推理后端选择。`auto` 在安装了 onnxruntime-gpu 时走 ORT CUDA，否则走 OpenVINO 计划；显式写 `cuda` 但环境不具备时打标禁用并明确报错，不静默回退。 |
| `[denoise] enabled` | `true` | 布尔值 | 编辑器降噪总开关。`false` 时隐藏入口，直接请求降噪端点返回 409；不影响其他编辑功能。 |
| `[denoise] relnoise_hint_threshold` | `0.01` | 数值 | 低噪声提示阈值；非法类型回退 `0.01`。当前前端固定使用默认值 `0.01`，修改此配置不会改变页面提示。 |
| `[denoise] nafnet_device` | `"auto"` | `auto` / `cpu` / `cuda` | NAFNet 执行计划：`auto` 依次探测 ORT-CUDA、OpenVINO GPU、OpenVINO CPU；`cpu` 固定 OpenVINO CPU；`cuda` 强制 ORT-CUDA，不可用时请求返回 409。非法值回退 `auto`。 |
| `[denoise] chroma_device` | `"auto"` | `auto` / `opencl` / `cpu` | chroma 执行计划。`opencl` 不可用或执行失败时回退 CPU，不影响出图；非法值回退 `auto`。 |

补充说明：

- 缩略图尺寸（200 / 400 / 1600 px）由源码固定，不存在 `[thumbnails]`
  配置段。
- 手改配置导致的非法值不会阻止启动：`[download] batch_limit` 与
  `[audit] retention_days` 非法时回退默认或钳制到合法值并打印警告；
  `[scanner] hash_workers` 非法或非正数时回退到源码默认值。
- 自动生成的配置模板中整个 `[tagging]` 段都是注释状态；`[denoise]`
  段头会生成，但具体键为注释状态。在你显式覆盖之前，上表默认值直接生效。
- NAFNet 与智能标签共用 `[tagging] models_dir`（默认 `backend/models/`），
  但两者的开关互相独立：关闭 `[tagging] enabled` 不会禁用 NAFNet。

## 图像降噪

在图库图片的编辑器中打开“调整”页，即可看到“AI 降噪”区块。降噪是后端
生成的预处理图源，位于曝光、曲线、清晰度等 WebGL 调整之前；开关、方式
和强度只影响本次编辑与导出，不回写原图，也不加入调色参数预设。

| 方式 | 模型与适用场景 |
| --- | --- |
| **色度分离 `chroma`（推荐，默认）** | 无需模型。亮度通道轻度 NL-means、色度通道强力降噪，更适合高 ISO 夜景与彩色噪点；有可用 OpenCL 设备时加速，否则使用 CPU。 |
| **深度平滑 `nafnet`（可选）** | 使用 NAFNet-width32 SIDD 权重，偏向整体深度平滑，可能抹掉细纹理；首次使用需要加载模型并编译推理形状，速度明显慢于 chroma。 |

使用要点：

- 强度为 **0 / 25 / 50 / 75 / 100** 五档，默认关闭、开启后默认 50%。
  拖动时只更新数值，松手后才请求新的降噪图；切换方式或重新开启会立即
  换源。按住“看原图”可临时对比未降噪图源。
- 适屏预览的长边上限为 1600px；放大到 100% 或导出时按需生成 / 读取
  `full` 原尺寸版本。RAW 在解码后的 RGB 图上处理（优先内嵌 JPEG 预览），
  不是 RAW Bayer 域降噪。降噪缓存 JPEG 不携带 EXIF，导出时会从原图重新
  注入。
- 首次生成会等待推理，页面显示已用时间；结果以 JPEG 永久缓存，相同
  图片、策略、实际后端、尺寸和强度再次请求时直接命中。1600 档编码质量
  为 85，full 档为 92。
- 首次渲染响应的 `X-Rel-Noise` 很低时，面板提示“该图噪声很低，通常
  无需降噪”；提示不会阻止手动开启。
- NAFNet 不可用时，前端会提示并自动切回 `chroma`、保持降噪开启。
  本地图片模式不经过服务器，因此没有该区块。

### 部署 NAFNet（可选）

`chroma` 随常规依赖直接可用，无需下载模型。NAFNet 的 ONNX 与 OpenVINO /
ONNX Runtime 运行时也不需要 PyTorch；只有**导出模型的准备机**需要一次性
安装 torch。

1. 从 [NAFNet 官方仓库](https://github.com/megvii-research/NAFNet) 的
   Pre-trained Models 表下载 **Denoising / SIDD / NAFNet-width32** 权重，
   保存为 `backend/models/denoise/NAFNet-SIDD-width32.pth`。注意不要下成
   GoPro 去模糊权重。
2. 在准备机的仓库根目录执行：

   ```bash
   pip install torch onnx onnxruntime
   python scripts/export_denoise_onnx.py
   ```

   脚本会从 checkpoint 核对网络结构并生成
   `backend/models/denoise/nafnet-sidd-w32.onnx`（约 117 MB），同时比较
   PyTorch 与 ONNX Runtime 的输出。
3. 部署时只需把生成的 ONNX 拷到服务器的同一相对路径。若修改过
   `[tagging] models_dir`，则实际路径是
   `<models_dir>/denoise/nafnet-sidd-w32.onnx`。无需拷贝 `.pth`，服务器
   也无需安装 torch。
4. 重启服务并重新打开编辑器；方式下拉出现“深度平滑”即表示模型文件已
   识别。也可通过登录后访问 `GET /api/denoise/capabilities` 查看计划，
   实际出图响应的 `X-Denoise-Backend` 会显示 `openvino` 或 `ort-cuda`。

```toml
[denoise]
enabled = true
chroma_device = "auto"   # auto | opencl | cpu
nafnet_device = "auto"   # auto | cpu | cuda
```

无 NVIDIA GPU 时，NAFNet 默认使用 OpenVINO：探测到 Intel GPU 则以 FP16
运行，否则使用 CPU。NVIDIA 加速需另行把 `onnxruntime` 换成
`onnxruntime-gpu` 并准备与 wheel 匹配的 CUDA / cuDNN 运行库；步骤与智能
标签的 CUDA 部署相同，见 [部署指南](docs/deployment.md#2-cuda-加速nvidia-显卡可选)。
显式选择 `cuda` 但会话未真正启用 CUDA 时会返回 409，不会静默标记为
CUDA 结果。

OpenCL 大图会按设备的单 buffer 上限自动竖条分块并融合；NAFNet 则使用
512×512 tile、64px overlap 与二维 Hann 窗融合。OpenVINO 编译缓存位于系统
临时目录的 `myphoto-ov-cache/`，删除后只会在下次请求时重新编译。

缓存位于
`<data_dir>/.cache/thumbnails/<sha1前2位>/<sha1>/denoise/`，文件名形如
`nafnet-openvino-1600-s050.jpg`。升级模型或修改算法后，相同键的旧 JPEG
不会自动失效，需要通过管理后台清理缩略图缓存（或删除对应 `denoise/`
缓存）后重新生成。完整后端选择、性能参考、权限与故障排查见
[部署指南](docs/deployment.md#图像降噪后端与-nafnet-模型可选) 和
[降噪执行后端部署说明](docs/denoise-nafnet-deployment.md)。

## 智能标签（可选）

智能标签完全在本机用三个本地模型分析照片，数据不出本机：

- **场景标签**——CLIP ViT-B/32 零样本分类，对照内置两级提示词体系：
  9 个一级大类（自然风光、植物花卉、城市建筑、人物、室内家居、食物、
  宠物动物、交通工具、文档截图）与 43 个二级细类，结果带置信度。
- **人数检测**——YOLO11n 检测每张照片中的人物数量。
- **人脸聚类**——SCRFD 检测人脸，ArcFace（`w600k_mbf`）生成 512 维
  向量，再以贪心余弦相似度把同一个人跨照片聚成簇。簇 ID 稳定
  （`P001`、……），可在人物页重命名，系统不会自动合并簇。
- **人脸质量门**——三道门控剔除无法可靠识别的检测：关键点几何门剔除
  大侧脸 / 背面 / 关键点坍缩（按 yaw 与垂直结构判定），超小弱检测门剔除
  灯笼、杂物等极小物体误检（面积与置信度双条件，保留高置信小脸），
  CLIP 语义门剔除雕像、壁画、玩偶、面具等非真人脸。被剔检测仍留库但不
  参与聚类，人物页不会出现；阈值经全库探针与肉眼复核标定（详见设计文档 §10）。

结果在界面中的入口：

- **人物页**（顶栏"人物"，`/people`）：左侧人物簇列表带人脸缩略图，
  右侧选中簇的照片按年 / 月分组，并标注所在图库与文件夹。
- **场景筛选**：浏览工具栏的一级 / 二级下拉，选项按当前文件夹范围的
  统计生成；筛选状态写入 URL query（`?scene_major=…&scene_minor=…`），
  同时过滤图片与子文件夹（文件夹卡片显示匹配图片数）。
- **搜索**支持同一套场景筛选并新增日期区间；关键词变为可选，因此
  可以只按场景 / 日期做纯筛选。
- **管理后台概览页**提供标签分布统计面板，按分类展示照片数量。

### 打标时机

打标与缩略图生成共用同一套图像解码入口：普通图（JPEG/PNG/HEIC 等）
经 Pillow 解码并按 EXIF Orientation 自动转正；RAW（.orf/.cr2/.nef/.arw
等）经 rawpy 解码，优先用相机内嵌 JPEG 预览、缺失时全量 demosaic。
模型始终吃转正后的全分辨率 RGB 图，各自内部再降采样。

- **入库时**——当 `enabled`、`scan_on_import` 均开启且模型就位时，
  服务端后台扫描器在同一轮扫描中对每张新增 / 变化图片同步打标
  （未变化文件不会进入模型）。单张失败只记录 `tag_error`，不会中断
  扫描。`cluster_on_import`（默认开启）开启时，扫描收尾会再跑一次增量
  人脸聚类，新人物无需命令行即可出现在人物页。注意命令行的
  `myphoto rescan` 不挂载打标器、不会跑模型；命令行打标请用
  `myphoto tag run`。
- **存量补打**——用下方 CLI 给已有图库批量打标（也用于失败重试）。
  支持断点续跑：已打标、未变化的图片自动跳过；`--force` 会对选定
  范围内的图片全部重打。

```bash
myphoto tag status                                              # 各图库 tagged/pending/failed 与 "models ready"
myphoto tag run [--gallery G] [--folder 子路径] [--force] [--retry-failed]  # 给待打标图片打标，结束后自动增量聚类
#   --retry-failed 只重试历史失败项（tag_error 非空），与 --force 互斥；普通 run 默认跳过失败项
myphoto tag cluster                                             # 手动补跑增量聚类（扫描已自动聚类，旧库或关闭开关时用）
myphoto tag relabel                                             # 基于已存向量重算场景标签（不跑视觉模型）
myphoto tag gc [--include-named]                                # 清理孤儿人物簇
myphoto tag face-refresh                                        # 质量门存量清洗：dry-run 查看逐状态统计（不写库）
myphoto tag face-refresh --apply --recluster                    # 写库替换人脸行，备份后全量重建人物簇
myphoto tag face-refresh --reapply-gates                        # 新门控规则免模型重判存量行（dry-run）
myphoto tag face-refresh --reapply-gates --apply --recluster    # 写库重判并重建簇（先自动备份）
myphoto tag merge-candidates                                    # 列出疑似同一人却被拆开的簇对（只读）
myphoto tag merge 源簇 目标簇 [--apply]                          # 人工确认后合并两个簇（先自动备份）
myphoto tag audit-clusters                                      # 列出链式聚合形成的低内聚垃圾簇（只读）
myphoto tag dissolve 簇ID [--apply]                             # 人工确认后解散垃圾簇（先自动备份）
```

### 模型部署要求

智能打标的推理后端由 `[tagging] device` 选择，配置值有三档：
`auto`（默认，自动探测）、`cpu`、`cuda`，底层对应两套加载计划，
适用场景如下：

- **openvino 计划——无 NVIDIA 显卡时的默认选择。** `auto` 探测不到
  CUDA、或显式设为 `cpu` 时走这套：CLIP 视觉塔与 YOLO 经 OpenVINO
  推理，内部再探测 Intel 核显——有核显用 GPU、否则回退 CPU（已在
  i5-11320H + Iris Xe 上验证）；两个人脸模型走 onnxruntime CPU。
  纯 CPU 也能跑，只是更慢。参考性能（上述 i5 + 核显，含解码与磁盘
  IO 的稳态值）：约 350ms / 张——2923 张图库全量 17 分钟、0 失败
  （576 张脸聚成 269 簇），折合万张约 1 小时。
- **cuda 计划——有 NVIDIA 显卡时的加速选择。** 安装 onnxruntime-gpu
  且 CUDA 环境就位后，`auto` 探测到 `CUDAExecutionProvider` 会自动
  选用，也可显式设 `device = "cuda"`：CLIP 视觉塔、YOLO、两个人脸
  模型共四个热路径模型全部经 `CUDAExecutionProvider` 推理（带 CPU
  回退）。CLIP 文本塔则**刻意保留在 OpenVINO CPU 上**：场景匹配所用
  的 85 条提示词是一份固定清单，文本塔只在模型加载时批量推理一次，
  把提示词向量缓存成矩阵；此后每张照片的场景判定只是视觉塔向量与该
  矩阵的一次矩阵乘法，不再调用文本塔。既然每个进程只跑一次，把它搬
  上 CUDA 对单张吞吐毫无收益，反而要多建一个 CUDA session、多维护
  一份 ONNX 模型。显式 `cuda` 但环境不可用时，
  启动日志会给出安装提示、打标禁用而服务照常启动。ORT 包互斥安装、
  CUDA / cuDNN 前置与验证步骤见 [docs/deployment.md](docs/deployment.md)。

各计划的模型配置要求如下。模型权重本身**不进 git**，放到
`[tagging] models_dir` 指向的位置
（默认 `backend/models/`，相对 `config.toml` 所在目录解析）。打标器
启用前会逐个检查本计划所需的路径，缺任意一个都会在日志中列明：

- **两套计划共用（约 730 MB）**：
  - `clip-ov/text.xml` + `text.bin`——CLIP 文本塔 OpenVINO IR，约 121 MB
  - `clip-vit-base-patch32/`——HF tokenizer/processor 配置（含随快照
    一起的 `pytorch_model.bin`，运行时不加载），约 580 MB
  - `yolo11n.onnx`——YOLO11n（COCO person 类），约 10 MB
  - `insightface/det_500m.onnx`——SCRFD 500m 人脸检测，约 2.5 MB
  - `insightface/w600k_mbf.onnx`——ArcFace 人脸识别，约 13 MB
- **openvino 计划额外需要**：`clip-ov/visual.xml` + `visual.bin`
  （CLIP 视觉塔 OpenVINO IR，约 168 MB），全套合计约 **900 MB**。
- **cuda 计划额外需要**：`clip-onnx/visual.onnx`（CLIP 视觉塔 ONNX，
  约 350 MB，由 [scripts/export_clip_onnx.py](scripts/export_clip_onnx.py)
  导出），全套合计约 **1.1 GB**。

完整目录结构如下（打标器即按此布局检查）：

```text
backend/models/
├── clip-ov/
│   ├── visual.xml + visual.bin     # CLIP 视觉塔 OpenVINO IR（约 168 MB；openvino 计划）
│   └── text.xml + text.bin         # CLIP 文本塔 OpenVINO IR（约 121 MB；两计划共用）
├── clip-onnx/
│   └── visual.onnx                 # CLIP 视觉塔 ONNX（约 350 MB；cuda 计划，scripts/ 导出）
├── clip-vit-base-patch32/          # HF tokenizer/processor 配置 + pytorch_model.bin（约 580 MB）
├── yolo11n.onnx                    # YOLO11n ONNX（约 10 MB）
└── insightface/
    ├── det_500m.onnx               # SCRFD 500m 人脸检测（约 2.5 MB）
    └── w600k_mbf.onnx              # ArcFace w600k 人脸识别（约 13 MB）
```

模型来源：`yolo11n.onnx` 由 Ultralytics YOLO11n 导出 ONNX；
`clip-ov/` 由 HuggingFace `openai/clip-vit-base-patch32` 转换为
OpenVINO IR；两个 InsightFace 文件来自 InsightFace 官方模型库
（与 buffalo 系列模型包同源）。三者许可证各不相同，见
[THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。

注意事项：

- Python 依赖随常规的 `pip install -e ".[dev]"` 一并安装（NumPy、
  OpenVINO、onnxruntime、InsightFace、OpenCV、Transformers）。
  **`openvino` 锁定 2024.6.0**——2026.x 版本 API 不兼容；**不要安装
  `optimum`**——它会连带升级 OpenVINO 破坏环境。
- **故意不依赖 PyTorch**：推理全部走 OpenVINO / onnxruntime，
  Transformers 只承担 `CLIPProcessor` 的 PIL/numpy 预处理。无 torch
  环境下 Transformers 会在 import 时打印 `PyTorch was not found …`
  的 advisory 警告，不影响运行且 tagger 已自动抑制，不要为消除警告
  去装 torch（CUDA 版 wheel 达数 GB）。
- 模型**懒加载**：首次打标时才载入并常驻内存，启动 web 服务本身
  不会加载模型。
- 模型文件缺失时服务照常启动：入库打标随一条日志自动关闭，其他
  功能不受影响。文件拷贝到位后执行 `myphoto tag status` 验证——
  本计划所需文件全部就位时首行输出 `models ready: yes`。
- 想彻底关闭该功能（例如低性能主机），在 `config.toml` 的 `[tagging]`
  段设置 `enabled = false` 即可。更完整的部署流程（镜像源、服务常驻、
  CUDA 加速环境搭建等）见 [docs/deployment.md](docs/deployment.md)（中文）。

### 隐私

人脸向量属于生物特征数据，保存在 `<data_dir>/app.db` 中——不要把
该数据库上传到任何公开位置，备份时同样注意其中包含人脸向量。所有
推理均在本地完成，程序不会向任何 AI 云服务发起请求。

## 数据与备份

运行期数据位于 `[app] data_dir`。首次运行生成的 `config.toml` 不含该
键，因此默认就是项目根目录（`config.toml` 所在目录）；如希望使用 `db/`
目录布局，可自行在 `[app]` 中设置 `data_dir = "db"`（本项目自己的开发
检出就是这样配置的）：

- `<data_dir>/app.db` —— 用户、图库、元数据、审计日志、LUT 启用状态与显示名、智能标签与图像 / 人脸向量、人物簇（人脸向量属生物特征数据，备份请注意保密；需要备份）。
- `<data_dir>/.cache/thumbnails/` —— 磁盘图片缓存（缩略图、RAW 全尺寸渲染产物，以及 `denoise/` 下的降噪变体），可完全重建；无需备份。
- `<data_dir>/luts/<分组>/*.cube` —— 可选的滤镜 LUT 文件；启用状态与显示名存于 `app.db`，把新 `.cube` 放进对应分组目录后在 admin 页面点"重新扫描"。
- `config.toml` —— 含 `jwt_secret`（需要备份）。

备份只需复制 `<data_dir>/app.db`（默认为项目根目录下的 `app.db`）与
`config.toml`。为保证快照一致，请先停止服务，或使用 SQLite 安全备份
工具。原始照片存放在各个图库 root 中，程序只会在 root 与其 `.trash/`
目录之间移动文件（删除与还原）。

## 升级

```bash
git pull
pip install -e ".[dev]"
pnpm --dir frontend build
# 重启 myphoto serve
```

启动时后端会自动创建缺失的数据表，并为已有表补充缺失的列（轻量级
`ALTER TABLE ... ADD COLUMN` 迁移）。升级前仍建议先备份
`<data_dir>/app.db`（默认即项目根目录下的 `app.db`）。

打标预处理优化（2026-11）：CLIP 改为代码侧预降采样、大图 JPEG 启用 DCT
1/2 解码（最短边地板 1600px），模型权重与标签体系不变。升级后新图自动
走新管线；如需库内图像向量完全一致，可先备份再执行一次
`myphoto tag run --force`（不执行不影响任何功能，`relabel` 对存量向量
仍然有效）。

## 开发

```bash
# 后端自动重载（只监视 backend/ 目录）
myphoto serve --reload

# 前端开发服务器（Vite；/api 代理到 http://127.0.0.1:8080）
cd frontend && pnpm dev
```

- 后端测试：在仓库根目录运行 `pytest`（测试位于 `backend/tests/`）；
  多核机器可加 `-n auto` 并行（pytest-xdist，全量约 40s vs 串行约 135s），
  默认串行以便单测调试。
- 前端测试：`cd frontend && pnpm test`（Vitest）。
- `pnpm build` 在打包前先执行 `vue-tsc --noEmit`，因此也兼作类型检查
  门禁。`pnpm preview` 可在本机 4173 端口预览 `frontend/dist/`，仅用于
  验证生产构建，不是对公网服务的服务器。

## 部署

局域网 HTTP（随仓库 Caddyfile）、公网域名 + 自动 HTTPS、进程常驻、
防火墙说明，以及降噪与智能标签模型的部署要求，见
[docs/deployment.md](docs/deployment.md)（中文）。

## 许可证

本项目自有代码以 MIT 许可证发布，见 [LICENSE](LICENSE)。智能标签的模型
权重不随 git 分发，且带有各自更严格的许可证：尤其注意 YOLO11n 为
**AGPL-3.0**、InsightFace 预训练模型**仅限非商业研究用途**（CLIP 本身为
MIT）。重新分发本应用或商用前，请先阅读
[THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) 中的完整组件与模型
许可证清单。

## 设计文档

设计规格见 `docs/superpowers/specs/`，各阶段计划见
`docs/superpowers/plans/`。智能标签子系统（数据模型、打标管线、
聚类策略）的设计见 `docs/tags-upgrade-design.md`。
