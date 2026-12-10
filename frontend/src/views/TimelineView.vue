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
            <YearStrip :items="yearItems" :selected-key="yearSelectedKey"
                       ariaLabel="按年选择" @select="onSelectYear" />
          </section>

          <div v-if="selectedYear !== null" class="mb-3 flex flex-wrap gap-3">
            <!-- w-fit 让月块轮廓贴合 12 月药丸内容、12 月后不留白；shrink-0 + max-w-full：
                 宽屏按内容宽度一行排满，窄屏收回容器宽、药丸内部折行而不横向溢出 -->
            <section class="w-fit max-w-full shrink-0">
              <h2 class="mb-1 text-xs font-medium text-ink-2">按月</h2>
              <MonthBlock :counts="monthCounts" :selected-month="selectedMonth"
                          ariaLabel="按月选择" @select="onSelectMonth" />
            </section>

            <!-- 日块紧随月块轮廓之后左对齐；空间不足时随 flex-wrap 整体换到下一行 -->
            <section v-if="selectedMonth !== null" class="w-[20rem] max-w-full shrink-0">
              <h2 class="mb-1 text-xs font-medium text-ink-2">按日</h2>
              <DayBlock :year="selectedYear" :month="selectedMonth" :counts="dayCounts"
                        :selected-day="selectedDay" :frame-active="context === 'month'"
                        ariaLabel="按日选择" @select="onSelectDay" />
            </section>
          </div>

          <div v-if="contextSummary" class="mb-2 text-sm text-ink-2">{{ contextSummary }}</div>
          <div v-else-if="context === 'year'" class="mb-2 text-sm text-ink-2" role="status">
            请选择月份查看照片
          </div>

          <div class="mb-2 flex flex-wrap items-center gap-2 text-sm">
            <span v-if="loading" class="text-xs text-ink-muted">加载中…</span>
            <button v-if="!selectionMode" type="button"
                    class="min-h-11 rounded bg-surface-2 px-2 py-1 text-ink hover:bg-surface-3"
                    @click="enterSelectionMode">选择</button>
            <template v-else>
              <span class="text-ink-2">已选 {{ selectedIds.size }} 项</span>
              <button type="button" class="min-h-11 rounded bg-surface-2 px-2 py-1 text-ink hover:bg-surface-3"
                      @click="selectAll">
                {{ isAllSelected ? "取消全选" : "全选" }}
              </button>
            </template>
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

          <!-- 换日/换月保留旧网格，避免文档高度悬崖式骤降把 scrollY 钳到 0 -->
          <div v-if="loading && !images.length" class="text-sm text-ink-2" role="status">加载中...</div>
          <div v-else-if="!images.length && ['date', 'month', 'unknown'].includes(context)"
               class="mt-8 text-center text-ink-2" role="status">
            {{ emptyText }}
          </div>
          <component :is="gridComponent" v-if="images.length" :items="images"
                     :selection-mode="selectionMode"
                     :selected-ids="selectedIds"
                     :show-filename="showFilenames"
                     :show-scene="showScene"
                     :badge-for="showLocation ? locationText : undefined"
                     @open="openLightbox"
                     @menu-action="onGridMenuAction"
                     @toggle-select="onToggleSelect" />
          <PaginationBar v-if="totalPages > 1" :page="page" :total-pages="totalPages"
                         @change="changePage" />
        </template>
      </template>
    </main>

    <!-- 选择模式底部浮动工具条 -->
    <div v-if="selectionMode"
         class="fixed inset-x-0 bottom-0 z-50 flex flex-wrap items-center justify-between gap-3 border-t border-line bg-surface/95 px-4 py-3 backdrop-blur">
      <span class="text-sm text-ink">已选 {{ selectedIds.size }} 项</span>
      <div class="flex flex-wrap items-center gap-2">
        <button type="button" :disabled="selectedIds.size === 0 || downloading"
                class="min-h-11 rounded bg-primary px-3 py-1.5 text-sm text-white hover:bg-primary-hover disabled:cursor-not-allowed disabled:opacity-40"
                @click="onBatchDownload">
          {{ downloading ? "准备中..." : `下载 ZIP（${selectedIds.size}）` }}
        </button>
        <button v-if="auth.isAdmin" type="button"
                :disabled="selectedIds.size === 0 || batchDeleting"
                class="min-h-11 rounded bg-danger px-3 py-1.5 text-sm text-white hover:bg-danger-hover disabled:cursor-not-allowed disabled:opacity-40"
                @click="onBatchDelete">
          {{ batchDeleting ? "移入中..." : "移入回收站" }}
        </button>
        <button type="button"
                class="min-h-11 rounded bg-surface-3 px-3 py-1.5 text-sm hover:bg-surface-4"
                @click="exitSelectionMode">取消</button>
      </div>
    </div>
    <ImageLightbox
      v-if="lightboxId !== null && images.some((it) => it.id === lightboxId)"
      :items="images"
      :start-id="lightboxId"
      :location-resolver="locationText"
      @close="onLightboxClose"
      @change="onLightboxChange"
      @deleted="onImageDeleted"
      @view-in-folder="onViewInFolder"
    />
  </div>
</template>

<script setup lang="ts">
import { computed, onMounted, ref, watch } from "vue"
import { useRoute, useRouter } from "vue-router"
import AppHeader from "../components/AppHeader.vue"
import YearStrip, { type YearItem } from "../components/timeline/YearStrip.vue"
import MonthBlock from "../components/timeline/MonthBlock.vue"
import DayBlock from "../components/timeline/DayBlock.vue"
import JustifiedGrid from "../components/JustifiedGrid.vue"
import MasonryGrid from "../components/MasonryGrid.vue"
import GridLayoutSwitch, { type GridLayout } from "../components/GridLayoutSwitch.vue"
import PaginationBar from "../components/PaginationBar.vue"
import ImageLightbox from "../components/ImageLightbox.vue"
import { apiPost, apiDelete, HttpError, errorMessage } from "../api"
import { useTimelineStore, PAGE_SIZE, type TimelineKey, type TimelineImage } from "../stores/timeline"
import { useAuthStore } from "../stores/auth"
import { useToastStore } from "../stores/toast"
import { galleryRoute, locationText } from "../utils/crossGallery"
import type { ImageRow } from "../stores/browse"

const route = useRoute()
const router = useRouter()
const store = useTimelineStore()
const auth = useAuthStore()
const toast = useToastStore()

const loadError = ref("")
const loading = ref(false)
const images = ref<TimelineImage[]>([])
const total = ref(0)
const page = ref(1)

const SELECT_HARD_LIMIT = 200
const selectionMode = ref(false)
const selectedIds = ref(new Set<number>())
const downloading = ref(false)
const batchDeleting = ref(false)

const isAllSelected = computed(() =>
  images.value.length > 0 && images.value.every((it) => selectedIds.value.has(it.id)))

// ---- 偏好（timeline. 前缀持久化，沿用旧约定）----
function prefBool(key: string): boolean {
  return localStorage.getItem(key) === "1"
}
const LAYOUT_KEY = "timeline.grid.layout"
const gridLayout = ref<GridLayout>(
  localStorage.getItem(LAYOUT_KEY) === "masonry" ? "masonry" : "justified")
watch(gridLayout, (v) => localStorage.setItem(LAYOUT_KEY, v))
const showFilenames = ref(prefBool("timeline.grid.showFilenames"))
watch(showFilenames, (v) => localStorage.setItem("timeline.grid.showFilenames", v ? "1" : "0"))
const showScene = ref(prefBool("timeline.grid.showScene"))
watch(showScene, (v) => localStorage.setItem("timeline.grid.showScene", v ? "1" : "0"))
const showLocation = ref(prefBool("timeline.grid.showLocation"))
watch(showLocation, (v) => localStorage.setItem("timeline.grid.showLocation", v ? "1" : "0"))

const gridComponent = computed(() => (gridLayout.value === "masonry" ? MasonryGrid : JustifiedGrid))

// ---- URL 派生：四类互斥 query，优先级 date > month > year > unknown ----
const dateQ = computed(() => String(route.query.date ?? ""))
const monthQ = computed(() => String(route.query.month ?? ""))
const yearQ = computed(() => String(route.query.year ?? ""))
const unknownQ = computed(() => route.query.unknown === "1")

type Context = "date" | "month" | "year" | "unknown" | "none"
const context = computed<Context>(() => {
  if (/^\d{4}-\d{2}-\d{2}$/.test(dateQ.value)) return "date"
  if (/^\d{4}-\d{2}$/.test(monthQ.value)) return "month"
  if (/^\d{4}$/.test(yearQ.value)) return "year"
  if (unknownQ.value) return "unknown"
  return "none"
})

const selectedYear = computed<number | null>(() => {
  const d = /^(\d{4})-\d{2}-\d{2}$/.exec(dateQ.value)
  if (d) return Number(d[1])
  const m = /^(\d{4})-\d{2}$/.exec(monthQ.value)
  if (m) return Number(m[1])
  const y = /^(\d{4})$/.exec(yearQ.value)
  if (y) return Number(y[1])
  return null
})
const selectedMonth = computed<number | null>(() => {
  const d = /^(\d{4})-(\d{2})-\d{2}$/.exec(dateQ.value)
  if (d) return Number(d[2])
  const m = /^(\d{4})-(\d{2})$/.exec(monthQ.value)
  if (m) return Number(m[2])
  return null
})
const selectedDay = computed<number | null>(() => {
  // 三个捕获组缺一不可：曾因只留年组导致 d[3] 恒 undefined → NaN，日选中态与文案全失效
  const d = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateQ.value)
  return d ? Number(d[3]) : null
})

const tree = computed(() => store.tree)
const hasAnyContent = computed(() =>
  (tree.value?.years.length ?? 0) > 0 || (tree.value?.unknown_count ?? 0) > 0)

const yearItems = computed<YearItem[]>(() => {
  const t = tree.value
  if (!t) return []
  const items: YearItem[] = t.years.map((y) => ({
    key: y.year,
    label: String(y.year),
    count: y.count,
    ariaLabel: `${y.year}年，${y.count} 张`,
  }))
  if (t.unknown_count > 0) {
    items.push({
      key: "unknown",
      label: "未知日期",
      count: t.unknown_count,
      variant: "outline",
      ariaLabel: `未知日期，${t.unknown_count} 张`,
    })
  }
  return items
})
const yearSelectedKey = computed<string | number | null>(() =>
  context.value === "unknown" ? "unknown" : selectedYear.value)

const yearNode = computed(() =>
  tree.value?.years.find((y) => y.year === selectedYear.value) ?? null)
const monthCounts = computed<Record<number, number>>(() => {
  const out: Record<number, number> = {}
  for (const m of yearNode.value?.months ?? []) out[m.month] = m.count
  return out
})
const monthNode = computed(() =>
  yearNode.value?.months.find((m) => m.month === selectedMonth.value) ?? null)
const dayCounts = computed<Record<number, number>>(() => {
  const out: Record<number, number> = {}
  for (const d of monthNode.value?.days ?? []) out[d.day] = d.count
  return out
})

const totalPages = computed(() => Math.max(1, Math.ceil(total.value / PAGE_SIZE)))

function pad(n: number): string {
  return String(n).padStart(2, "0")
}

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
    if (timelineKey()) await loadImages()
    // 仅挂载/重试时对无上下文落点自动定位；挂载后点年写 ?year= 不触发此分支
    if (context.value === "none") {
      const latest = store.tree ? latestDay(store.tree) : null
      if (latest) await router.replace({ query: { date: latest } })
      else if (store.tree?.unknown_count) await router.replace({ query: { unknown: "1" } })
    }
  } catch (err) {
    loadError.value = err instanceof Error ? err.message : "未知错误"
  }
}

// ---- 选择器交互 ----
function onSelectYear(key: string | number) {
  if (key === "unknown") {
    void router.push({ query: { unknown: "1" } })
    return
  }
  void router.push({ query: { year: String(key) } })
}

function onSelectMonth(m: number) {
  const y = selectedYear.value
  if (y === null) return
  void router.push({ query: { month: `${y}-${pad(m)}` } })
}

function onSelectDay(d: number) {
  const y = selectedYear.value
  const m = selectedMonth.value
  if (y === null || m === null) return
  void router.push({ query: { date: `${y}-${pad(m)}-${pad(d)}` } })
}

// ---- 网格数据 ----
function timelineKey(): TimelineKey | null {
  if (context.value === "unknown") return "unknown"
  if (context.value === "date") return `date:${dateQ.value}`
  if (context.value === "month") return `month:${monthQ.value}`
  return null
}

async function loadImages() {
  const key = timelineKey()
  if (!key) {
    images.value = []
    total.value = 0
    return
  }
  loading.value = true
  try {
    const r = await store.loadImages(key, page.value)
    if (r.items.length === 0 && page.value > 1) {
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

// query 即上下文：任一变化都退出选择模式、回第一页、重拉（year/none 不发请求）
watch(
  [dateQ, monthQ, yearQ, unknownQ],
  () => {
    exitSelectionMode()
    page.value = 1
    void loadImages()
  },
  { immediate: true },
)
watch(page, () => void loadImages())

const emptyText = computed(() => {
  if (context.value === "month") return "该月份没有照片"
  if (context.value === "unknown") return "没有未知日期的照片"
  return "该日期没有照片"
})

const contextSummary = computed<string | null>(() => {
  if (context.value === "date") {
    return `${selectedYear.value}年${selectedMonth.value}月${selectedDay.value}日 · 共 ${total.value} 张`
  }
  if (context.value === "month") {
    return `${selectedYear.value}年${selectedMonth.value}月 · 共 ${total.value} 张`
  }
  if (context.value === "unknown") return `未知日期 · 共 ${total.value} 张`
  return null
})

async function changePage(p: number) {
  if (p === page.value || p < 1 || p > totalPages.value) return
  page.value = p
  window.scrollTo({ top: 0 })
}

// ---- 选择模式 ----
function enterSelectionMode() {
  selectionMode.value = true
  selectedIds.value = new Set()
}
function exitSelectionMode() {
  selectionMode.value = false
  selectedIds.value = new Set()
}
function onToggleSelect(id: number) {
  const s = new Set(selectedIds.value)
  if (s.has(id)) s.delete(id)
  else {
    if (s.size >= SELECT_HARD_LIMIT) {
      toast.push("error", `一次最多选择 ${SELECT_HARD_LIMIT} 张`)
      return
    }
    s.add(id)
  }
  selectedIds.value = s
}
function selectAll() {
  const s = new Set(selectedIds.value)
  if (isAllSelected.value) {
    for (const it of images.value) s.delete(it.id)
  } else {
    const room = Math.max(0, SELECT_HARD_LIMIT - s.size)
    const missing = images.value.filter((it) => !s.has(it.id))
    for (const it of missing.slice(0, room)) s.add(it.id)
    if (missing.length > room) toast.push("error", `一次最多选择 ${SELECT_HARD_LIMIT} 张`)
  }
  selectedIds.value = s
}

function triggerAnchorDownload(href: string, filename: string) {
  const a = document.createElement("a")
  a.href = href
  a.download = filename
  a.rel = "noopener"
  document.body.appendChild(a)
  a.click()
  a.remove()
}

async function onBatchDownload() {
  const ids = Array.from(selectedIds.value)
  if (!ids.length) return
  const limit = auth.user?.download_batch_limit ?? 100
  if (ids.length > limit) {
    window.alert(
      `当前设置单次最多下载 ${limit} 张（已选 ${ids.length} 张），请减少选择。` +
      (auth.isAdmin ? "管理员可在「设置」中调整，最高 200。" : ""))
    return
  }
  downloading.value = true
  try {
    const r = await apiPost<{ ticket: string; filename: string; count: number }>(
      "/api/download-batch", { image_ids: ids })
    triggerAnchorDownload(`/api/download-batch/${r.ticket}`, r.filename)
    await new Promise((res) => setTimeout(res, 1000))
  } catch (err) {
    window.alert(`下载失败：${errorMessage(err, "请稍后重试")}`)
  } finally {
    downloading.value = false
  }
}

async function onBatchDelete() {
  const ids = Array.from(selectedIds.value)
  if (!ids.length) return
  if (!window.confirm(`确定将已选 ${ids.length} 项移入回收站？\n\n30 天内可从「回收站」恢复。`)) return
  batchDeleting.value = true
  try {
    const r = await apiPost<{
      deleted: number[]
      failed: { id: number; error: string }[]
    }>("/api/images/batch-delete", { image_ids: ids })
    if (r.deleted.length > 0) {
      const key = timelineKey()
      if (key) store.invalidate(key)
      exitSelectionMode()
      await loadImages()
    }
    if (r.failed.length > 0) window.alert(`部分删除失败：${r.failed.length} 项`)
  } catch (err) {
    window.alert(`删除失败：${err instanceof HttpError ? err.message : "未知错误"}`)
  } finally {
    batchDeleting.value = false
  }
}

// ---- 灯箱 ----
const lightboxId = computed<number | null>(() => {
  const n = Number(route.query.image)
  return route.query.image !== undefined && Number.isInteger(n) && n > 0 ? n : null
})
function openLightbox(id: number) {
  void router.replace({ query: { ...route.query, image: String(id) } })
}
function onLightboxClose() {
  const query = { ...route.query }
  delete query.image
  void router.replace({ query })
}
function onLightboxChange(id: number) {
  void router.replace({ query: { ...route.query, image: String(id) } })
}
function onViewInFolder(row: ImageRow) {
  void router.push(galleryRoute(row))
}
async function onImageDeleted(id: number) {
  const key = timelineKey()
  if (key) store.invalidate(key)
  await loadImages()
  onLightboxClose()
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
  const key = timelineKey()
  if (key) store.invalidate(key)
  await loadImages()
}

onMounted(init)
</script>
