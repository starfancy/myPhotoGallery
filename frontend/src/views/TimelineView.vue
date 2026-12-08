<template>
  <div>
    <AppHeader>
      <template #title><span class="text-ink-2">时间线</span></template>
    </AppHeader>
    <main id="main-content" class="p-3">
      <div v-if="loadError" class="mt-8 flex flex-col items-center gap-3 text-center text-ink-2"
           role="alert">
        <span>时间线加载失败：{{ loadError }}</span>
        <button type="button"
                class="min-h-11 rounded bg-surface-2 px-3 py-1 text-sm hover:bg-surface-3"
                @click="init(true)">重试</button>
      </div>

      <template v-else-if="tree">
        <div v-if="!hasAnyContent" class="mt-8 text-center text-ink-2" role="status">
          暂无可浏览的照片
        </div>
        <template v-else>
          <section class="mb-3">
            <h2 class="mb-1 text-xs font-medium text-ink-2">按年</h2>
            <!-- 用驼峰 prop 名：vue-tsc 把 aria-* 视为原生透传属性，无法满足必填 ariaLabel -->
            <TimelineStrip :items="yearItems" :selected-key="yearSelectedKey"
                           ariaLabel="按年选择" @select="onSelectYear" />
          </section>
          <section v-if="showMonths && monthItems.length" class="mb-3">
            <h2 class="mb-1 text-xs font-medium text-ink-2">按月</h2>
            <TimelineStrip :items="monthItems" :selected-key="selectedMonth"
                           ariaLabel="按月选择" @select="onSelectMonth" />
          </section>
          <section v-if="showDays && dayItems.length" class="mb-4">
            <h2 class="mb-1 text-xs font-medium text-ink-2">按日</h2>
            <TimelineStrip :items="dayItems" :selected-key="selectedDay"
                           ariaLabel="按日选择" @select="onSelectDay" />
          </section>

          <div class="mb-2 flex flex-wrap items-center gap-2 text-sm">
            <div class="ml-auto flex items-center gap-1.5">
              <GridLayoutSwitch v-model="gridLayout" />
              <button type="button"
                      class="flex min-h-11 min-w-11 items-center justify-center rounded px-1.5 py-1"
                      :class="showFilenames ? 'bg-surface-3 text-ink' : 'text-ink-2 hover:text-ink'"
                      title="缩略图上显示文件名" aria-label="缩略图上显示文件名"
                      :aria-pressed="showFilenames"
                      @click="showFilenames = !showFilenames">
                <svg width="16" height="16" viewBox="0 0 16 16" fill="none"
                     stroke="currentColor" stroke-width="1.2" stroke-linecap="round"
                     aria-hidden="true">
                  <rect x="1.5" y="1.5" width="13" height="13" rx="1.5" />
                  <path d="M5 11h6" />
                </svg>
              </button>
              <button type="button"
                      class="flex min-h-11 min-w-11 items-center justify-center rounded px-1.5 py-1"
                      :class="showScene ? 'bg-surface-3 text-ink' : 'text-ink-2 hover:text-ink'"
                      title="缩略图上显示场景分类标签" aria-label="缩略图上显示场景分类标签"
                      :aria-pressed="showScene" @click="showScene = !showScene">
                <svg width="16" height="16" viewBox="0 0 16 16" fill="none"
                     stroke="currentColor" stroke-width="1.2" stroke-linecap="round"
                     aria-hidden="true">
                  <rect x="1.5" y="4" width="13" height="8" rx="1.5" />
                  <path d="M4 7.5h8M4 9.5h5" />
                </svg>
              </button>
              <button type="button"
                      class="flex min-h-11 min-w-11 items-center justify-center rounded px-1.5 py-1"
                      :class="showLocation ? 'bg-surface-3 text-ink' : 'text-ink-2 hover:text-ink'"
                      title="缩略图上显示所在位置" aria-label="缩略图上显示所在位置"
                      :aria-pressed="showLocation" @click="showLocation = !showLocation">
                <svg width="16" height="16" viewBox="0 0 24 24" fill="none"
                     stroke="currentColor" stroke-width="2" stroke-linecap="round"
                     stroke-linejoin="round" aria-hidden="true">
                  <path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z" />
                </svg>
              </button>
            </div>
          </div>

          <div v-if="loading" class="text-sm text-ink-2" role="status">加载中...</div>
          <div v-else-if="!images.length" class="mt-8 text-center text-ink-2" role="status">
            该日期没有照片
          </div>
          <component :is="gridComponent" v-else :items="images"
                     :show-filename="showFilenames"
                     :show-scene="showScene"
                     :badge-for="showLocation ? locationText : undefined"
                     @open="openLightbox"
                     @menu-action="onGridMenuAction" />
          <PaginationBar v-if="totalPages > 1" :page="page" :total-pages="totalPages"
                         @change="changePage" />
        </template>
      </template>
    </main>
  </div>
</template>

<script setup lang="ts">
import { computed, onMounted, ref, watch } from "vue"
import { useRoute, useRouter } from "vue-router"
import AppHeader from "../components/AppHeader.vue"
import TimelineStrip, { type StripItem } from "../components/timeline/TimelineStrip.vue"
import JustifiedGrid from "../components/JustifiedGrid.vue"
import MasonryGrid from "../components/MasonryGrid.vue"
import GridLayoutSwitch, { type GridLayout } from "../components/GridLayoutSwitch.vue"
import PaginationBar from "../components/PaginationBar.vue"
import { apiDelete, HttpError } from "../api"
import { useTimelineStore, PAGE_SIZE, type DayKey, type TimelineImage } from "../stores/timeline"
import { useAuthStore } from "../stores/auth"
import { locationText } from "../utils/crossGallery"

const route = useRoute()
const router = useRouter()
const store = useTimelineStore()
const auth = useAuthStore()

const loadError = ref("")
const loading = ref(false)
const images = ref<TimelineImage[]>([])
const total = ref(0)
const page = ref(1)

const selectedYear = ref<number | null>(null)
const selectedMonth = ref<number | null>(null)
const showMonths = ref(false)
const showDays = ref(false)

// ---- 偏好（timeline. 前缀，独立持久化）----
function prefBool(key: string): boolean {
  return localStorage.getItem(key) === "1"
}
const LAYOUT_KEY = "timeline.grid.layout"
const gridLayout = ref<GridLayout>(
  localStorage.getItem(LAYOUT_KEY) === "masonry" ? "masonry" : "justified")
watch(gridLayout, (v) => localStorage.setItem(LAYOUT_KEY, v))
// 与 BrowseView/PersonClusterView 同一约定：仅当存 "1" 时默认开。
const showFilenames = ref(prefBool("timeline.grid.showFilenames"))
watch(showFilenames, (v) => localStorage.setItem("timeline.grid.showFilenames", v ? "1" : "0"))
const showScene = ref(prefBool("timeline.grid.showScene"))
watch(showScene, (v) => localStorage.setItem("timeline.grid.showScene", v ? "1" : "0"))
const showLocation = ref(prefBool("timeline.grid.showLocation"))
watch(showLocation, (v) => localStorage.setItem("timeline.grid.showLocation", v ? "1" : "0"))

const gridComponent = computed(() => (gridLayout.value === "masonry" ? MasonryGrid : JustifiedGrid))

// ---- URL 派生 ----
const dateQ = computed(() => String(route.query.date ?? ""))
const unknownQ = computed(() => route.query.unknown === "1")
const tree = computed(() => store.tree)
const hasAnyContent = computed(() =>
  (tree.value?.years.length ?? 0) > 0 || (tree.value?.unknown_count ?? 0) > 0)

const yearItems = computed<StripItem[]>(() => {
  const t = tree.value
  if (!t) return []
  // 显式 StripItem[]：局部变量不会被 computed<StripItem[]> 泛型收窄类型，
  // 否则 key 被推断成 number，下方 push "unknown" 字符串键会报 TS2322。
  const years: StripItem[] =
    t.years.map((y) => ({ key: y.year, label: String(y.year), count: y.count }))
  if (t.unknown_count > 0) {
    years.push({ key: "unknown", label: "未知日期", count: t.unknown_count })
  }
  return years
})
const yearSelectedKey = computed<string | number | null>(() =>
  unknownQ.value ? "unknown" : selectedYear.value)
const yearNode = computed(() =>
  tree.value?.years.find((y) => y.year === selectedYear.value) ?? null)
const monthItems = computed<StripItem[]>(() =>
  yearNode.value?.months.map((m) => ({
    key: m.month, label: `${m.month}月`, count: m.count,
  })) ?? [])
const monthNode = computed(() =>
  yearNode.value?.months.find((m) => m.month === selectedMonth.value) ?? null)
const dayItems = computed<StripItem[]>(() =>
  monthNode.value?.days.map((d) => ({ key: d.day, label: String(d.day), count: d.count })) ?? [])
const selectedDay = computed<number | null>(() => {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateQ.value)
  return m ? Number(m[3]) : null
})
const totalPages = computed(() => Math.max(1, Math.ceil(total.value / PAGE_SIZE)))

function pad(n: number): string {
  return String(n).padStart(2, "0")
}

/** 树中最近一天：最后一年的最后一月的最后一日。 */
function latestDay(t: NonNullable<typeof tree.value>): string | null {
  const y = t.years[t.years.length - 1]
  if (!y) return null
  const m = y.months[y.months.length - 1]
  const d = m.days[m.days.length - 1]
  return `${y.year}-${pad(m.month)}-${pad(d.day)}`
}

async function init(force = false) {
  loadError.value = ""
  try {
    if (force || !store.tree) await store.fetchTree()
    // 重试时 query 不变，数据 watcher 不会再触发；若当日图片页曾加载失败，
    // 需在此显式重拉，否则用户一直停在错误面板。无选中日时 dayKey() 为 null，行为不变。
    if (dayKey()) await loadImages()
    if (!route.query.date && !route.query.unknown) {
      const latest = store.tree ? latestDay(store.tree) : null
      if (latest) await router.replace({ query: { date: latest } })
      else if (store.tree?.unknown_count) await router.replace({ query: { unknown: "1" } })
    }
  } catch (err) {
    loadError.value = err instanceof Error ? err.message : "未知错误"
  }
}

// ---- 条带交互 ----
function onSelectYear(key: string | number) {
  if (key === "unknown") {
    void router.push({ query: { unknown: "1" } })
    return
  }
  const y = Number(key)
  if (selectedYear.value === y && !unknownQ.value) {
    showMonths.value = !showMonths.value
    showDays.value = false
    return
  }
  selectedYear.value = y
  selectedMonth.value = null
  showMonths.value = true
  showDays.value = false
}

function onSelectMonth(key: string | number) {
  const m = Number(key)
  if (selectedMonth.value === m) {
    showDays.value = !showDays.value
    return
  }
  selectedMonth.value = m
  showDays.value = true
}

function onSelectDay(key: string | number) {
  const y = selectedYear.value
  const m = selectedMonth.value
  if (y === null || m === null) return
  void router.push({ query: { date: `${y}-${pad(m)}-${pad(Number(key))}` } })
}

// URL 日期/未知态 -> 条带选中态
watch([dateQ, unknownQ, tree], () => {
  if (unknownQ.value) {
    selectedYear.value = null
    selectedMonth.value = null
    showMonths.value = false
    showDays.value = false
    return
  }
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateQ.value)
  if (m) {
    selectedYear.value = Number(m[1])
    selectedMonth.value = Number(m[2])
    showMonths.value = true
    showDays.value = true
  }
}, { immediate: true })

// ---- 网格数据 ----
function dayKey(): DayKey | null {
  if (unknownQ.value) return "unknown"
  if (dateQ.value) return `date:${dateQ.value}`
  return null
}

async function loadImages() {
  const key = dayKey()
  if (!key) {
    images.value = []
    total.value = 0
    return
  }
  loading.value = true
  try {
    const r = await store.loadDay(key, page.value)
    if (r.items.length === 0 && page.value > 1) {
      // 末页图片被删光：回退上一页
      page.value -= 1
      await loadImages()
      return
    }
    images.value = r.items
    total.value = r.total
  } catch (err) {
    loadError.value = err instanceof Error ? err.message : "未知错误"
  } finally {
    loading.value = false
  }
}

// 深链挂载（?date= / ?unknown=1）时 setup 后没有任何 computed 再变化，
// 非 immediate 的 watcher 不会触发首页加载；故此处必须 immediate。
watch([dateQ, unknownQ], () => {
  page.value = 1
  void loadImages()
}, { immediate: true })
watch(page, () => void loadImages())

async function changePage(p: number) {
  if (p === page.value || p < 1 || p > totalPages.value) return
  page.value = p
  window.scrollTo({ top: 0 })
}

// Task 10 会接入真灯箱；本 Task 先占位避免模板报错
function openLightbox(id: number) {
  void router.replace({ query: { ...route.query, image: String(id) } })
}

async function onGridMenuAction(id: number, action: "delete") {
  if (action !== "delete" || !auth.isAdmin) return
  const image = images.value.find((it) => it.id === id)
  if (!image) return
  if (!window.confirm(`确定将「${image.filename}」移入回收站？\n\n30 天内可从「回收站」恢复。`)) return
  try {
    await apiDelete(`/api/images/${id}`)
  } catch (err) {
    const m = err instanceof HttpError ? err.message : "删除失败"
    window.alert(`删除失败：${m}`)
    return
  }
  const key = dayKey()
  if (key) store.invalidate(key)
  await loadImages()
}

onMounted(init)
</script>
