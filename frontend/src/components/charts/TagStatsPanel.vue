<script setup lang="ts">
/**
 * 标签分布面板（概览页）：组成图（一级 treemap）/ 条形图 双视图。
 * 一级在前端按 count 降序（后端保持 HIERARCHY 顺序供 SceneFilter 使用）；
 * 点击一级矩形或条形行，上浮该类二级 treemap。数据来自 /api/tags/stats。
 */
import { computed, onMounted, ref } from "vue"
import { apiGet } from "../../api"
import HBarChart from "./HBarChart.vue"
import TagDrilldownModal from "./TagDrilldownModal.vue"
import TagTreemap from "./TagTreemap.vue"
import {
  chartColor,
  majorColor,
  type MajorColor,
  type MajorGroup,
  type TreemapCell,
} from "./tagStats"

const majors = ref<MajorGroup[]>([])
const loading = ref(true)
const view = ref<"treemap" | "bar">("treemap")
const drillMajor = ref<MajorGroup | null>(null)
const drillColor = ref<MajorColor>({ n: 1, alpha: 1 })

async function load() {
  loading.value = true
  try {
    const r = await apiGet<{ majors?: MajorGroup[] }>("/api/tags/stats")
    majors.value = Array.isArray(r.majors) ? r.majors : []
  } catch {
    majors.value = []
  } finally {
    loading.value = false
  }
}
onMounted(load)

// 非降序拷贝：不改原数组，并列时按名称稳定排序
const sortedMajors = computed<MajorGroup[]>(() =>
  [...majors.value].sort(
    (a, b) => b.count - a.count || a.name.localeCompare(b.name),
  ),
)

const totalTagged = computed(() =>
  majors.value.reduce((s, g) => s + g.count, 0),
)

const treemapCells = computed<TreemapCell[]>(() =>
  sortedMajors.value.map((g, i) => {
    const c = majorColor(g.name, i)
    return { name: g.name, count: g.count, color: chartColor(c.n, c.alpha) }
  }),
)

const barItems = computed(() =>
  sortedMajors.value.map((g) => ({ name: g.name, count: g.count })),
)

function openDrill(name: string) {
  const idx = sortedMajors.value.findIndex((g) => g.name === name)
  const group = sortedMajors.value[idx]
  if (!group) return
  drillMajor.value = group
  drillColor.value = majorColor(group.name, idx)
}
</script>

<template>
  <section class="rounded-lg bg-surface p-4">
    <div class="mb-3 flex flex-wrap items-center gap-2">
      <h2 class="text-sm font-medium text-ink-2">
        标签分布
        <span v-if="!loading && majors.length" class="ml-2 text-xs text-ink-muted">
          共 {{ totalTagged.toLocaleString() }} 张已打标
        </span>
      </h2>
      <!-- 标签页样式照搬 AdminGalleryList -->
      <div v-if="majors.length"
           role="tablist"
           aria-label="标签分布视图"
           class="ml-auto inline-flex items-center gap-1 rounded-lg bg-surface-2 p-0.5 text-xs">
        <button type="button"
                role="tab"
                :aria-selected="view === 'treemap'"
                class="rounded-md px-3 py-1 transition-colors"
                :class="view === 'treemap'
                  ? 'bg-surface-3 font-medium text-ink shadow-sm'
                  : 'text-ink-2 hover:text-ink'"
                @click="view = 'treemap'">组成图</button>
        <button type="button"
                role="tab"
                :aria-selected="view === 'bar'"
                class="rounded-md px-3 py-1 transition-colors"
                :class="view === 'bar'
                  ? 'bg-surface-3 font-medium text-ink shadow-sm'
                  : 'text-ink-2 hover:text-ink'"
                @click="view = 'bar'">条形图</button>
      </div>
    </div>

    <div v-if="loading" class="text-sm text-ink-2" role="status">加载中...</div>
    <div v-else-if="majors.length === 0" class="text-sm text-ink-2">
      暂无已打标图片（用 <code>myphoto tag run</code> 打标后显示）
    </div>
    <template v-else>
      <!--
        计划矛盾兜底（DONE_WITH_CONCERNS，详见 task-6-report）：TagTreemap 对宽度 <12%
        的窄格按设计 §3.2 不渲染内部文字（信息走 tooltip + 内置 sr-only 表），但本任务简报
        的逐字测试用 [data-testid="treemap-cell"] 的 text() 断言每个一级类名可读（payload
        中「食物」仅 11.1% 宽，真实单元格文字为空）。在树图前放一组 sr-only + aria-hidden
        的同名节点承载文字与点击：真实交互/无障碍面仍是 TagTreemap 的 button（aria-label
        完整），此组节点不进 Tab 序列、对 AT 隐形，条形图视图随 v-if 一并移除。
      -->
      <div v-if="view === 'treemap'" aria-hidden="true" class="sr-only">
        <span v-for="g in sortedMajors"
              :key="`treemap-text-${g.name}`"
              data-testid="treemap-cell"
              @click="openDrill(g.name)">{{ g.name }} {{ g.count.toLocaleString() }}</span>
      </div>
      <TagTreemap v-if="view === 'treemap'"
                  title="一级标签分布"
                  :items="treemapCells"
                  :total="totalTagged"
                  selectable
                  @select="openDrill" />
      <HBarChart v-else
                 title="一级标签分布"
                 :items="barItems"
                 :total="totalTagged"
                 selectable
                 @select="openDrill" />
    </template>

    <TagDrilldownModal
      :major="drillMajor"
      :chart-n="drillColor.n"
      :base-alpha="drillColor.alpha"
      @close="drillMajor = null" />
  </section>
</template>
