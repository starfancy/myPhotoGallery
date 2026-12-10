# 日块折叠/展开浮层设计（时间线第三轮迭代）

日期：2026-12-10
落点组件：`frontend/src/components/timeline/DayBlock.vue`、`frontend/src/views/TimelineView.vue`
前序文档：`2026-12-10-timeline-redesign-design.md`（本文 §3 取代其 §4.4 DayBlock 与 §4.3 中月/日块上下堆叠布局）

---

## 1. 目标与范围

整月 7 列网格常驻外框占用纵向空间过大。改为：

1. 月块与日块**同行排列**，行宽不够时日块整体换行到下一行。
2. 日块分**折叠/展开**两态，默认折叠，带展开按钮；展开为向下浮动的浮层，不推开页面内容。
3. 折叠态只显示一周：有选中日显示含该日的周，无选中日显示含 1 号的第一周。
4. 残周空位用**邻月日期暗色填充、不可选中**；折叠与展开均保持固定 7 列星期对齐。
5. 展开后显示整月日历；点浮层内任一当月日期即选中并自动折叠。

### 明确不做（YAGNI）

- 不做月份翻页按钮（切月仍走月块）；不做周/月模式记忆持久化（折叠是恒定默认态）。
- 不改 query 模型、store、后端；不改月块与年条带。
- 浮层不做虚拟滚动（最多 6 行 × 7 列 42 格）。

---

## 2. TimelineView 布局

- 月、日两个 `<section>` 包进一个 `flex flex-wrap gap-3` 容器：
  - 月块 section：`min-w-[16rem] flex-1`，宽度富余时占剩余空间。
  - 日块 section：`w-[20rem] max-w-full`（折叠态固有宽度），容器放不下时 flex-wrap 整体落到下一行，此时 `max-w-full` 允许占满整行。
- 「按月」「按日」小标题、`v-if` 显隐条件（选中年才出月块、选中年月才出日块、未知态两块隐藏）全部不变。

## 3. DayBlock 组件设计

### 3.1 数据模型（组件内纯函数，便于测试）

```ts
interface DayCell {
  date: Date          // 真实日期，邻月格也用真实 Date 自然跨月/跨年
  day: number         // 日期数字（1-31）
  weekday: number     // getDay()，0=周日 … 6=周六
  weekdayColumn: number  // ((weekday + 6) % 7) + 1，周一=1 … 周日=7
  weekLabel: string   // 日/一/…/六
  inMonth: boolean    // false = 邻月填充格
}
```

- `weekCells`（折叠行，固定 7 格）：
  - 锚点日 = `selectedDay ?? 1`；该日 `weekday` 对应周一偏移 `offset = (getDay + 6) % 7`；
  - 周一日期 = `new Date(year, month - 1, anchor - offset)`，连续取 7 天；
  - `inMonth = 日期的 y/m 与 props 相等`。
- `monthCells`（浮层整月，7 的倍数格）：
  - 前置格数 = 1 号的 `offset`，从上月最后一天倒推填；
  - 当月 1..月末（月末仍用 `new Date(y, m, 0).getDate()`）；
  - 末尾补齐到 7 的倍数，放下月日期；同样逐格标 `inMonth`。

### 3.2 折叠态（默认）

- 本地 `expanded = ref(false)`；外框内为 `flex items-center gap-2`：
  - 左侧 `grid flex-1 grid-cols-7 gap-1.5` 渲染 `weekCells`；
  - 右侧展开按钮：44px 正方形、`rounded-xl border border-line bg-surface-2`，chevron-down SVG，`:aria-expanded="expanded"`、`aria-controls` 指向浮层 id、`aria-label="展开完整日历"`。
- 日药丸宽度收窄：TimelinePill `size="day"` 的 `min-w` 由 36px 改 **32px（min-w-8）**；网格列 `minmax(0,1fr)` 均分，药丸 `w-full` 填满列宽。
- 格点规则：
  - 当月且有照片（count>0）：正常药丸，点击 emit `select(day)`，**折叠行内直接选中、不改变折叠态**；
  - 当月零照片：count=0 原生 disabled；
  - 邻月格：count=0 原生 disabled + 暗色（复用禁用态配色，不新增 variant），aria-label 形如 `11月30日，上月日期，不可选` / `4月1日，下月日期，不可选`。
- 月视图柔蓝外框（`border-primary/40 bg-primary/5 shadow-sm dark:bg-primary-soft/30`）保留在折叠外框上。

### 3.3 展开浮层

- 外框外层包 `relative` 容器；浮层 `v-if="expanded"`，`absolute top-full mt-2 left-0 z-20 w-[20rem] max-w-[calc(100vw-2rem)]`，`rounded-2xl border border-line bg-surface p-3 shadow-lg`。
- 内容为 `monthCells` 的 `grid grid-cols-7 gap-1.5`，列偏移仍由每格 `weekdayColumn` 驱动（前置邻月格天然占满第一行）。
- 展开按钮 chevron 随态翻转（down → up），aria-label 在「展开/收起完整日历」间切换。
- 点击浮层内**当月**有照片日：emit `select(day)` 并置 `expanded=false`；邻月格与零照片日 disabled 不产生事件。
- 关闭通道（全部实现）：
  1. 浮层内选日（见上）；
  2. 再点展开按钮 toggle；
  3. 浮层外部点击：`document` click 监听，`!root.contains(target)` 时关闭（`onMounted` 注册、`onBeforeUnmount` 清理）；
  4. Esc 键：`document` keydown 监听，关闭后把焦点还给展开按钮；
  5. props `year/month` 变化：watcher 自动 `expanded=false`，防止浮层指向过期月份。

### 3.4 props/emits 接口

不变：`{ year, month, counts, selectedDay, frameActive, ariaLabel }` 与 `select(day: number)`。折叠/展开纯组件内部状态，不进 URL（刷新后回到默认折叠符合预期）。

## 4. 视觉规范（沿用现有 token，不新增颜色）

| 元素 | 样式 |
|---|---|
| 折叠外框 | 常态 `border-line`；月视图 `border-primary/40 bg-primary/5 shadow-sm dark:bg-primary-soft/30` |
| 浮层 | `bg-surface` 实底 + `border-line` + `shadow-lg`，与外框同圆角 |
| 邻月格 | 复用零照片禁用态（浅 `bg-surface-4` / 深 `dark:bg-surface-3`，`text-ink-muted`） |
| 展开按钮 | `border-line bg-surface-2 hover:bg-surface-3`，chevron 用 `text-ink-2` |
| 过渡 | 浮层 v-if 瞬时显隐（不做进场动画，避免 Transition 复杂度与焦点竞态）；仅展开按钮 chevron 有 150ms 旋转过渡，`prefers-reduced-motion: reduce` 下该过渡降级为 none |

## 5. 边界状态

- 选中日所在周跨月（如 4 月 1 日是周一，选中 3 月 31 日）：折叠行正确包含 4 月邻月格且禁用。
- 月视图（无选中日）：锚点为 1 号，折叠行恒为第一周；外框柔蓝态保留。
- 2 月平/闰年、12 月跨年邻月格：Date 自然溢出处理，零照片/邻月均 disabled。
- 浮层打开时网格数据（counts）随 props 更新不关闭浮层；仅年月切换强制关闭。
- 窄屏（360px）：折叠行 7×32px + 间距 + 展开按钮约 280px，不产生页面横向滚动（真机冒烟确认）。

## 6. 测试计划（vitest，重写 day-block.spec.ts）

1. 默认折叠：仅 7 个日药丸 + 展开按钮，浮层 DOM 不存在；展开按钮 `aria-expanded=false`。
2. 周选择：无选中日渲染含 1 号的周；选中 2024-03-12（周二）时折叠行为 3/11–3/17。
3. 邻月格：残周位置渲染邻月日期、`disabled`、带禁用色 class、aria-label 含「上月/下月」；点击无 emit。
4. 展开/折叠：点按钮浮层出现且 `aria-expanded=true`、含当月全部日期与前后邻月格；再点收起。
5. 浮层选日：点当月有照片日 → emit 正确日期且浮层消失（折叠）。
6. 关闭通道：Esc 关闭且焦点回到按钮；容器外部点击关闭；改 month prop 自动关闭。
7. 折叠行直接点选当月有照片日：emit 且保持折叠。
8. TimelineView  spec：月/日 section 同处一个 flex-wrap 容器；既有月视图/日视图导航用例适配新结构。

视觉项（浮层投影、浮层 z-index 遮挡、窄屏无横向滚动、reduced-motion）列入真机冒烟，jsdom 不覆盖。
