# 时间线选择器 UI 重设计：三级常驻药丸 + 整月视图

日期：2026-12-10
落点页面：`/timeline`（`frontend/src/views/TimelineView.vue`）
前序设计：`docs/superpowers/specs/2026-12-08-timeline-design.md`（后端聚合、缓存、网格能力不变，本文只记录差异）

---

## 1. 目标与范围

把现有「年→月→日内联展开、三级共用横向滚动条带」改为参考图式的三级常驻选择器：

1. **年**：宽圆角矩形 + 箭头连线，横向排列、宽度不足时左右滑动、不换行。
2. **月 / 日**：窄圆角矩形（日更窄），各自包裹在带外框的块内，宽度不足时自动换行、不可横向滑动。
3. 零照片的年/月/日仍占位渲染，但以禁用暗色填充表示、不可选中；数量数字只在有照片的矩形下显示。
4. 日矩形含日期数字与星期汉字，按周（周一至周日）分组，组间加大间隔，换行只发生在组之间。
5. 选中项以实心强调色 + 上浮效果表示；选中月而未选日时，日块整体外框呈选中态。
6. 选月展示整月照片（**新增后端 month 查询模式**），选日展示当日照片，选年不展示。

### 关键决策（用户已确认）

- 进入页面无 query 时**仍默认定位最近有照片的一天**（与现状一致），三级选择器同步定位。
- 切换年份：清空月/日选择与网格，显示「请选择月份查看照片」；**重复点击已选月份：清空日选择，网格从当日回到整月**。
- 零照片矩形下方**不显示数字 0**，仅暗色禁用填充。
- 周末（周六、周日）的星期汉字用强调蓝点缀，工作日用 muted 灰。
- 「未知日期」保留为年条带末尾节点，改用描边样式与真实年份区分。
- 三级选中态全部进 URL：在现有 `date`/`unknown` 之外新增 `month=YYYY-MM` 与纯前端的 `year=YYYY`，四类 query 互斥，刷新/分享可完整恢复选择器状态。
- 本次含后端接口变更，留本 spec；纯视觉参数（间距、色值）以本文 §5 为准，不再单开文档。

### 明确不做（YAGNI）

- 不改 `/api/timeline/tree` 的 payload 与聚合 SQL；零数量节点由前端按日历补齐。
- 不做虚拟滚动（年 ≤ 十几项、月固定 12、日 ≤ 31）。
- 不做区间/多日选择、密度热力图、键盘快捷键扩展（Tab/Enter 原生能力保持）。
- 不改缩略图网格、灯箱、下载、删除、分页等任何既有能力。

---

## 2. 后端改动

仅 `GET /api/timeline/images` 扩展第三种查询模式，树端点与缓存完全不动。

### 2.1 参数与校验（`api/routes/timeline.py`）

| 参数 | 规则 |
|---|---|
| `date=YYYY-MM-DD` | 现有单日模式，不变 |
| `month=YYYY-MM` | **新增**整月模式；正则 `^\d{4}-(0[1-9]\|1[0-2])$`，再经 `parse_month` 回环校验；路由层同时调用 `month_bounds` 验证日期可构造性，`0000-01` 等无法构造 `datetime` 的值同样 400（不泄漏为 500） |
| `unknown=1` | 现有未知模式，不变 |
| `page` | 默认 1，`ge=1`，每页 200，不变 |

`date` / `month` / `unknown` 三者**互斥**：恰好传一个，否则 400 `bad_request`；month 格式非法同样 400。

### 2.2 service 层（`services/timeline.py`）

- 新增 `parse_month(value: str) -> tuple[int, int]`：严格 `%Y-%m`，零填充回环校验，非法抛 `ValueError`（与 `parse_day` 同风格）。
- 新增 `month_bounds(value: str) -> tuple[int, int]`：月初零点与下月初零点的 Unix 秒。下月用 `datetime(y + (m // 12), (m % 12) + 1, 1)` 计算，12 月跨年正确；DST 靠 `datetime.timestamp()`，不做秒数硬加。
- `list_day_images` 重命名为 **`list_timeline_images`**（路由为唯一调用方，同步改名），新增 `month: str | None = None` 关键字参数；month 分支的 WHERE 为 `taken_at >= start AND taken_at < end`，排序仍为 `taken_at ASC, id ASC`，count 查询、JOIN、授权过滤、分页与 day 分支同构。
- 时间口径（本地时区分桶、`taken_at` 唯一来源、未知集合 mtime 倒序）全部沿用前序 spec §2，无变更。

### 2.3 后端测试

- `tests/test_timeline.py`：`parse_month` 合法/非法（未零填充、13 月、空串）；`month_bounds` 普通月、12 月跨年、DST 月（若构造得出）。
- `tests/test_routes_timeline.py`：month 模式整月计数与排序、月界排他性（下月初照片不入当月）、三参数互斥 400、非法 month 400、viewer 授权过滤在 month 模式同样生效、分页 total/page_size。

---

## 3. 前端状态模型

### 3.1 URL 即选择状态源（年/月/日/未知四类互斥 query）

三级选择器的完整选中态全部由 URL 承载，刷新、分享链接可完整恢复；四类 query 互斥，同时出现多个视为非法（以路由守卫归一，见 §3.2）。

| query | 上下文 | 反推选中态 | 网格 |
|---|---|---|---|
| `?year=2024` | 年视图 | 年仅 | 提示「请选择月份查看照片」，**不请求图片接口** |
| `?month=2024-03` | 月视图 | 年 + 月 | 整月照片 |
| `?date=2024-03-12` | 日视图 | 年 + 月 + 日 | 当日照片 |
| `?unknown=1` | 未知视图 | 三者均空 | 未知日期照片 |
| 无 query | 仅挂载瞬间存在 | — | `init()` 自动 replace 为最近一天的 date query |

- `year` 是纯前端参数（选年不展示图片，后端无感知）；`month`/`date`/`unknown` 才会触发图片接口。
- `?month=` 指向的月份在树中计数为 0（手改 URL 等）：网格显示「该月份没有照片」，**不静默改写 URL**（与现有 date 空态策略一致）。
- `?year=` 指向树中不存在的年份：月块固定渲染 12 个禁用月、日块隐藏，网格显示「请选择月份查看照片」，同样不改写 URL。
- 深链挂载、刷新、分享链接行为与现状一致；`image=` 灯箱 query 不变。

### 3.2 选择状态与块的显隐

- `selectedYear: number | null`、`selectedMonth: number | null`、`selectedDay: number | null`，全部由 query watcher 反推同步：year → 年仅；month → 年+月；date → 年+月+日；unknown → 三者均 null。
- 月块显示条件：选中了真实年份（year/month/date 任一 query）。日块显示条件：选中了年月（month/date query；月视图下日块也常驻，以承载外框选中态）。未知视图下两块均隐藏。
- 不再需要现有 `showMonths/showDays` 展开标志与点选 toggle 逻辑。
- 「无 query 自动定位最近一天」只在页面挂载的 `init()` 中发生一次；挂载之后点年写入的是 `?year=`，不会触发自动定位（现有 watcher 本就不含该逻辑，实现时保持此边界）。
- 点击行为：
  - 点年（年节点必有照片，无禁用态）：`router.push({ query: { year: String(y) } })` → 月/日清空，网格进入年视图提示，不发图片请求。
  - 点有照片的月：写 `?month=YYYY-MM`；月已选中时再点 = 清掉日选择（从 `?date=` 改写为同月份的 `?month=`），回到整月视图。
  - 点有照片的日：写 `?date=YYYY-MM-DD`。
  - 点未知日期：写 `?unknown=1`。
  - 禁用矩形为原生 `disabled` 按钮，不产生任何事件。
- 四类 query 互斥由点击导航天然保证（每次 push 都整体替换 query）；手改 URL 造成多参并存时，watcher 按 `date > month > year > unknown` 优先级取第一个识别，其余忽略，不报错、不改写。
- 切换 year/month/date/unknown 任一上下文时退出选择模式并清空选择集，规则沿用现有「上下文切换即清空」。

### 3.3 store（`stores/timeline.ts`）

- key 类型由 `DayKey` 改名为 **`TimelineKey`**：`"unknown" | "date:YYYY-MM-DD" | "month:YYYY-MM"`；`loadDay` 改名 `loadImages(key, page)`，month key 解析为 `month=` 查询参数，LRU 缓存、`invalidate`、`clearAll` 机制不变。
- 树的 TS 类型不变。

---

## 4. 组件设计

`components/timeline/` 下删除 `TimelineStrip.vue`，新增四个文件：

| 文件 | 职责 |
|---|---|
| `TimelinePill.vue` | 单个药丸：三态（默认/选中/禁用）、主标签、可选副标签（星期）、数量位（固定行高，无数量时渲染空占位） |
| `YearStrip.vue` | 年条带：横向滚动容器 + 药丸间箭头连线 |
| `MonthBlock.vue` | 月块：外框容器 + 1–12 月补齐 + flex-wrap |
| `DayBlock.vue` | 日块：外框容器 + 当月日历推算 + 周分组 + flex-wrap |

### 4.1 TimelinePill

- props：`label: string`、`sublabel?: string`（日矩形的星期汉字）、`count: number`（0 表示无照片 → 禁用态且不渲染数字）、`selected: boolean`、`ariaLabel: string`、`size: "wide" | "month" | "day"`。
- 根元素为原生 `<button>`；`count === 0` 时置 `disabled`。选中态 `aria-pressed="true"`。
- 显式 `aria-label`：年 `2024年，900 张`；月 `3月，150 张`，禁用时 `1月，无照片`；日 `12日，星期二，88 张`。可见文本与数量保持现状结构，aria-label 只负责朗读语序。

### 4.2 YearStrip

- 结构：`overflow-x-auto` 外壳（CSS 隐藏原生滚动条：`scrollbar-width:none` + `::-webkit-scrollbar{display:none}`，滚动能力与触屏横滑保留）+ 内层 `flex w-max items-center`；年药丸为 `size="wide"`，**连线只在相邻节点之间**渲染（N 个节点 N−1 条，1px 横线 + 末端 chevron，随内容横向滚动）；末位「未知日期」节点两侧均无连线。
- 左右边缘各一个圆形滚动按钮（绝对定位、半透明表面底 + 投影），按 `scrollLeft`/`scrollWidth`/`clientWidth` 实时显隐（1px 容差），点击滚动 80% 容器宽，`prefers-reduced-motion` 下瞬时滚动；尺寸变化由 ResizeObserver 跟踪。
- 「未知日期」节点：`variant="outline"` 描边药丸，位于末尾；`unknown_count === 0` 时不渲染。
- 选中项变化后的横向居中：沿用纯容器 `scrollLeft` 方案（限定本容器查询、绝不调用 `scrollIntoView`）。

### 4.3 MonthBlock

- 外层 `rounded-2xl border border-line` 容器；内部 `flex flex-wrap`，固定 12 个槽位。
- 组件内按 1–12 生成槽位，用 props 传入的年节点计数表查表，缺失即 count=0；月份标签竖排中文数字（一月……十二月），`size="month"`。
- 外框常态中性描边，无选中态变化。

### 4.4 DayBlock

- 外层同型外框容器；props 接收年、月与该月节点的日计数表。
- 组件内用 `new Date(year, month - 1, day)` 推算 1 日至月末及每日 `getDay()`（0=周日）；月末由 `new Date(year, month, 0).getDate()` 自然处理闰年。
- **固定 7 列星期网格**（2026-12-10 冒烟修订，替代原周分组 flex 方案）：容器 `grid grid-cols-7`，每个日药丸以 `gridColumnStart = ((getDay()+6) % 7) + 1` 落到周一开头的固定列（周一=1…周日=7），月初残周自然留空；换行后上下行始终按星期列对齐，解决可变宽周组换行后错位。
- 日药丸 `size="day"`：主标签为日期数字，副标签为星期汉字（日/一/二/三/四/五/六）；周末（getDay 0/6）副标签用强调蓝，工作日用 ink-muted；最小宽度 36px，配合 `minmax(0,1fr)` 网格列适配 360px 窄屏。
- `frameActive` prop（= 月视图：月已选、日未选）为真时，外框为柔蓝描边 + 淡蓝底：`border-primary/40 bg-primary/5 shadow-sm dark:bg-primary-soft/30`；日视图下外框回到中性 `border-line`。

---

## 5. 视觉规范（浅色/深色双主题，全部走现有 token）

| 元素 | 默认 | 选中 | 禁用（count=0） |
|---|---|---|---|
| 年/月/日药丸 | `bg-surface-2 text-ink-2`，`hover:bg-surface-3` | `bg-primary text-white` + `translateY(-3px)` + 投影 | 浅色 `bg-surface-4`、深色 `dark:bg-surface-3` + `text-ink-muted`，`cursor-not-allowed`（与默认态拉开明度） |
| 数量数字 | 位于圆角矩形**外下方**的无框文字（`.pill-count`，固定 16px 高占位），普通态 `text-ink-muted` | 选中态改 `text-primary font-medium`（已在蓝底之外，不用白字） | 不渲染数字，保留等高空位防行列错位；`aria-hidden` 避免与 aria-label 重复朗读 |
| 月/日块外框 | `border-line` | 日块在月视图下 `border-primary/40` + `bg-primary/5` + `shadow-sm`（深色 `dark:bg-primary-soft/30`） | — |
| 未知日期药丸 | 透明底 + `border border-line-strong`（描边分支与背景分支互斥，不堆叠 bg 工具类） | 同选中态 | 不渲染（count=0） |
| 连线/箭头 | `text-line-strong`，仅相邻节点间存在 | — | — |
| 年条带边缘滚动按钮 | 圆形半透明表面 + 投影，按可滚动方向显隐；原生滚动条隐藏 | — | — |

> 全局前提（2026-12-10 层叠修复）：base.css 的按钮透明背景重置必须以 `:where()` 降特异性，否则同特异性 (0,1,0) 的 `.bg-primary` 等工具类会因导入顺序被吃掉，选中态白字不可见；`base-css.spec.ts` 是该约束的回归守卫。
| 周末星期字 | `text-primary`（浅色）/ `text-primary-text`（深色） | 选中药丸内统一为白色 | 跟随禁用色 |

- 圆角：年药丸 `rounded-2xl`；月/日药丸 `rounded-xl`；外框 `rounded-2xl`。
- 触摸热区：所有药丸 min 44px（沿用 `min-h-11` 约定），日药丸宽度可窄但高度不缩。
- 过渡只动 `transform/background-color/box-shadow/border-color`；`:focus-visible` 沿用全局焦点环。
- `@media (prefers-reduced-motion: reduce)` 下上浮与颜色过渡降级为瞬时（与 `chart-hover` 同模式，新增一个共享钩子 class 或作用域规则）。
- 网格工具条上方新增上下文文案行：日视图 `2024年3月12日 · 共 88 张`、月视图 `2024年3月 · 共 150 张`、未知视图 `未知日期 · 共 N 张`；数字取分页响应 total，仅选年的年视图不渲染该行。

---

## 6. 边界状态

- 全部照片无日期：年条带仅「未知日期」；月/日块不渲染（沿用现状）。
- 可访问图库为空 / 无任何照片：整页空状态「暂无可浏览的照片」（沿用现状）。
- 树或图片加载失败：错误面板 + 重试，不残留半成品（沿用现状）。
- 选年未选月（`?year=`）：月块显示、日块隐藏，网格区「请选择月份查看照片」，不发图片请求。
- `?year=` 指向树中不存在的年份：12 个月全部禁用，URL 不改写。
- `?month=` / `?date=` 指向零照片月份或日期：对应网格空状态文案，URL 不改写。
- 换月/换日加载期间保留旧网格（现有防抖策略不变）；日块行数随月长度自然变化属预期。

---

## 7. 前端测试计划（vitest）

1. 删除 `timeline-strip.spec.ts`；新增：
   - `timeline-pill.spec.ts`：三态 class/属性、disabled 不发 click、aria-pressed、数量位空占位、aria-label 语序。
   - `year-strip.spec.ts`：不换行与横向滚动 class、未知节点描边与 count=0 不渲染、选中 scrollLeft 居中且不调 scrollIntoView（迁移现断言）。
   - `month-block.spec.ts`：固定 12 槽位、零照片月禁用、选中月 aria-pressed、select emit。
   - `day-block.spec.ts`：月末天数（含闰年 2 月）、周一切组与残周、周末副标签色 class、`frameActive` 外框 class、禁用日不可点。
2. 重写 `timeline-view.spec.ts` 交互部分（网格/灯箱/选择模式/分页等既有用例保留并适配新组件）：
   - 无 query 默认最近一天；点年写 `?year=` 且不请求图片接口、显示年视图提示，月块显示、日块隐藏。
   - 点月写 month query 展示整月；再点已选月从日视图回月视图；点日写 date query。
   - 零照片月/日渲染为 disabled 且点击无 emit、无导航。
   - year/month/date/unknown 四类互斥导航与上下文切换清空选择集；手改 URL 多参并存时按优先级归一。
   - `?year=` 深链反选年（含不存在年份：12 月全禁用）；`?month=` 深链反选年/月、日块外框选中态；零照片 month/year query 的空状态不改 URL。
3. `timeline-store.spec.ts`：month key 的参数拼装、三类 key 缓存隔离、LRU/invalidate 不变。
4. 全量前端测试 + 后端 pytest 必须全绿；真实库冒烟（10 万行主库）验证 month 查询响应与默认定位。

---

## 8. 实施顺序概要（详细计划由 writing-plans 产出）

1. 后端：`parse_month`/`month_bounds`/service 改名与 month 分支 → 路由互斥校验 → 后端测试。
2. 前端 store：TimelineKey 与 loadImages 改造 + 测试。
3. 组件：TimelinePill → YearStrip → MonthBlock → DayBlock 及各自 spec。
4. TimelineView 重写编排与 query 模型、删旧组件，重写视图 spec。
5. 全量测试与真实库冒烟。
