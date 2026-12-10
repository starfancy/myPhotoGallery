# Task 2 报告：月/日块同行布局与视图测试适配

分支：`feat/timeline`　基线：`a6b9e85`（Task 1）　提交：`795b29a`

## 变更文件（仅 brief 指定的两个）

1. `frontend/src/tests/timeline-view.spec.ts`
   - 用例「点日写 date query；零照片日禁用不可点」整体替换为「…（经展开浮层）」：先断言折叠态无 `#day-popover`，点 `[aria-label="展开完整日历"]` 展开，在浮层按钮（`#day-popover button[aria-pressed]`）中按 aria-label 前缀定位 1 日（断言 disabled）与 12 日（点击），断言写 `date=2024-03-12`、清 `month`，且选中后浮层自动折叠。
   - 「无 query 默认最近一天…」末尾追加同行布局断言：不存在同时包含 MonthBlock 与 DayBlock 的单个 section；MonthBlock 元素最近的 `div.flex.flex-wrap` 祖先存在且包含 DayBlock 元素。
2. `frontend/src/views/TimelineView.vue`（仅模板 26–37 行区段，脚本零改动）
   - 原两个独立 `<section>`（按月 / 按日）替换为一个 `<div v-if="selectedYear !== null" class="mb-3 flex flex-wrap gap-3">` 容器：
     - 月 section：`class="min-w-[16rem] flex-1"`；
     - 日 section：`v-if="selectedMonth !== null"`，`class="w-[20rem] max-w-full"`。
   - DayBlock 的 props/emits 调用参数完全未变。

## TDD 证据

- RED（改测试后、改模板前）：`pnpm test src/tests/timeline-view.spec.ts` → 17 用例中 1 failed / 16 passed。
  - 失败点：`无 query 默认最近一天…` 中 `expect(monthSection).not.toBeNull()`（`expected null not to be null`，timeline-view.spec.ts:128），即 flex-wrap 容器尚不存在。
  - 说明：新浮层用例在 RED 阶段即通过——Task 1 的 DayBlock 已实现浮层展开/自动折叠，该用例替代的是 Task 1 遗留的、耦合旧 31 格 DOM 的失败用例；真正驱动本任务模板改动的是布局断言。
- GREEN（改模板后）：同一命令 → 17/17 passed（含 NaN 回归、月视图柔蓝外框、年视图日块隐藏、未知态月/日块隐藏等既有用例）。

## 全量门禁

- `pnpm test`（frontend/）：Test Files **74 passed (74)**，Tests **530 passed (530)**，耗时约 45.5s。文件数与 brief 预期一致（74），用例数 530（原 526 + Task 1 day-block 新增用例后的水平）。
- `pnpm build`：脚本为 `vue-tsc --noEmit && vite build`，vue-tsc 零类型错误，vite 构建成功（`✓ built in 2.72s`，产出含 `TimelineView-DQz_pClH.js`）。

## 自检（v-if / 逻辑边界）

- 月块显隐：外层 flex 容器 `v-if="selectedYear !== null"`，与旧月 section 条件等价。
- 日块显隐：内层 section `v-if="selectedMonth !== null"`，嵌套于外层之内，等价于旧条件 `selectedYear !== null && selectedMonth !== null`。
- unknown 上下文：selectedYear 为 null，整个容器不渲染，月/日块同时隐藏（既有「未知日期」用例通过佐证）。
- 年视图（有 year 无 month）：仅月 section 渲染、日 section 不渲染（既有用例通过佐证）。
- 未触碰任何 query 解析、store、路由逻辑；TimelineView `<script setup>` 无改动；DayBlock/MonthBlock 组件未改。

## 关注点（Concerns）

- 无阻塞项。视觉类条目（浮层投影/z-index 遮挡、360px 窄屏换行无横向滚动、reduced-motion）属 jsdom 不可测项，按 brief 约定留待真机冒烟。
- 本地提交，未 push（遵照约定）。

## Final fix wave

全特性评审 1 Important + 4 Minor 的终审修复，全部落在 `frontend/src/components/timeline/DayBlock.vue` 与 `frontend/src/tests/day-block.spec.ts` 两个文件。

### 变更明细

1. **Fix 1（Important）reduced-motion 选择器失配**：scoped style 中原选择器 `.day-popover svg` 匹配不到任何元素（唯一过渡动画是 `.day-frame` 内切换按钮的 chevron svg，浮层本身为 v-if 瞬时显隐、无过渡）。整段替换为 `.day-frame, svg { transition: none; }`。
2. **Fix 2（Minor a11y）选日后焦点丢失**：`onPopoverSelect` 在 `expanded.value = false` 后追加 `toggleEl.value?.focus()`，与 Esc 关闭路径同一回焦模式，避免按钮被 v-if 移除后焦点掉到 body。
3. **Fix 3（Minor 死代码）删除 weekdayColumn**：移除 `DayCell.weekdayColumn` 接口字段及 `makeCell` 中的赋值/注释；全仓 grep 确认无其他消费者，日期计算零改动。
4. **Fix 4（Minor 测试缺口）邻月防泄漏守卫**：新增 2 个用例（见下），以 2024-09（首日周日，lead 8/26–8/31、tail 10/1–10/6）为夹具，同时钉住 `cellCount` 的 inMonth 守卫与 selected 的 inMonth 守卫。
5. **Fix 5（Minor 回归缺口）闰年与跨年**：新增 2 个用例（见下）。
6. **Fix 6（Minor 回归缺口）二次点击收起 + 选日回焦断言**：既有用例「展开：浮层显示整月…」末尾追加二次点击断言；既有用例「浮层内点当月有照片日…」改名并追加 `vi.spyOn(el, "focus")` 断言（同 Esc 用例模式，jsdom 断连节点真实 focus 为空操作）。

### 新增/改写测试名（day-block.spec.ts，原 9 个 → 现 13 个）

- 改写：`浮层内点当月有照片日：emit 并自动折叠，焦点回到展开按钮`（追加 focus spy 断言）
- 改写：`展开：浮层显示整月（含前后邻月格、共 7 的倍数格），aria-expanded 翻转`（追加二次点击收起、aria-expanded 回 false）
- 新增：`邻月防泄漏：上月 lead 格不吃当月同号 counts/selected，当月格正常选中显数`
  - 8/26 lead 格 aria-label 前缀「8月26日」且含「上月」：disabled 且 aria-pressed="false"（即便 selectedDay=26、counts[26]=5）
  - 当月 9/26 格 aria-label 前缀「26日」且含「星期」：aria-pressed="true"，文本含计数 5
- 新增：`折叠行（含 9/1 的周）：上月 8/26 邻月格禁用，同号 counts 不泄漏`
  - 说明：含 9/1 的折叠周要求锚点为 1 号，故该挂载用 selectedDay=null（year/month/counts 与上一用例相同）；selectedDay=26 时锚点周为 9/23–9/29，不含 9/1
- 新增：`整月格数：闰二月（2024）与平二月（2023）均补齐为 35 格`（2024-02：lead 3+29+tail 3；2023-02：lead 2+28+tail 5）
- 新增：`跨年折叠行：2025-01 首周含上年 12 月邻月格且禁用`（2025-01-01 周三，首周 2024-12-30 起；邻月格 aria-label 同时含「上月」「12月」且 disabled）

### 验证命令与输出摘录

1. `pnpm test src/tests/day-block.spec.ts`（frontend/）：
   `Test Files 1 passed (1)` / `Tests 13 passed (13)`，Duration 1.64s。
2. `pnpm test`（全量）：
   `Test Files 74 passed (74)` / `Tests 534 passed (534)`，Duration 36.70s（修复前 530，净增 4 个新用例）。
3. `pnpm build`（`vue-tsc --noEmit && vite build`）：vue-tsc 零类型错误，vite 构建成功 `✓ built in 4.04s`（产出含 `TimelineView-1WIlRGuG.js`）。

### 范围说明

- 工作区另有 `docs/superpowers/specs/2026-12-10-timeline-day-collapse-design.md` 的未提交改动，非本 wave 产生、超出 brief 范围，未纳入本次提交，保持原状未动。
- 本地提交，未 push（遵照约定）。
