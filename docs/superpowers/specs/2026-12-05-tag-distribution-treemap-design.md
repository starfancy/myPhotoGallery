# 概览页标签分布改造：降序条形图 + 组成矩形树图（treemap）

日期：2026-12-05
落点页面：`/admin/overview`（`frontend/src/views/AdminOverview.vue` → `TagStatsPanel`），仅 admin 可见
数据接口：`GET /api/tags/stats`（契约不变，后端零改动）

---

## 实施期变更（相对原设计，均已实现）

1. **2026-12-06（commit 601cf49）默认视图改为条形图**：tab 顺序调整为「条形图 / 组成图」，条形图置前且默认选中（原为默认组成图）。
2. **2026-12-06（commit 0646815）布局算法由 squarified 改为纵向 strip treemap**：真实库（2,923 张/9 类）实测，squarify 在宽容器（1100×288）中让 6 个小类各自成细竖列，最差宽高比 127:1、最小类仅 2px 宽。纵向 strip 严格按名次列向流动（列左→右、列内上→下），同数据下最差 9.5:1、平均 4.5:1，且天然满足「第 N+1 块排在第 N 块下方/后续跟随」的阅读预期；二级浮层（672×320）同步受益（自然风光 10 个二级类最差 87.8:1→4.6:1）。全量 9 类×两种容器对比仅「交通工具」3 项小数据集轻微退步（1.9:1→5.3:1，仍可读）。接口签名与百分比坐标约定不变，详见 §3.1。
3. **2026-12-06 单元格文字改为三级列字号 + 高度阈值显隐**：替代原统一 `text-xs` 与面积阈值规则，详见 §3.2。

---

## 1. 目标与范围

管理概览页「标签分布」面板两项改造：

1. **条形图按数量从上到下降序排列**（现状一级按后端 HIERARCHY 固定顺序输出，不反映数量）。
2. **新增组成矩形树图**：一级标签按计数占比铺成面积矩形（参考用户提供的股市板块 treemap 截图）；点击某个一级矩形后，**上浮模态层**展示该一级下二级标签的 treemap 分布。

面板顶部用分段控件在「条形图 / 组成图」两个视图间切换（实施期调整为条形图置前且默认选中，见文首变更记录），两种视图同源一份数据。

### 关键决策（用户已确认）

- 上浮层内二级标签**也用矩形树图**（不用条形图、不做树图+条形混合）。
- 两个视图以 **Tab 分段切换**（实施期改为默认条形图），不上下堆叠（避免概览页高度翻倍）。
- **不引入图表库**：手写 treemap 布局纯 TS 函数（实施期由 squarify 改为纵向 strip，见文首）+ HTML div 渲染，与现有 HBarChart / DonutChart / MonthChart 的零依赖手写图表路线一致。
- **后端零改动**：`/api/tags/stats` 已返回一级 `count` 与其下二级计数（二级本就按计数降序）；一级降序在前端做，避免影响浏览页 `SceneFilter` 下拉依赖的 HIERARCHY 顺序。
- 配色按**类名固定映射**（不按当前排名轮换），保证同一标签跨视图、跨访问颜色稳定。
- 条形图视图的行可点击，打开与树图视图**同一个**二级上浮层；现有 +/− 行内展开二级的交互移除。

### 明确不做（YAGNI）

- 不做点击跳转到该标签的照片列表/筛选联动。
- 不做三级下钻（分类体系只有两级，二级层是叶子，不可再点）。
- 不改 `/api/tags/stats` 的响应结构与排序，不新增接口。
- 不做 treemap 的动画切换/布局过渡（首版静态布局 + 悬停反馈）。
- 不改造浏览页 `SceneFilter`（它继续消费同一接口的原始顺序）。
- 不做触摸长按等手势特化（移动端普通点击即可，button 元素天然支持）。

---

## 2. 数据口径

接口响应（现状，不变）：

```json
{
  "majors": [
    { "name": "自然风光", "count": 1240,
      "minors": [{ "name": "山景", "count": 420 }, ...] },
    ...
  ]
}
```

- 面板挂载时请求一次（沿用现状，无轮询）。
- 在面板内产出 `sortedMajors`：对 `majors` 做**非降序拷贝**，排序键 `count` 降序，并列时按 `name`  locale 比较保证稳定；原数组不修改（SceneFilter 不共用此组件，无外部影响，仅保持数据纯净）。
- `minors` 已由后端按 count 降序返回，前端不重排（空字符串 minor 理论上不存在——闭集弃权落 NULL 已被 `scene_major IS NOT NULL` 过滤，仍在渲染层对空名做兜底显示「未细分」）。
- 总数 = 各一级 count 之和，沿用标题处「共 N 张已打标」。

---

## 3. 组件设计

### 3.1 `utils/treemap.ts`（新增，纯函数 + 单测）

```ts
export interface TreemapInput { name: string; count: number }
export interface TreemapRect extends TreemapInput {
  x: number; y: number; w: number; h: number  // 均为 0..100 的百分比坐标
}
export function verticalStrip(items: TreemapInput[], w = 100, h = 100): TreemapRect[]
```

- 实现 **纵向 strip treemap**（Bederson/Shneiderman/Wattenberg strip 算法的纵向版；替换原设计的 squarified，理由见文首「实施期变更」）：列从左到右排布、列内自上而下严格按输入顺序堆叠；每列宽度由「加入下一项是否改善列内最差宽高比」决定，持平也吞并以减少列数。
- 固定以 100×100 虚拟容器计算，输出坐标直接作为 CSS `left/top/width/height` 百分比，组件无需知道像素尺寸，天然响应式。
- 约定：
  - 过滤 `count <= 0` 的项；输入为空 → 返回 `[]`；单项 → 整块铺满。
  - 输入项需已按 count 降序（调用方保证；函数内不再排序，保持纯布局职责）。
  - 浮点收尾：列内最后一块吃满剩余高度、全局最后一块贴齐容器右缘，避免接缝与溢出（误差吸收在末项）。
- 纯函数无 DOM 依赖，可在 vitest（jsdom 或 node 环境）直接测。

### 3.2 `components/charts/TagTreemap.vue`（新增，展示型）

Props：

```ts
{ items: (TreemapInput & { color: string })[], total: number, selectable: boolean }
```

- 容器 `relative w-full`，固定高度（一级视图 `h-72`，模态内二级视图 `h-80`，小屏不改比例只缩宽度）。
- 每个矩形是绝对定位的原生 `<button>`（`selectable=false` 时用 `<div>`，二级叶子层不可点），间距用 2px 内描边/`inset` 留白模拟截图中的黑色缝隙，底色取 `color`。
- 矩形内文字：名称 + 计数，**不做测量自适应**，采用两条确定性规则（jsdom 无布局，全部基于百分比坐标）：
  - **字号按列分三级**：由 `verticalStrip` 同列 x 相同推导出列排名，第 1 列名称 `text-base`/计数 `text-sm`，第 2 列 `text-sm`/`text-xs`，第 3 列及以后 `text-xs`/`text-[10px]`（排名超出三级后钳制在最小档）。
  - **显隐阈值**：高度 `h < 8%`（h-72 容器约 23px）的扁块不渲染文字；宽度 `w < 4%` 的细条即使够高也放不下，一并隐藏。隐藏块的名称与数值仍由悬停 tooltip 与 sr-only 数据表完整传达。
- 悬停：复用现有 HBarChart 的交互语言——悬停块保持全色、其余块 `opacity-30`；`ChartTooltip` 跟随鼠标显示「名称 / N 张 / 占比 X%」。
- 点击或键盘 Enter/Space（button 原生）触发 `select(name)` 事件。
- 无障碍：容器在非交互（叶子层）时 `role="img"`、可点击（selectable）时 `role="group"` + 汇总 `aria-label`（避免可聚焦 button 被 img 的 presentational 子代语义压平）；同级附 sr-only 数据表（名称/张数/占比），写法对齐 HBarChart/DonutChart。键盘 Enter/Space 由原生 button 激活行为保证。

### 3.3 `components/charts/TagDrilldownModal.vue`（新增，上浮层）

Props：`{ major: MajorGroup | null, color: string }`，`major === null` 时不渲染。

- 结构沿用 `DirectoryChooser.vue` 的成熟模式：`fixed inset-0 z-50` 半透明遮罩（点击遮罩自身关闭，`@click.self`）+ 居中 `role="dialog" aria-modal="true"` 卡片，`max-w-2xl`、小屏 1rem 边距。
- 头部：`{一级名} · {count.toLocaleString()} 张` + 右上角 ✕ 关闭钮（`aria-label="关闭"`）。
- 内容：该一级的 minors 经 `verticalStrip` 渲染为 `<TagTreemap :selectable="false">`。
- 二级配色：取父级主色的**透明度阶梯**——按 minors 降序名次应用 alpha `1.0 / 0.82 / 0.66 / 0.52 / 0.42 / ...`（下限 0.32，之后保持），同色系深浅表达量级，且与主图父块颜色同源。颜色用 `rgb(var(--color-chart-N) / alpha)` 形式，明暗主题自动适配。
- 键盘与焦点：直接复用现有组合式函数 `composables/useDialogFocus.ts`（DirectoryChooser 同款，已含进入聚焦首个可聚焦元素、Esc 关闭、Tab 面板内循环、关闭后焦点还原触发器、卸载清理），不手写监听。`open = computed(() => props.major !== null)`，`onClose` 调父组件置 null。
- 浮层内二级块的悬停 tooltip 复用 `ChartTooltip`：它 Teleport 到 body 且为 `z-50`，与遮罩同层；teleport 节点挂载在 `#app` 之后，同 z-index 下后入 DOM 者在上，tooltip 可正常盖在浮层之上（实现时验证一次，若被压住则把浮层遮罩降为 z-40、卡片 z-50，不动共享 tooltip）。

### 3.4 `components/charts/TagStatsPanel.vue`（重写）

保留：数据加载（`/api/tags/stats`，挂载一次）、加载态、空态文案（`暂无已打标图片...`）、标题与总数。

新增/变更：

- 标题行右侧放分段控件：两个按钮「组成图」「条形图」，`role="tablist"`/`role="tab"` + `aria-selected`（样式照搬 AdminGalleryList），默认 `treemap`。
- `sortedMajors` 计算属性（见 §2），两个视图共用。
- 组成图视图：`<TagTreemap :selectable="true" @select="openDrill">`。
- 条形图视图：改用共享组件 `<HBarChart>`（替换自制横条），传降序后的一级 items 与总数；HBarChart 新增可选 select 能力（见 §3.5），行点击同样 `openDrill`。
- `openDrill(name)`：记录触发元素，设置 `drillMajor` 与该类颜色，渲染 `<TagDrilldownModal>`；关闭置 null。
- 视图切换状态是组件本地 ref，不需要持久化。

### 3.5 `components/charts/HBarChart.vue`（小改，向后兼容）

- 新增可选 prop `selectable?: boolean` 与 emit `(e: "select", name: string)`。
- `selectable` 为真时，行从 `<li>` 改为可聚焦的 `<li>` + 内部 button 或直接 button 行（保持现有 DOM 结构与 class，测试用的 `data-testid="bar-fill"` 保留），加 `cursor-pointer` 与悬停按压反馈；为假时行为与现状完全一致（AnalyticsPanel 两个用法不受影响）。容器角色同样动态化：selectable 时 `role="group"`，否则保持 `role="img"`（与 TagTreemap 的 ARIA 处理一致）。

---

## 4. 配色方案

现有主题变量 `--color-chart-1..6`（base.css 已备明暗两套）。一级固定 9 类，映射表按 **HIERARCHY 类名**写死在面板：

| 一级类 | 颜色 |
|---|---|
| 自然风光 | chart-1（蓝） |
| 植物花卉 | chart-2（绿） |
| 城市建筑 | chart-3（琥珀） |
| 人物 | chart-4（紫） |
| 室内家居 | chart-5（青） |
| 食物 | chart-6（红灰） |
| 宠物动物 | chart-1 @ 75% alpha |
| 交通工具 | chart-2 @ 75% alpha |
| 文档截图 | chart-3 @ 75% alpha |

- 后端返回未知名（HIERARCHY 之外的新类）：按出现下标对 6 色调色板循环取色兜底。
- 取色统一走 `rgb(var(--color-chart-N))` / `rgb(var(--color-chart-N) / alpha)` 字符串，与 AnalyticsPanel 的 `cssVar()` 工具写法一致。
- 二级块只在父色上做 alpha 阶梯，不引入新色相。

---

## 5. 交互与无障碍汇总

- 视图切换：沿用 AdminGalleryList 的标签页模式（`role="tablist"` + `role="tab"` + `aria-selected`，同款 `bg-surface-2` 分段容器样式），键盘可达。
- 一级矩形：button 元素，aria-label 模板 `「{name}，{count} 张，占比 {pct}%，点击查看二级分布」`；Enter/Space 开浮层。
- 浮层：`role="dialog" aria-modal` + `aria-labelledby` 标题；Esc / ✕ / 点遮罩三种关闭路径；焦点进入与还原（§3.3）。
- 两个 treemap 各配 sr-only 数据表；现有 HBarChart/DonutChart 已有的模式照抄。
- 悬停压暗、tooltip 跟随鼠标的行为与「拍摄数据分析」面板保持一致。

---

## 6. 边界情况

| 情况 | 处理 |
|---|---|
| 未打标（majors 为空） | 现有空态文案与样式保留，不渲染分段控件 |
| 加载中 / 请求失败 | 沿用现有 loading 文案；失败静默置空数组 → 落空态 |
| 只有 1 个一级类 | 单矩形铺满；点击仍可打开二级浮层 |
| 某类无二级（minors 空） | 浮层内显示「该分类暂无二级细分数据」（防御性，正常数据不会出现） |
| 二级只有 1 项 | 单矩形铺满浮层 |
| 极小矩形 | 高度 <8% 或宽度 <4% 时不显示内部文字，靠 tooltip + sr-only 表传达 |
| minor 名为空字符串 | 显示为「未细分」 |
| 窗口缩放 | 百分比布局自动重排，无 JS 监听 |
| 浮层打开时切换路由 | 组件卸载即销毁，v-if 保证无残留遮罩 |

---

## 7. 测试计划（vitest + @vue/test-utils，沿用 mock fetch 模式）

**新增 `frontend/src/tests/treemap.spec.ts`（项目测试统一平铺在 `src/tests/`，命名参照 `chart-hbar.spec.ts`）**
- 空输入 → `[]`；单项 → 铺满 0,0,100,100；全零计数 → `[]`。
- 两项面积比例与计数比例一致（容差 1%）。
- 所有矩形在 0..100 边界内、互不重叠（两两交集面积 ≈ 0，留 1e-6 浮点容差）。
- 铺不满的接缝由最后一项吸收：最右/最下边界等于 100。
- 顺序不被函数改变（降序输入 → 输出同名次序）。

**新增 `frontend/src/tests/tag-stats-panel.spec.ts`**
- mock `/api/tags/stats` 返回乱序 majors → 断言两个视图均按 count 降序渲染。
- 默认显示组成图；点「条形图」分段后显示 HBarChart 行、树图隐藏；`aria-pressed` 正确。
- 点一级矩形 → 浮层出现，标题含一级名与总数，内部渲染该类全部二级块；Esc 关闭、✕ 关闭、点遮罩关闭各一条用例；关闭后焦点回到触发元素。
- 条形图视图点行 → 同一浮层打开。
- 空 majors → 空态文案，无分段控件。
- 加载态文案存在。

**回归**
- `admin-overview.spec.ts`、`scene-folder-filter.spec.ts` 现有用例保持全绿（接口 mock 契约不变；HBarChart 的 selectable 默认 false，AnalyticsPanel 行为不变）。
- `vue-tsc --noEmit` 与 `npm run test` 全量通过作为完成门槛。

---

## 8. 涉及文件清单

| 文件 | 动作 |
|---|---|
| `frontend/src/utils/treemap.ts` | 新增纵向 strip 纯函数（原 squarify 已被替换） |
| `frontend/src/components/charts/tagStats.ts` | 新增：共享类型（MajorGroup 等）+ 固定配色映射与 alpha 阶梯工具 |
| `frontend/src/components/charts/TagTreemap.vue` | 新增 |
| `frontend/src/components/charts/TagDrilldownModal.vue` | 新增 |
| `frontend/src/components/charts/TagStatsPanel.vue` | 重写（保留数据加载与空态） |
| `frontend/src/components/charts/HBarChart.vue` | 小改：可选 selectable/select |
| `frontend/src/tests/treemap.spec.ts` | 新增：纵向 strip 纯函数测试（几何不变量 + 列分组/流向） |
| `frontend/src/tests/tag-stats-colors.spec.ts` | 新增：配色映射纯函数测试 |
| `frontend/src/tests/tag-treemap.spec.ts` | 新增：树图组件测试 |
| `frontend/src/tests/tag-drilldown-modal.spec.ts` | 新增：上浮层测试 |
| `frontend/src/tests/tag-stats-panel.spec.ts` | 新增：面板/视图切换/联动测试 |
| 后端 | **无改动** |
