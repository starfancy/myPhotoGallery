# 时间线浏览：年→月→日三级下钻 + 跨图库当日网格

日期：2026-12-08
落点页面：`/timeline`（新增 `frontend/src/views/TimelineView.vue`），所有登录用户可见
数据接口：新增 `GET /api/timeline/tree`、`GET /api/timeline/images`
数据库：新增 1 个索引，无表结构/列变更

---

## 1. 目标与范围

在现有"按图库/文件夹浏览"和"人物"之外，新增第三条浏览路径——**时间线**：

1. 页面顶部以**年**为模块横向排列，点击某年内联展开**月**条带，点击某月再内联展开**有照片的日**条带（无照片的日不渲染）。
2. 选中某一天后，对**当前用户可访问的全部图库**按拍摄时间排序，用与普通浏览页一致的缩略图网格、分页与灯箱展示。
3. 每级条带支持横向滚动，宽度不足时不挤压、不换行。
4. 每个时间节点下方显示该节点的照片数量。

### 关键决策（用户已确认）

- **三级条带内联展开**：年条带常驻；月、日条带在其下方逐级展开，三级上下文同屏可见，各级独立横向滚动；再点当前已选年/月可收起下一级。
- **无拍摄时间照片**：年条带末尾放一个"未知日期（N）"节点，点开同样走网格 + 灯箱，按文件修改时间（mtime）倒序；不伪装成真实日期，也不隐藏。
- **网格能力完整对齐普通浏览页**：两种网格布局、文件名/场景/位置开关、选择模式、批量 ZIP 下载、admin 批量移入回收站、灯箱全部现有能力（EXIF、直方图、原图升级、单张删除、在所在文件夹中查看）。
- **默认定位最近一天**：进入页面且 URL 无选择时，树加载后自动选中最近有照片的年/月/日并展示当天网格。
- **后端采用单树端点 + 当日图片端点 + 签名缓存**（方案 A，见 §4 实测依据），并包含两项 10 万行规模下的必要调整：新增全局 `taken_at` 索引；缓存签名用 `(COUNT(*), MAX(id))` 而非 `(COUNT, MAX(mtime), MAX(indexed_at))`。

### 明确不做（YAGNI）

- 不做时间线内的场景筛选、关键词搜索、多日/区间选择、密度热力图。
- 不做条带虚拟滚动（年级约十几项、月级 12 项、日级最多 31 项）。
- 不做轮询/实时推送；缓存失效靠签名 + TTL（见 §5.4）。
- 不改缩略图、原图、删除、批量下载等任何媒体/操作接口。
- 不新增审计动作（所有写操作复用现有接口，审计口径不变）。

---

## 2. 数据口径约定

| 主题 | 约定 |
|---|---|
| 时间来源 | 一律使用 `images.taken_at`（EXIF 拍摄时间，Unix 秒，可空）；**不回退 mtime**。与人物页 `cluster_images` 口径一致（mtime 是文件系统时间，冒充拍摄日期会误导）。 |
| 时区 | 年/月/日分桶与日界一律按**服务器本地时区**，与 `analytics._month_key` 的 `time.localtime` 口径一致，保证时间线计数与概览页月份图数字吻合。 |
| 分桶实现 | SQL 侧对年、月、日分别调用 `strftime(格式, taken_at, 'unixepoch', 'localtime')`（格式依次为 `%Y`、`%m`、`%d`）并 `GROUP BY`；越界时间戳 `strftime` 返回 NULL，计入未知口径，不抛异常。 |
| 日界 | 当日零点与次日零点分别用 `datetime(y,m,d).timestamp()` 与 `(datetime(y,m,d)+timedelta(days=1)).timestamp()` 计算（**不做 +86400**，DST 转换日也正确）；查询条件 `taken_at >= start AND taken_at < end`，次日零点照片不入当日。 |
| 当日排序 | `taken_at ASC, id ASC`（同秒多张按入库次序，结果稳定）。 |
| 未知日期排序 | `taken_at IS NULL` 集合按 `mtime DESC, id DESC`。 |
| 未知口径构成 | `unknown_count = 授权范围内总行数 − 树中各日计数之和`。该划分是全集划分，同时覆盖 `taken_at IS NULL` 与时间戳越界两种情况，无需第二条查询。 |
| 未知网格可列范围 | 未知日期网格端点只列 `taken_at IS NULL` 的行（可走 `ix_image_taken_at` 索引）。越界时间戳行计入 `unknown_count` 但不可在该网格列出——真实数据不存在此类行，若未来需要，把条件改为 `OR strftime(...) IS NULL` 即可，代价是该端点失去索引。 |
| 灯箱翻页范围 | 当前页（200 张）内翻页，与普通浏览页灯箱行为一致；跨页需关灯光翻页。 |

---

## 3. 后端设计

### 3.1 模块与文件

| 文件 | 改动 |
|---|---|
| `backend/src/myphoto/services/timeline.py` | 新增：授权范围构造、树聚合、`TimelineCache` |
| `backend/src/myphoto/api/routes/timeline.py` | 新增：两个端点，prefix `/api`，tag `timeline` |
| `backend/src/myphoto/main.py` | 注册 router；`app.state.timeline = TimelineCache()` |
| `backend/src/myphoto/core/models.py` | `Image.__table_args__` 增加 `Index("ix_image_taken_at", "taken_at")` |
| `backend/src/myphoto/core/db.py` | 轻量迁移增加索引段（见 §5.5） |

### 3.2 `GET /api/timeline/tree`

一次返回三级树与未知计数，响应 `Cache-Control: no-store`。

```jsonc
{
  "years": [
    {
      "year": 2024,
      "count": 900,                    // 该年全部照片数（各月之和）
      "months": [
        {
          "month": 3,                 // 1-12，零填充月在 SQL 组键里天然有序
          "count": 150,
          "days": [ { "day": 12, "count": 88 } ]   // 只含有照片的日
        }
      ]
    }
  ],
  "unknown_count": 16
}
```

- 聚合 SQL（viewer 带授权 JOIN，admin 无图库过滤）：

  ```sql
  SELECT strftime('%Y', i.taken_at, 'unixepoch', 'localtime') AS y,
         strftime('%m', i.taken_at, 'unixepoch', 'localtime') AS m,
         strftime('%d', i.taken_at, 'unixepoch', 'localtime') AS d,
         COUNT(*)
  FROM images i
    [JOIN gallery_roots r ON r.id = i.root_id AND r.gallery_id IN (...)]
  WHERE i.taken_at IS NOT NULL
  GROUP BY y, m, d
  ```

- SQLAlchemy 表达用 `func.strftime(...)`；组键为 NULL 的行（越界时间戳）不进树，其数量由 §2 的减法归入 `unknown_count`。
- Python 侧只做嵌套组装与排序：年/月/日组键均为零填充字符串，字典序即时间序，输出时转 int。
- viewer 授权图库集合为空：直接返回 `{years: [], unknown_count: 0}`，不查库、不写缓存。

### 3.3 `GET /api/timeline/images`

当日（或未知日期）跨图库图片页，响应 `Cache-Control: no-store`，**不做缓存**（索引查询亚毫秒，且需实时反映删除）。

查询参数：

| 参数 | 规则 |
|---|---|
| `date` | `YYYY-MM-DD`，严格校验，非法返回 400 `bad_request` |
| `unknown` | 传 `1` 表示未知日期集合 |
| `page` | 默认 1，`ge=1`；每页固定 200（与前端 `PAGE_SIZE` 对齐） |

`date` 与 `unknown` 必须**二选一**：都不传或同传均 400。

响应：

```jsonc
{
  "items": [
    {
      "id": 123, "filename": "DSC_0001.NEF", "width": 6000, "height": 4000,
      "sha1": "...", "taken_at": 1710240000, "size_bytes": 3000000,
      "mtime": 1710250000, "is_raw": true,
      "scene_major": "自然风光", "scene_minor": "山景",
      "gallery_id": 2, "root_id": 4,
      "gallery_name": "旅行",
      "folder_path": "2024/日本"        // relative_path 去掉文件名；root 根目录为 ""
    }
  ],
  "total": 88,
  "page": 1,
  "page_size": 200
}
```

- item 字段集与人物页 `cluster_images` 的跨图库行保持一致（灯箱"在所在文件夹中查看"依赖 `gallery_id/root_id/folder_path`）。
- 分页用 offset：`LIMIT 201` 判 has_more 的模式不需要——总数走同条件 `COUNT(*)`，与 browse 路由的 offset 分页响应风格一致。
- 排序与日界见 §2。

### 3.4 权限模型

- 两端点均依赖 `access_scope_guard`（保留 lan_only 访问域判定）。
- 授权图库集合：admin 为 `None`（不过滤）；viewer 查 `user_galleries` 得排序后的 gallery_id 元组，所有 SQL（树聚合、签名、未知计数、当日图片与 total）统一以 `JOIN gallery_roots ... WHERE gallery_id IN (...)` 限定。
- 缓存按授权集合分条目（见 §5.4）。
- 媒体与写操作零改动且已逐张校验：
  - `/api/thumb/{sha1}`、`/api/image/{id}` 内部做 图片→root→图库→`check_gallery_access`；
  - `/api/download-batch` 对涉及的每个图库逐个 `check_gallery_access`（`download.py:177`）；
  - `/api/images/batch-delete` 要求 admin，admin 隐含全图库可见。

### 3.5 缓存 `TimelineCache`

置于 `services/timeline.py`，仿 `AnalyticsCache`：

- 条目键：admin 用常量 `"admin"`；viewer 用排序后 gallery_id 元组。每条目存 `(signature, payload, built_at)`，配 `asyncio.Lock` 防惊群，TTL 300 秒。
- 签名 = 同授权范围的 `(COUNT(*), MAX(id))`。实测 411MB 宽表上 3ms（COUNT 走 `ix_image_taken_at` 窄覆盖索引，MAX(id) 走 rowid）；旧签名 `MAX(mtime)/MAX(indexed_at)` 因无索引需全表扫，实测 240ms，故不采用。
- **已知权衡（显式记录）**：扫描器对同路径已存在图片是原地更新（`scanner._upsert_image` 保留原行 id）。若一张照片的 EXIF 拍摄时间被原地修正且无任何行增删，COUNT 与 MAX(id) 都不变，签名检测不到；由 300 秒 TTL 兜底，最长 5 分钟收敛。新增导入、删除、排除、回收站等结构性变化都会改变 COUNT，即时失效。
- 图片页端点不经过该缓存。

### 3.6 索引与迁移

- ORM 模型加 `Index("ix_image_taken_at", "taken_at")`，新建库 `create_all` 自带。
- `db.py` 现有 `_COLUMN_MIGRATIONS` 只管加列；新增并行的 `_INDEX_MIGRATIONS`：启动时先查 `sqlite_master` 是否存在同名索引，不存在则执行
  `CREATE INDEX IF NOT EXISTS ix_image_taken_at ON images (taken_at)`。
  10 万行实测建索引 0.9s，WAL 模式下不阻塞读；应用启动路径内可接受。

---

## 4. 性能实测依据（10 万行合成库）

在本机用与 `images` 同构的表造数压测；窄表 8MB，**带 2KB EXIF 的宽表 411MB（按真实库约 5.8KB/行的密度）**：

| 环节 | 无索引 | 有 `ix_image_taken_at` |
|---|---|---|
| 树聚合（GROUP BY，缓存未命中一次） | 420ms 全表扫 | 288ms 覆盖索引扫描 |
| 当日图片一页（含 OFFSET 800 深翻页） | 9ms 全表扫 + 临时 B-TREE 排序 | **<1ms**，成本与图库总量无关 |
| 缓存签名 `(COUNT(*), MAX(id))` | — | 3ms |
| 旧签名 `(COUNT, MAX(mtime), MAX(indexed_at))` | 240ms | 240ms（mtime 仍需回表） |
| 建索引一次性成本 | — | 0.9s |
| 树 JSON 体积 | 6144 个日节点 / 17 个年，**155KB**（只随有照片的天数增长） | 同左 |

结论：日常交互路径（签名检查 + 缓存命中 + 索引日查询）为毫秒级；数据变更后首次访问多一次约 300ms 的重建。50 万~100 万行时仅重建成本线性增长（1-3 秒，锁内串行），交互路径不受影响。

---

## 5. 前端设计

### 5.1 路由与导航

- `router.ts` 新增 `{ path: "/timeline", component: () => import("./views/TimelineView.vue") }`，无 `requiresAdmin`，走现有登录守卫。
- `AppHeader.vue` 主导航在"图库 / 人物"后追加"时间线"，active 判定 `route.path.startsWith("/timeline")`。

### 5.2 文件清单

| 文件 | 职责 |
|---|---|
| `views/TimelineView.vue` | 页面容器：拉树、三级选择状态、网格/分页/选择模式/灯箱编排、边界状态 |
| `components/timeline/TimelineStrip.vue` | 通用单级横向条带，年/月/日/未知四类节点复用，不感知层级语义 |
| `stores/timeline.ts` | Pinia store：树 payload（视图挂载时取一次，跨导航保留）+ 当日图片分页缓存 |
| `utils/crossGallery.ts` | `locationText(row)` 与 `galleryRoute(row)`；同时把 `PersonClusterView` 内联的同名逻辑迁到此处，消除两份实现 |

### 5.3 条带组件与交互

`TimelineStrip` props：`items: Array<{ key: string|number; label: string; count: number }>`、`selectedKey`、`ariaLabel`；emits `select(key)`。

- 容器 `overflow-x-auto`，子 chip `shrink-0` 不换行（与 `MonthChart` 横向滚动同款模式）。
- chip 为原生 `<button>`，44px 触摸热区、`aria-pressed`；主标签在上、数量在下（年：`2024` / `900`；月：`3月` / `150`；日：`12` / `88`），选中态用现有 primary 浅色底。
- 选中项变化时 `scrollIntoView({ inline: "center", block: "nearest" })`，保证默认定位与键盘选择后 chip 可见。
- 三级条带各带小标题（按年 / 按月 / 按日）与容器 `aria-label`；月条带仅在选中年后渲染，日条带仅在选中月后渲染；选中"未知日期"时收起月、日条带。
- 点已选年/月 = 收起对应下一级（toggle）；点其他年/月 = 切换并重置下级选择。
- 日节点不做收起：点任意日（含已选日）始终选中并加载当天网格。

### 5.4 URL 状态模型

- 网格内容完全由 query 驱动，可刷新、可分享：
  - 某日：`/timeline?date=2024-03-12`
  - 未知日期：`/timeline?unknown=1`
  - 灯箱：追加 `&image=123`（跨图库无 gid/rid 路径，与搜索态灯箱同一做法）。
- 条带展开态是临时 UI 状态，不进 URL；默认从选中日期反推所在年/月。
- 页码为组件内状态（与 BrowseView 一致），切换日期重置为 1。
- 进入页面 query 为空：树加载完后选最大日期，`router.replace` 写入 `date=`；若不存在任何有日期的照片但 `unknown_count > 0`，回退选中"未知日期"写入 `unknown=1`；两者皆无则停留在空状态（见 §5.7）。
- query 日期在树中不存在（照片被删光等）：网格区显示空状态提示，**不静默改写 URL**。

### 5.5 网格与灯箱

- 复用 `JustifiedGrid` / `MasonryGrid` + `GridLayoutSwitch`、`PaginationBar`（200/页）、`PhotoCell`、`CellContextMenu`、`ImageLightbox`。
- 开关与偏好：布局、文件名、场景标签、所在位置四个开关，localStorage 键统一加 `timeline.` 前缀（与人物页独立）。
- 选择模式：跨页累积选择、200 张硬上限、批量 ZIP（上限取 `auth.user.download_batch_limit`）、admin 批量移入回收站，确认文案与 BrowseView 相同。
- 灯箱：items 为当前页图片；传 `location-resolver=locationText` 显示"图库名/目录"角标；"在所在文件夹中查看"经 `galleryRoute` 跳
  `/galleries/:gid/r/:rid[/folder_path]`（`encodePathSegments` 编码，根目录无后缀）；灯箱翻页同步 `image` query；删除走现有 emit → 本地摘除 + 缓存 invalidate + 当前页重拉。
- 右键/三点菜单仅 admin 可见，结构与 `PersonClusterView` 同构。

### 5.6 Pinia store（`stores/timeline.ts`）

- `tree` / `treeLoaded` / `fetchTree()`：调 `/api/timeline/tree`，失败抛出由视图显示重试。
- 分页缓存：key = `date|unknown`，每条目 `{ pages: Map<page, ImageRow[]>, total, atime }`，LRU 上限 20（仿 `stores/browse.ts`）。
- `loadDay(key, page)` 命中缓存不请求；`invalidate(key)`（单张/批量删除后）、`clearAll()`（搜索式全局变化兜底，本视图主要用 invalidate）。

### 5.7 边界状态

- 全部照片均无日期：年条带为空，仅渲染"未知日期"chip。
- 可访问图库为空 / 一张照片都没有：整页空状态文案。
- 树或图片加载失败：错误提示 + 重试按钮，不残留半成品条带。
- 未知日期集合为空但用户手改 URL 进 `?unknown=1`：网格区空状态。

---

## 6. 测试计划

### 后端（pytest，新增 `tests/test_routes_timeline.py`，补 `tests/test_db.py`）

1. 树聚合：多图库混合数据的年/月/日计数正确；零照片日不出现；本地时区分桶（构造跨本地零点的 UTC 时间戳）；`unknown_count` 同时覆盖 NULL 与越界时间戳；年/月 count 为下级之和。
2. 权限：viewer 只统计/只返回授权图库照片；空授权返回空树且不查缓存；未登录 401；lan_only 访问域违规 403。
3. 当日图片：日界排他性（次日零点不入当日）、`taken_at,id` 升序、分页 total 与 page_size、unknown 模式 mtime 倒序、非法日期 400、date/unknown 互斥 400、缺参数 400。
4. 缓存：对 `TimelineCache` 做单元测试——签名不变命中、插行后签名变化重建、TTL 过期重建、不同授权集合条目隔离、并发单次构建（lock）。
5. 索引迁移：以旧 schema（无索引）临时库启动迁移后，`sqlite_master` 存在 `ix_image_taken_at`；重复启动不报错、不重复建。

### 前端（vitest，新增 4 个 spec，补 2 处现有 spec）

1. `timeline-strip.spec.ts`：横向不换行 class、选择 emit、选中居中滚动、`aria-pressed`/`aria-label`。
2. `timeline-store.spec.ts`：分页缓存命中不重复请求、invalidate/clearAll、不同日期 key 隔离、LRU 淘汰。
3. `timeline-view.spec.ts`：三级展开/收起与切换重置、chip 计数渲染、默认选最近一天并写 query、未知入口收起月/日条带、换日重拉与翻页、删除后重拉、query 日期不存在的空状态、树加载失败重试。
4. `cross-gallery.spec.ts`：位置文本（根目录/子目录）与路由拼接编码。
5. 路由 spec 补 `/timeline` 记录与登录守卫；AppHeader spec 补新 tab 与 active 态。
6. `PersonClusterView` 迁移到 `crossGallery.ts` 后，其现有 spec 必须全绿（行为不变）。

---

## 7. 实施顺序（概要，详细计划由 writing-plans 产出）

1. 后端：索引 + 迁移 → service/缓存 → 两个端点 → 后端测试。
2. 前端：store + 跨图库工具（含人物页迁移）→ 条带组件 → 视图与路由导航 → 前端测试。
3. 全量测试（后端 pytest + 前端 vitest）与真实库冒烟（10 万行主库拉取后验证树响应时间与默认定位）。
