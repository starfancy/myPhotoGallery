# 智能标签系统升级设计

> 状态：Phase 1–3 已落地（2026-11），Phase 4 调优待做；本文档已按实际实现修订
> 原型验证：`prototypes/classify_pipeline/`（YOLO + CLIP + InsightFace 三管线已跑通）
> 实测性能（i5-11320H + Iris Xe，OpenVINO GPU）：纯推理 ~270ms/张，含解码+IO 稳态
> ~350ms/张；全量 2923 张 17 分钟、0 失败；人脸 576 → 269 簇

## 1. 目标

为相册增加两个维度的自动标签：

- **场景标签**（CLIP 零样本分类，9 大类 ~45 小类）
- **人物标签**（YOLO 检测人数 + InsightFace 人脸聚类）

支持按标签筛选、按人物聚类浏览。增量打标在扫描时**同步串行**执行（仅针对
新增/变化文件，未变文件不碰模型），兼顾机械硬盘的 IO 最优；存量图库通过 CLI
`myphoto tag run` 单独批量打标。

## 2. 数据库设计

### 2.1 新增字段（`images` 表）

```sql
ALTER TABLE images ADD COLUMN scene_major TEXT;        -- 一级分类，如 "自然风光"
ALTER TABLE images ADD COLUMN scene_minor TEXT;         -- 二级分类，如 "海滩海岸"
ALTER TABLE images ADD COLUMN scene_conf REAL;          -- 置信度
ALTER TABLE images ADD COLUMN person_count INTEGER;     -- YOLO 检测人数
ALTER TABLE images ADD COLUMN tagged_at INTEGER;        -- 打标时间戳（NULL = 未打标）
ALTER TABLE images ADD COLUMN tag_model_version TEXT;   -- 模型版本，如 "clip-v2-yolo11n"
```

### 2.2 新增表

```sql
-- CLIP 图像向量（调提示词时不用重跑模型）
CREATE TABLE image_embeddings (
    image_id    INTEGER PRIMARY KEY REFERENCES images(id) ON DELETE CASCADE,
    embedding   BLOB NOT NULL,          -- 512 维 float32，约 2KB
    model_version TEXT NOT NULL,        -- "clip-vit-b32-v2"
    created_at  INTEGER NOT NULL
);

-- 人脸向量（聚类增量需要）
CREATE TABLE face_embeddings (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    image_id    INTEGER NOT NULL REFERENCES images(id) ON DELETE CASCADE,
    face_index  INTEGER NOT NULL,           -- 同一张图多张脸时的序号
    bbox        TEXT,                       -- "[x1,y1,x2,y2]" 原图坐标系
    embedding   BLOB NOT NULL,              -- 512 维 float32
    confidence  REAL NOT NULL,
    cluster_id  TEXT,                       -- "P001"，未分配时 NULL
    model_version TEXT NOT NULL,
    created_at  INTEGER NOT NULL
);
CREATE INDEX idx_face_emb_cluster ON face_embeddings(cluster_id);
CREATE INDEX idx_face_emb_image ON face_embeddings(image_id);

-- 人物簇（用户可命名）
CREATE TABLE face_clusters (
    cluster_id   TEXT PRIMARY KEY,          -- "P001"
    display_name TEXT,                      -- 用户命名，NULL = 未命名
    sample_face_id INTEGER,                 -- 代表性人脸 face_embeddings.id
    created_at   INTEGER NOT NULL,
    updated_at   INTEGER NOT NULL
);
```

### 2.3 存量升级

新增 alembic-style 迁移脚本 `backend/src/myphoto/migrations/0002_tags.sql`：

- 检测上述字段/表是否存在，不存在则创建（幂等）
- **不回填**——存量数据由用户通过 CLI 命令按图库逐个打标（见 §3.2）
- 现有 `images` 行 `tagged_at = NULL`，代表"待打标"

## 3. 打标流程

### 3.1 增量打标（扫描时同步）

现有 scanner 流程（`scanner.py`）：

```
扫描目录 → hash → EXIF → 写 images 行（不生成缩略图）
```

升级后（**同步串行，单线程**；2026-11 落地实现）：

```
扫描目录 → hash → EXIF → 解码原图（全分辨率，内存）
       → 同一张全尺寸图喂 CLIP + YOLO（模型内部各自降采样）
       → YOLO 检测到人脸 → 从全尺寸原图裁脸跑 InsightFace
       → 写 images 行 + 标签 + 向量
```

> **实现与初稿的差异（重要）**：初稿设想"先 resize 到 400px 再跑模型，并顺便写
> 400 缩略图缓存"。落地时去掉了 400 中间层——各模型本就会内部降采样
> （CLIP→224、YOLO→640），多一道 400 resize 是冗余；且缩略图保持纯按需生成，
> 不与扫描/打标耦合。全尺寸解码实测 ~80ms，瓶颈在推理（~270ms），去掉中间
> resize 对小脸/远处人物检测更有利。**扫描与打标全程不生成、不保存任何缩略图。**

**为什么同步而不是异步**（针对机械硬盘场景）：

- 机械硬盘单线程随机读 ~100 IOPS，并行解码 N 张会导致磁盘寻址抖动
- 异步打标 = 原图读 2 次（扫描时 hash/EXIF 一次，打标时解码一次）
- 同步打标 = 打标只处理新增/变化文件，hash 刚读过文件、OS 缓存命中，解码代价低
- 虽然 CPU 推理（实测 ~350ms/张稳态）拖慢扫描，但总 IO 最优，机械硬盘上反而更快

**配置开关**（落地为 `[tagging]` 段，见 §8.5）：

```toml
[tagging]
enabled = true            # 总开关；false 时 scanner/CLI 都不打标
scan_on_import = true     # 扫描时对新增/变化图片同步打标（未变文件不碰模型）
models_dir = "backend/models"
```

**设计要点**：

- 原图只解码 1 次，三个模型在内存中共享全尺寸图
- **不生成/不写缩略图缓存**；缩略图仍是用户预览时按需生成（与打标解耦）
- 打标失败不阻塞扫描：catch 异常，写 `tag_error`，继续下一张
- 模型懒加载、常驻内存（OpenVINO 首次调用编译一次，整个扫描过程复用）

### 3.2 存量打标（CLI 命令）

新增 CLI 命令（`cli.py`）：

```bash
# 列出所有图库及其打标状态
myphoto tag status

# 给指定图库打标（可重复执行，已打标的跳过）
myphoto tag run --gallery "我的照片"

# 给指定图库下某个文件夹打标
myphoto tag run --gallery "我的照片" --folder "旅行-OLD/成都"

# 强制重打（模型升级时用，范围内全部重打）
myphoto tag run --gallery "我的照片" --force

# 只重试历史失败项（tag_error 非空），与 --force 互斥（2026-11 新增）
myphoto tag run --gallery "我的照片" --retry-failed

# 打标完成后重新聚簇
myphoto tag cluster

# 调整提示词后，基于已有向量秒级重算标签（不跑模型）
myphoto tag relabel

# 清理无任何人脸指向的孤儿人物簇（--force 重打后的残留）
myphoto tag gc                 # 只删未命名孤儿，保留在用簇与已命名簇
myphoto tag gc --include-named # 连已命名但变孤儿的簇也删
```

**设计要点**：
- 按图库逐个跑，用户验证完一个再跑下一个（需求 2）
- 断点续跑：`tagged_at IS NULL` 或 `tagged_sha1 != sha1` 的才跑；历史失败
  （`tag_error` 非空）默认跳过，需 `--force` 才重试
- 进度输出（2026-11 落地）：首条在第 1 张即打印（小批量也有反馈），之后按
  自适应间隔（约总量 5%，夹在 10–100 之间）+ 末条；每行含
  `[done/total] 百分比 已用 剩余ETA 当前文件`。聚类/relabel 同规则。
- 已知边界：`--force` 会先清后插该范围内的 `face_embeddings`（cluster_id
  随之丢失），重新聚类可能分配**新的簇 ID**；已命名的旧簇会变孤儿
  （`face_clusters` 行保留但无 face 指向）。无命名时无实际损失；簇 ID 稳定
  回填留待 Phase 4。
- `tag gc`（2026-11 落地）：删除孤儿 `face_clusters` 行；默认保护已命名簇，
  `--include-named` 才一并删；人物页簇列表本身也用 inner join 过滤孤儿，
  不显示空项。每次执行写 `tag_gc` 审计事件。

### 3.3 人脸聚类时机

- **单张打标时**：只提取人脸向量，不立刻聚类（`cluster_id = NULL`）
- **`tag run` 结尾**：自动跑一次增量聚类，**只处理 `cluster_id IS NULL`
  的新脸**；已分配的脸（含用户命名簇）永远不会被重算或搬家。所以
  `--retry-failed` 只重试失败图片本身：这些图片若成功会产生新脸，新脸才
  参与聚类；没有新脸时 CLI 打印"无待分配人脸，跳过"，是空操作而非全量重聚
- **`myphoto tag cluster`**：手动再跑一次同一个增量函数（同样只处理 NULL
  新脸）；真正的全量重聚需先 `--force` 重打清空 face 行
- **Web 扫描收尾（2026-12 接入）**：`myphoto serve` 每轮根目录扫描成功后
  自动跑一次同一个增量函数，开关 `[tagging].cluster_on_import`（默认
  true）。用"未分配合格脸数 > 0"判断而非"本轮有没有新脸"，因此旧版本
  只打标未聚类留下的存量脸也会在下次扫描时自动补齐；无待分配脸时是
  空操作（一次 count 查询）。阶段号 `clustering` 随扫描状态返回，前端
  显示"人脸聚类中"。失败只记 `tag_cluster_error` 审计与 warning，图片与
  标签已入库，不影响扫描状态，下次扫描或 `tag cluster` 补跑。多根目录
  启动时会每根都触发，但只有第一个实际计算，其余是 count + 空操作。
- 聚类算法（落地版）：按 face id 顺序贪心，与任一已分配脸 cosine > 0.5
  归入其簇，否则新建 `Pxxx`（原型 0.45 阈值未直接采用；`low_confidence`
  标记未实现，留 Phase 4）
- 实现注记（2026-11）：①相似度矩阵一次性预分配，循环内只做视图切片——
  旧实现每轮 `np.stack` 全量拷贝是 O(N²)，8000 张未分配脸贪心循环实测
  ~47s；②簇分配用 Core `executemany` 分批 UPDATE（7000 行 2.4s → 0.03s），
  不再逐行 aiosqlite 往返
- 退出挂起坑（2026-11）：`openvino.runtime.Core()` 会启动 openvino_telemetry
  发送线程，GA4 后端在 Windows 上无超时 `urlopen`，网络不通时解释器
  atexit 会 join 该线程导致 CLI 完成后进程不退（只能 Ctrl+C）。
  `inference.disable_openvino_telemetry()` 在首次 Core 构造前把 ga/ga4
  发送入口 no-op 掉，`Tagger._ensure_loaded` 自动调用

## 4. UI 升级

### 4.1 图库/文件夹内标签筛选（分面下钻，2026-11 落地）

**位置**：`BrowseView.vue` 顶部筛选栏的"场景"下拉。

- 一级分类下拉（9 项 + "全部"），选项来自按**当前文件夹范围**统计的
  `/api/tags/stats`；选一级后二级联动下拉
- 筛选状态写在 **URL query**（`?scene_major=...&scene_minor=...`）：刷新、
  分享链接可保留；灯箱/面包屑/文件夹卡片导航均透传 query
- 同时过滤**图片与文件夹**（分面下钻）：
  - 图片：`/api/images?scene_major=...&scene_minor=...`
  - 文件夹：`/api/folders` 同参数，后端统计每个直接子文件夹**整棵子树**
    的匹配数（`matching_count`），只返回 >0 的子文件夹
- 同 root 内下钻/上跳**不重置筛选**（子层分类是父层的真子集，父层必然包含）；
  跨 root/图库导航的链接不带 scene query，自动回到无筛选态
- 空状态区分两种：本文件夹无匹配但有子文件夹（提示可下钻）；
  图片+子文件夹都无匹配（提供"清除场景筛选"按钮，工具栏在筛选态下不隐藏）
- 文件夹卡片计数在筛选态显示 `matching_count（匹配）`

### 4.2 搜索增强（未实现）

现有搜索：关键字（文件名）。2026-11 落地场景 + 日期筛选：

```
/api/search?q=关键字&scene_major=...&scene_minor=...&date_from=...&date_to=...
```

**参数与语义（落地版，不含 person_cluster，人物浏览由 /people 页承担）：**

- `q` 改为**可选**：空关键词 + 有其它筛选条件 = 纯筛选搜索（返回全部满足
  scene/date 的图片）；空关键词且无任何筛选 = 返回空结果，不做全量倾倒
- `scene_major` / `scene_minor`：与 `/images` 列表同一套等值过滤
- `date_from` / `date_to`：Unix 秒（含边界），基于 `taken_at`；启用日期筛选时
  `taken_at IS NULL` 的图片自然被排除；`from > to` 返回 400
- 文件夹命中区块（文件夹名 LIKE）**仅在 q 非空时**返回；纯筛选只出图片
- keyset 分页（filename,id）不变，新增 WHERE 条件只缩小结果集，cursor 兼容
- 前端筛选状态全部进 URL query；日期在 URL 里存 `YYYY-MM-DD`（可读、可分享），
  调用 API 时按本地时区转当天 00:00:00 / 23:59:59 的 epoch 秒
- 搜索态复用 BrowseView 的 SceneFilter（按当前搜索范围统计可选分类），
  日期用两个原生 `<input type="date">`；搜索结果的文件夹/查看原图链接同样
  透传筛选 query，下钻后筛选不丢
- 原规划的 `person_cluster` 参数暂不实现
- 同一套 scene/date 参数在 `/images` 与 `/folders` 同样生效：无关键词的
  纯筛选走普通浏览视图（/images 过滤图片、/folders 按子树匹配数过滤文件夹），
  有关键词走 /search；两条路径的筛选状态共用同一组 URL query

### 4.3 概览页标签统计

**位置**：`AdminOverview.vue` 或图库概览页。

新增"标签分布"区块：

```
一级分类（9 项）
  自然风光  ████████ 1234 张
  城市建筑  ██████ 980 张
  人物      ████ 560 张
  ...

二级分类（点击一级展开）
  自然风光
    海滩海岸  320
    山景      280
    湖泊      200
    ...
```

统计基于 `images.scene_major / scene_minor`，SQL 聚合秒出。

### 4.4 顶栏新增"人物"入口

**新页面**：`PersonClusterView.vue`

```
顶栏 [首页] [图库] [人物] [管理]

人物页布局：
  左侧：人物簇列表（按照片数排序）
    [P001 张三]  (156 张)
    [P002 李四]  (89 张)
    [P003 未命名] (45 张)
    ...

  右侧：选中簇的照片网格
    按年/月分组：
      2025年
        1月  [缩略图] [缩略图] ...
        3月  [缩略图] ...
      2024年
        ...
    每张图标注：
      - 所在图库（小标签）
      - 所在文件夹路径（更小的标签，如 "旅行-OLD/成都"）
```

**交互**：
- 点击簇 → 弹出重命名框
- 拖拽两张脸到一起 → 合并簇（后续做，V1 不做）
- 照片点击 → 跳转到原图浏览页（带上当前图库上下文）

## 5. 后端 API 新增

```
GET  /api/tags/stats                     # 标签分布统计（概览页用）
GET  /api/tags/clusters                  # 人物簇列表（带照片数）
GET  /api/tags/clusters/{cid}/images     # 某簇下的照片（按年/月分组；limit/offset 分页，与文件夹浏览同款，total 为簇内总数）
PUT  /api/tags/clusters/{cid}            # 重命名
POST /api/tags/relabel                   # 基于新提示词重算标签（管理员）
```

## 6. 图像输入策略

### 6.1 缩略图不是现成的，打标也不依赖/不生成它

项目的缩略图（`ALLOWED_SIZES = {200, 400, 1600}`）是**按需生成**——只有用户预览
时才经 `ThumbnailGenerator.ensure()` 渲染并缓存（入口仅 `routes_media` 与
`routes_trash`）。打标**既不读缩略图缓存，也不写**：scanner、tagger、
tagging_jobs 全程不调用 ThumbnailGenerator。

### 6.2 打标流程（同步，全尺寸原图 + 内存内各模型自行降采样）

> 2026-11 落地实现，已取代初稿的"400px 中间层"方案。
>
> **2026-11 解码统一更新**：像素解码收敛到 `myphoto/imaging/decode.py` 的
> `load_pil_image(path, is_raw)`，缩略图生成与打标共用同一入口——RAW
> （.orf/.cr2/.nef 等）走 rawpy（内嵌 JPEG 预览优先、demosaic 兜底），
> 普通图走 Pillow 并统一做 EXIF Orientation 转正与 RGB 转换，HEIF opener
> 全项目只注册一次。此前打标对 RAW 必失败（写 tag_error）且不做转正，
> 均已修复；转正对存量标签的影响需 `myphoto tag run --force` 重打才生效。

```
对每张图打标时（PIL 打开原图，全分辨率，仅在内存）：
  1. 同一张全尺寸 RGB 图喂 CLIP（CLIPProcessor 内部 resize 到 224×224）→ 场景分类
  2. 同一张全尺寸图喂 YOLO（letterbox 到 640×640）→ 人数检测
  3. YOLO 检测到人脸 → SCRFD 在全尺寸图上检测（640×640 输入）
     → 按原图坐标裁脸、5 点对齐到 112×112 → InsightFace 出 embedding
```

**设计要点（实际实现）**：
- 原图只解码 1 次，三个模型共享这张内存中的全尺寸图，各自内部降采样
- **不经过 400px 中间尺寸**，也不写缩略图缓存——避免冗余 resize，且对小脸/
  远处人物检测更有利
- 各模型固定输入：CLIP 224×224、YOLO/SCRFD 640×640、识别对齐脸 112×112
- 人脸 bbox 与裁脸都在**原图坐标系**，聚类质量不受缩略图尺寸影响
- 实测（i5-11320H + Iris Xe，OpenVINO GPU）：全尺寸解码 ~80ms；纯推理
  CLIP ~110ms + YOLO ~50ms + 人脸 ~110ms ≈ 270ms；全量 2923 张平均稳态
  **~350ms/张**（含解码与 IO），万张约 1 小时
- 磁盘 IO：每张图只顺序读原图，**无额外缩略图写盘**

### 6.3 为什么放弃 400px 中间层（相对初稿的变更）

- 初稿想用 400px（项目已有缩略图尺寸）做统一输入并顺便写缓存；落地时发现
  CLIP 本就要降到 224、YOLO 要 letterbox 到 640，400 是多余的一道缩放
- 缩略图写盘会把"按需缓存"耦合进扫描/打标流程，增加写 IO 与失败面
- 全尺寸输入对 YOLO 小脸（合照）与 SCRFD 人脸检测召回更好
- 全尺寸解码 ~80ms，相对 ~270ms 推理可忽略，没有性能动机去缩小输入

## 7. 模型与依赖

### 6.1 运行时依赖（加入 `pyproject.toml`）

```
onnxruntime>=1.31
openvino==2024.6.0          # 锁版本，2026.x API 不兼容
insightface>=2.1
opencv-python>=4.8
```

**注意**：不装 `optimum`（会升级 openvino 破坏环境）。

### 6.2 模型文件位置

```
backend/models/
  yolo11n.onnx              # 10MB
  clip-vit-base-patch32/    # PyTorch 权重 605MB（开发期）
  clip-ov/                  # OpenVINO IR（visual.xml + text.xml，280MB）
  insightface/
    det_500m.onnx           # 2.5MB
    w600k_mbf.onnx          # 13.6MB
```

模型文件**不进 git**（`.gitignore` 加 `backend/models/`），部署时手动拷贝或提供下载脚本。

### 6.3 双机适配

- 这台 i5：OpenVINO + Iris Xe GPU
- 3060 那台：onnxruntime-gpu

运行时探测：

```python
def get_inference_backend():
    if cuda_available():
        return "onnxruntime-cuda"
    if openvino_gpu_available():
        return "openvino-gpu"
    return "openvino-cpu"
```

> **2026-11 实现状态**：已落地为 `[tagging].device = auto|cpu|cuda`
> 两套加载计划——cuda 计划四个模型全走 ONNX Runtime GPU（CLIP visual
> 需额外的 `clip-onnx/visual.onnx`，由 `scripts/export_clip_onnx.py`
> 导出），openvino 计划即本节原路径；详见
> `docs/superpowers/specs/2026-11-15-tagger-cuda-execution-provider-design.md`。

## 7. 实施阶段

### Phase 1：DB 迁移 + 打标管线（后端）✅ 已完成（2026-11）

- [x] 写 migration SQL（§2.1–2.2；走 db.py `_COLUMN_MIGRATIONS` 幂等升级）
- [x] 实现 `Tagger` 类（封装 YOLO + CLIP + InsightFace，懒加载、线程安全）
- [x] 实现 CLI `tag status / run / cluster / relabel`（§3.2）
- [x] scanner 接入同步打标挂钩（仅新增/变化文件，未变文件不碰模型，§3.1）

### Phase 2：标签筛选 UI（部分完成）

- [x] BrowseView 加场景筛选下拉（§4.1；按当前文件夹范围统计）
- [ ] 搜索 API 加 scene / date 参数（§4.2；**未做**，目前 scene 筛选只接在
  `/images` 列表，未接入 `/search`，date 参数也未做）
- [x] 概览页标签统计（§4.3，TagStatsPanel）

### Phase 3：人物页 ✅ 已完成（2026-11）

- [x] 顶栏加"人物"入口（§4.4）
- [x] PersonClusterView 页面（簇列表 + 人脸缩略图 + 照片网格 + 按年月分组）
- [x] 重命名交互（PUT /api/tags/clusters/{cid}）

### Phase 4：调优（可选）

- [ ] 提示词再调（基于真实使用反馈）
- [ ] 人脸簇合并/拆分 UI
- [ ] 以图搜图（基于 image_embeddings）

## 8. 边角情况处理（设计评审补充）

### 8.1 照片内容更新时标签失效

用户在 PS 里改图覆盖原文件，scanner 检测到 hash 变了。

- 存 `tagged_sha1` 字段，打标完成时记录当前 sha1
- 扫描时如果 `images.sha1 != tagged_sha1` → 强制重打标

```sql
ALTER TABLE images ADD COLUMN tagged_sha1 TEXT;
```

### 8.2 回收站/删除联动

- 软删除（进 trash）：向量和标签**保留**，恢复后不用重打
- 硬删除（purge_after 过期）：级联清 `image_embeddings` / `face_embeddings`
- 外键 `ON DELETE CASCADE` 已覆盖硬删除

### 8.3 人脸簇 ID 稳定性（关键）

用户把 P001 命名"张三"，下次全量重聚类不能把命名丢了。

- 增量聚类：新脸和已有簇相似度 > 0.5 → 归入已有簇，**不创建新 ID**
- 只有完全找不到匹配的才分配新 ID（P051、P052...）
- 合并操作必须用户显式触发（UI 拖拽），不能自动合并
- 簇大小 < 3 的标 `low_confidence`，前端可过滤

### 8.4 打标失败重试

- 新增 `tag_error TEXT` 字段：NULL = 成功，非空 = 失败原因
- 失败的图不再自动重试（避免 corrupt 图死循环）
- UI 显示"N 张打标失败"，用户可手动触发重试

### 8.5 资源配置开关

`config.toml` 新增（落地字段；`backend` 初稿设想未实现，设备由 Tagger 自动
探测 GPU→CPU）：

```toml
[tagging]
enabled = true              # 总开关；false 时 scanner/CLI 都不打标
models_dir = "backend/models"   # 相对路径相对 config.toml 所在目录解析
scan_on_import = true       # 扫描时对新增/变化图片【同步】打标（未变文件不碰）
```

### 8.6 隐私提示

- `face_embeddings` 是生物特征数据，**不要把 app.db 上传到任何地方**
- V1 不做加密（SQLite 透明加密太重），README 明确提示
- 备份策略：提醒用户 app.db 包含人脸向量

### 8.7 EXIF 无日期的照片

- 老照片/网图没有 `taken_at`
- 人物页按年/月分组时，归到"未知日期"分组，不丢图

## 9. 风险与权衡

| 风险 | 缓解 |
| --- | --- |
| 打标拖慢扫描 | 同步串行但只处理新增/变化文件；未变文件不碰模型；单张失败写 `tag_error` 不中断 |
| 全量打标耗时（实测 2923 张 17 分钟，万张约 1 小时） | 按图库/文件夹逐个跑（CLI 支持 `--gallery`/`--folder`），用户可控、断点续跑 |
| CLIP 二级准确率 83% | 二级作辅助标签，前端淡化显示 |
| 人脸聚类把相似的人混了 | UI 可重命名；合并/拆分留 Phase 4，V1 不做自动纠错 |
| 模型文件 ~900MB 部署麻烦 | 不进 git（`.gitignore` 排除 `backend/models/`、`prototypes/`），手动拷贝 |
| 无 GPU / 3060 机器没 OpenVINO | Tagger 自动探测 GPU→CPU fallback；onnxruntime 作为人脸识别后端 |
| 照片被修改后旧标签残留 | `tagged_sha1` 联动校验，hash 变了强制重打 |
| 人脸簇重聚类丢失用户命名 | 增量聚类优先复用已有簇 ID，不自动合并 |
| 侧脸/背面/雕像脸污染聚类（2026-12 实测最大簇混入 1899 张） | 人脸质量门（§10）：几何门 + CLIP 语义门双保险，剔除行落库但不聚类 |

## 10. 人脸质量门（2026-12 新增）

### 10.1 问题

SCRFD 对大侧脸、后脑勺、镜面反射也出框，ArcFace（w600k_mbf）在这些
姿态下的 embedding 近似噪声，贪心聚类（cosine > 0.5）互相碰撞，导致不同
的人被并簇；雕像、壁画、玩偶、面具等非真人脸正面且对称，几何上与真人无
异，同样产出向量并挂进人物簇。

### 10.2 两道门控（`face_quality.py` + `tagger.py`）

1. **几何门（纯关键点，无需额外模型）**：SCRFD 的 5 个关键点（双眼、
   鼻尖、双嘴角）本就用于对齐，顺带计算尺度无关的几何度量：
   - `yaw` = 鼻尖相对双眼中点的横向偏移 / 瞳距，`abs(yaw) > 0.40` 拒绝
     （`rejected:profile_yaw`，仍算 embedding 留作阈值放宽时免重跑）；
   - 垂直结构硬错误：眼必须在鼻上、鼻必须在嘴上（`vertical_structure`）；
   - 瞳距 / 脸框宽 < 0.15 判关键点坍缩（`degenerate_landmarks`），跳过
     识别模型，存零向量。
2. **超小弱检测门（规则 B，2026-12 复盘 P804 灯笼垃圾簇后新增）**：
   `face_area_ratio < 0.0005`（16MP 图上约 89px 边长）**且** SCRFD
   置信度 `< 0.65` 判 `rejected:tiny_lowconf`。两条件取 AND——高置信
   小脸（探针复核为可辨认的人群真脸）与大脸低置信都保留；纯面积门槛
   会误伤 23%~51% 检测，AND 后仅 18.9%。
3. **CLIP 语义门（仅姿态与尺寸都合格的脸）**：人脸裁框外扩 25% 后过
   CLIP 视觉塔，margin = 真人 prompt 最高分 − 非真人 prompt 最高分，
   `margin < -0.02` 判 `rejected:non_real_face`。prompt 常量为
   `FACE_REAL_PROMPTS` / `FACE_NONREAL_PROMPTS`，探针与生产共用，禁止
   单边修改。

三道门的统一入口是 `face_quality.decide_quality_status`，推理热路径与
存量重判定共用，禁止两边各写一套规则。

被拒人脸**仍然落库**（`face_embeddings.quality_status='rejected:<reason>'`，
`cluster_id` 恒 NULL），不删除原始检测，便于审计与未来调阈；聚类与人物页
三个 API 一律过滤 `quality_status='ok'`。

### 10.3 阈值回测依据（1,914 脸抽样，探针 + 肉眼复核）

脚本：`prototypes/face_pose_gate_probe.py`（分层抽样：雕像嫌疑/低置信/
最大污染簇/随机）、`face_gate_review_export.py`（弱标签切片肉眼复核）。

- 几何门在样本上剔除 24.1%（含 9.0% 硬错误）；yaw 0.45+ 复核裁片已不可
  辨认，0.28~0.40 的 3/4 侧脸仍可辨认。
- 语义门对过几何门的脸再剔约 21%。普通层低 margin 复核 16 张：11 张
  雕塑/画像/面具、1 张衣物褶皱误检、4 张口罩/虚糊脸（身份本就不可靠）；
  margin ≥ 0 的"嫌疑"裁片多为真游客（整图弱标签双向都有噪声）。
- margin 尺度被压缩在 ±0.05 内：阈值放到 0 会误伤 15% 真人脸，收紧到
  -0.03 对雕像捕获率从 67% 降到 52%，-0.02 为甜点。
- 规则 B 来自 P804 复盘：该簇 26 张脸多为全图占比 0.02%~0.2% 的弱检测，
  灯笼/杂物与人群小真脸的噪声向量互相碰撞成垃圾簇。验证过"脸框必须在
  YOLO person 框内"不可行（对照组 17% 真人群像脸因遮挡不在框内），
  面积 AND 置信度是误伤最小的可行规则，牺牲品复核为 30~60px 软糊小脸。

### 10.4 Schema 变更（轻量列迁移，旧库启动自动升级）

`face_embeddings` 新增：`landmarks TEXT`（归一化 5 点 JSON，调几何阈
可免重跑检测）、`clip_margin REAL`、`quality_status TEXT NOT NULL
DEFAULT 'ok'`（legacy 行自动回填 ok）。人脸模型戳 bump 为
`w600k-mbf-v2-pose-gate`。

### 10.5 存量清洗 CLI

```bash
# 1. dry-run：全量推理但不写库，先看全库逐状态统计与剔除率
myphoto tag face-refresh
# 2. 先自动备份（db/app.db.bak-face-refresh-<ts>），再写库并全量重建聚类
myphoto tag face-refresh --apply --recluster
# 可选范围：--gallery G / --folder 子路径 / --limit N（调试）

# 新增门控规则后免全库重打：用已存 landmarks/bbox/confidence/clip_margin
# 重判状态（不加载模型，1.9 万行秒级完成），先 dry-run 看状态迁移矩阵
myphoto tag face-refresh --reapply-gates
# 确认数字后写库并重建聚类（--apply 仍会先自动备份）
myphoto tag face-refresh --reapply-gates --apply --recluster
```

`--reapply-gates` 只对当前 `ok` 行加严：历史拒绝行基于推理期完整像素
数据判定，归一化空间重算只是等价近似，其浮点边界翻转不写回。

### 10.6 簇分裂与人工合并（2026-12 复盘 P004/P293）

贪心单遍聚类没有合并阶段：一张脸在入簇时刻与所有已分配脸的 cosine
都不超过 0.5 就只能新开簇，之后即使出现桥接两个簇的脸，分裂也不会
自愈。P004/P293 即此案例——同一人 2011–2013 年的老照片与 2021 年后
的新照片分两簇，跨簇 94%~96% 的成员本可互相匹配，质心 cosine 0.815。

全库校准：4,635 个簇的最近邻质心相似度中位数 0.378、P99=0.634，
sim>0.75 的簇对仅 5 个，高精度区间适合做**候选提示**而非自动合并
（§8.3 既定原则：合并必须人工确认）：

```bash
myphoto tag merge-candidates [--threshold 0.75]   # 只读，列疑似分裂簇对
myphoto tag merge P293 P004                       # dry-run 预览移动人脸数
myphoto tag merge P293 P004 --apply               # 先备份再合并，P004 保留
```

合并语义：源簇全部 `ok` 脸改挂目标簇、删除源簇行；目标簇无命名而源簇
有命名时名字带过去；代表脸重选为合并后置信度最高的合格脸；审计日志
记录 `tag_cluster_merge`。

### 10.7 低内聚垃圾簇与人工解散（2026-12 复盘 P010/P067/P355/P052）

贪心聚类的链式聚合：噪声 embedding（远景/模糊脸，即使 SCRFD 置信不低）
在扫描中靠偶然的 >0.5 碰撞被串成单条连通链——A 像 B、B 像 C，首尾毫无
关系却同属一簇。单脸规则（规则 B）拦不住，因为成员面积常在 0.0005 门槛
之上；连通分量拆簇也无效（全簇恰好一条链）。

簇级判据 **pair_gt05**（簇内成员对 cosine>0.5 的比例）直接度量内聚度：
真人簇接近 1，垃圾簇 <0.15。全库校准（4634 簇，>=5 张的 206 个）：
pair_gt05<0.2 与下一档 0.27 间有自然断层，仅 4 簇 222 张脸（占 ok 脸
1.9%）。

```bash
myphoto tag audit-clusters [--threshold 0.2]   # 只读，列低内聚簇
myphoto tag dissolve P010                       # dry-run 预览
myphoto tag dissolve P010 --apply               # 先备份再解散
```

解散语义：成员标 `rejected:low_cohesion`、`cluster_id` 置 NULL、删除簇
行；原始检测与向量留库可审计，永不参与聚类（聚类只认 `ok`），未来调阈
可经 `reapply-gates` 恢复；审计日志记录 `tag_cluster_dissolve`。

`--apply` 的第一步永远是 sqlite online backup（WAL 也能一致拷贝），之后
才写库；`face-refresh` 只替换 `face_embeddings`，不碰场景标签与图像向量；
`--recluster` 清空簇表与簇分配，仅对 `ok` 人脸重新聚类。当前库无已命名簇
（2026-12 核查），重建无命名损失。
