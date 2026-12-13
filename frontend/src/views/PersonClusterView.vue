<script setup lang="ts">
/** 人物簇页（tags Phase 3 §4.4）：左侧簇列表（按照片数降序），右侧选中簇
 *  的照片按年/月分组，组内使用与图库一致的 justified 网格。点击簇名可重命名。 */
import { computed, onMounted, onUnmounted, ref, watch } from "vue"
import { useRouter } from "vue-router"
import AppHeader from "../components/AppHeader.vue"
import JustifiedGrid from "../components/JustifiedGrid.vue"
import ImageLightbox from "../components/ImageLightbox.vue"
import PaginationBar from "../components/PaginationBar.vue"
import { apiDelete, apiGet, apiPut, HttpError } from "../api"
import { PAGE_SIZE, type ImageRow } from "../stores/browse"
import { galleryRoute, locationText } from "../utils/crossGallery"

interface Cluster {
  cluster_id: string
  display_name: string | null
  sample_face_id: number | null
  image_count: number
}
interface ClusterImage extends ImageRow {
  gallery_id: number
  root_id: number
  gallery_name: string
  folder_path: string
}
interface Group { year: number; month: number; images: ClusterImage[] }

const clusters = ref<Cluster[]>([])
const groups = ref<Group[]>([])
const selectedId = ref<string>("")

/**
 * 渲染窗口：簇可能有数千个，全量 v-for 会把所有缩略图 <img> 挂进 DOM，
 * 原生 loading="lazy" 在长滚动列表里仍会陆续放行几乎全部请求，且每个
 * face.jpg 都是服务端现场渲染。任何时候只挂载前 renderCount 行，触底
 * （IntersectionObserver 哨兵）再追加一页，把首屏图片请求限制在一页内。
 */
const RENDER_PAGE = 80
const renderCount = ref(RENDER_PAGE)
const visibleClusters = computed(() => clusters.value.slice(0, renderCount.value))
const sentinelRef = ref<HTMLElement | null>(null)
let sentinelObserver: IntersectionObserver | null = null

/** 保证选中簇落在渲染窗口内（重命名/删除后重拉列表时选中项可能在首页之外）。 */
function expandToInclude(cid: string) {
  const idx = clusters.value.findIndex((c) => c.cluster_id === cid)
  if (idx >= 0 && idx >= renderCount.value) renderCount.value = idx + 1
}
const loading = ref(false)
const renaming = ref(false)
const renameInput = ref("")
const loadError = ref("")
const router = useRouter()

/** 文件名开关：偏好独立持久化，默认关。 */
const SHOW_FILENAMES_KEY = "people.grid.showFilenames"
const showFilenames = ref(localStorage.getItem(SHOW_FILENAMES_KEY) === "1")
watch(showFilenames, (v) => localStorage.setItem(SHOW_FILENAMES_KEY, v ? "1" : "0"))

/** 所在位置开关：默认关。 */
const SHOW_LOCATION_KEY = "people.grid.showLocation"
const showLocation = ref(localStorage.getItem(SHOW_LOCATION_KEY) === "1")
watch(showLocation, (v) => localStorage.setItem(SHOW_LOCATION_KEY, v ? "1" : "0"))

async function loadClusters() {
  loadError.value = ""
  try {
    clusters.value = await apiGet<Cluster[]>("/api/tags/clusters")
    renderCount.value = RENDER_PAGE
    if (!selectedId.value && clusters.value.length) {
      selectCluster(clusters.value[0].cluster_id)
    } else if (selectedId.value) {
      expandToInclude(selectedId.value)
    }
  } catch (err) {
    loadError.value = err instanceof Error ? err.message : "加载失败"
  }
}

function clusterLabel(c: Cluster) {
  return c.display_name || c.cluster_id
}

/** 当前页码（1 起）与簇内照片总数；分页方式与图库文件夹浏览完全一致。 */
const page = ref(1)
const total = ref(0)
const totalPages = computed(() => Math.max(1, Math.ceil(total.value / PAGE_SIZE)))

async function selectCluster(cid: string) {
  selectedId.value = cid
  expandToInclude(cid)
  page.value = 1
  await fetchPage(1)
}

/** 单页请求：limit/offset 参数与图库文件夹浏览同款（PAGE_SIZE 共用常量）。 */
async function requestPage(cid: string, p: number) {
  const params = new URLSearchParams({
    limit: String(PAGE_SIZE),
    offset: String((p - 1) * PAGE_SIZE),
  })
  return apiGet<{ groups: Group[]; total: number }>(
    `/api/tags/clusters/${cid}/images?${params}`,
  )
}

/**
 * 拉取并渲染某一页。末页仅剩的照片被删空时请求页会变空，
 * 此时自动回退到上一页（同 BrowseView.renderPage）。
 */
async function fetchPage(p: number) {
  if (!selectedId.value) return
  loading.value = true
  try {
    const r = await requestPage(selectedId.value, p)
    if (r.groups.length === 0 && p > 1) {
      const prev = p - 1
      const r2 = await requestPage(selectedId.value, prev)
      page.value = prev
      groups.value = r2.groups
      total.value = r2.total
      return
    }
    page.value = p
    groups.value = r.groups
    total.value = r.total
  } finally {
    loading.value = false
  }
}

/** 翻页：与图库一致，新页渲染后回到页面顶部。 */
async function changePage(p: number) {
  if (p === page.value || p < 1 || p > totalPages.value) return
  await fetchPage(p)
  window.scrollTo({ top: 0 })
}

function startRename() {
  const c = clusters.value.find((x) => x.cluster_id === selectedId.value)
  renameInput.value = c?.display_name ?? ""
  renaming.value = true
}

async function saveRename() {
  if (!selectedId.value) return
  await apiPut(`/api/tags/clusters/${selectedId.value}`, {
    display_name: renameInput.value,
  })
  renaming.value = false
  await loadClusters()
}

function groupTitle(g: Group) {
  if (g.year === 0) return "未知日期"
  return `${g.year}年${g.month}月`
}

/** 当前页图片按分组顺序拍平：灯箱以此作为图片集（与图库一致，仅当前页内可翻页）。 */
const flatImages = computed(() => groups.value.flatMap((g) => g.images))

/** 灯箱当前起点图片 id；null = 关闭。状态刻意不进 URL（人物页无图片路由）。 */
const lightboxId = ref<number | null>(null)

function openLightbox(id: number) {
  lightboxId.value = id
}

/** 灯箱「在所在文件夹中查看」：数据自带 gallery_id/root_id，跨图库也能跳回。 */
function onViewInFolder(row: ImageRow) {
  router.push(galleryRoute(row))
}

/** 网格三点/右键菜单删除：确认后走统一图片删除接口（灯箱内删除由其自行发请求）。 */
async function onGridMenuAction(id: number, action: "delete") {
  if (action !== "delete") return
  const image = flatImages.value.find((it) => it.id === id)
  if (!image) return
  if (!window.confirm(`确定将「${image.filename}」移入回收站？\n\n30 天内可从「回收站」恢复。`)) return
  try {
    await apiDelete(`/api/images/${id}`)
  } catch (err) {
    const m = err instanceof HttpError ? err.message : "删除失败"
    window.alert(`删除失败：${m}`)
    return
  }
  await onImageDeleted(id)
}

/** 删除成功统一收尾：关灯箱、重拉当前页与左栏簇计数；当前簇被删空则切走。 */
async function onImageDeleted(_id: number) {
  lightboxId.value = null
  // 与图库 reloadAfterChange 一致：删除会让后续页 offset 漂移，不做本地摘除，
  // 直接重拉当前页；末页仅剩的照片被删空时 fetchPage 内部自动回退上一页
  await fetchPage(page.value)
  await loadClusters()
  if (!clusters.value.some((c) => c.cluster_id === selectedId.value)) {
    if (clusters.value.length) await selectCluster(clusters.value[0].cluster_id)
    else {
      groups.value = []
      total.value = 0
    }
  }
}

onMounted(() => {
  // jsdom/老环境没有 IntersectionObserver 时退化为只渲染首页
  if (typeof IntersectionObserver !== "undefined") {
    sentinelObserver = new IntersectionObserver(
      (entries) => {
        if (!entries.some((e) => e.isIntersecting)) return
        renderCount.value = Math.min(
          renderCount.value + RENDER_PAGE,
          clusters.value.length,
        )
      },
      // 提前 300px 触发，滚到底部前就把下一页挂好
      { rootMargin: "300px 0px" },
    )
    // 哨兵在簇数据加载后才渲染，节点出现时再开始观察
    watch(
      sentinelRef,
      (el) => {
        if (el) sentinelObserver?.observe(el)
      },
      { flush: "post" },
    )
  }
  loadClusters()
})

onUnmounted(() => sentinelObserver?.disconnect())
</script>

<template>
  <div>
    <AppHeader>
      <template #title><span class="text-ink-2">人物</span></template>
    </AppHeader>
    <main id="main-content" class="p-3">
      <div v-if="loadError" class="mt-8 text-center text-danger-text" role="alert">
        加载人物簇失败：{{ loadError }}
      </div>
      <div v-else-if="clusters.length === 0" class="mt-8 text-center text-ink-2" role="status">
        暂无人物簇（打标完成后自动聚类）
      </div>
      <div v-else class="flex gap-4">
        <!-- 左：簇列表 -->
        <aside
          class="w-56 shrink-0 space-y-1 overflow-y-auto
                 sticky top-[81px] md:top-[65px]
                 max-h-[calc(100vh-93px)] md:max-h-[calc(100vh-77px)]"
        >
          <button
            v-for="c in visibleClusters"
            :key="c.cluster_id"
            type="button"
            class="flex w-full items-center gap-2 rounded px-2 py-1.5 text-left text-sm"
            :class="c.cluster_id === selectedId
                     ? 'bg-primary/10 text-ink'
                     : 'text-ink-2 hover:bg-surface-2 hover:text-ink'"
            :aria-pressed="c.cluster_id === selectedId"
            @click="selectCluster(c.cluster_id)"
          >
            <img
              :src="`/api/tags/clusters/${c.cluster_id}/face.jpg`"
              :alt="clusterLabel(c)"
              class="h-10 w-10 shrink-0 rounded-full object-cover"
              loading="lazy"
            />
            <span class="min-w-0 flex-1 truncate">{{ clusterLabel(c) }}</span>
            <span class="ml-2 shrink-0 text-xs text-ink-muted">{{ c.image_count }}</span>
          </button>
          <!-- 触底哨兵：进入视口前 300px 时追加下一页簇 -->
          <div ref="sentinelRef" class="h-px w-full" aria-hidden="true" />
          <p
            v-if="renderCount < clusters.length"
            class="px-2 py-1 text-xs text-ink-muted"
            aria-live="polite"
          >
            滚动加载更多（剩余 {{ clusters.length - renderCount }} 个簇）
          </p>
        </aside>

        <!-- 右：照片按年/月分组，组内与图库同款 justified 网格 -->
        <section class="min-w-0 flex-1">
          <div v-if="selectedId" class="mb-2 flex items-center gap-2">
            <h2 class="text-sm font-medium text-ink">
              {{ clusters.find((c) => c.cluster_id === selectedId)?.display_name || selectedId }}
            </h2>
            <button
              v-if="!renaming"
              type="button"
              class="min-h-11 rounded px-2 py-1 text-xs text-ink-2 hover:text-ink"
              @click="startRename"
            >
              重命名
            </button>
            <form v-else class="flex items-center gap-1.5" @submit.prevent="saveRename">
              <input
                v-model="renameInput"
                class="min-h-11 w-40 rounded bg-surface-2 px-2 text-sm text-ink"
                placeholder="名字（留空=未命名）"
                aria-label="簇名"
              />
              <button type="submit"
                      class="min-h-11 rounded bg-primary px-2 py-1 text-sm text-white">
                保存
              </button>
              <button type="button"
                      class="min-h-11 rounded px-2 py-1 text-sm text-ink-2"
                      @click="renaming = false">
                取消
              </button>
            </form>
            <button type="button"
                    class="ml-auto flex min-h-11 min-w-11 items-center justify-center rounded px-1.5 py-1"
                    :class="showFilenames
                            ? 'bg-surface-3 text-ink'
                            : 'text-ink-2 hover:text-ink'"
                    title="缩略图上显示文件名"
                    aria-label="缩略图上显示文件名"
                    :aria-pressed="showFilenames"
                    @click="showFilenames = !showFilenames">
              <!-- 图片卡片 + 底部文字行（与图库文件名开关同款图标） -->
              <svg width="16" height="16" viewBox="0 0 16 16" fill="none"
                   stroke="currentColor" stroke-width="1.2" stroke-linecap="round"
                   aria-hidden="true">
                <rect x="1.5" y="1.5" width="13" height="13" rx="1.5" />
                <path d="M5 11h6" />
              </svg>
            </button>
            <button type="button"
                    class="flex min-h-11 min-w-11 items-center justify-center rounded px-1.5 py-1"
                    :class="showLocation
                            ? 'bg-surface-3 text-ink'
                            : 'text-ink-2 hover:text-ink'"
                    title="缩略图上显示所在位置"
                    aria-label="缩略图上显示所在位置"
                    :aria-pressed="showLocation"
                    @click="showLocation = !showLocation">
              <!-- 文件夹（与灯箱「在所在文件夹中查看」同款 feather folder 图标，缩到 16px） -->
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none"
                   stroke="currentColor" stroke-width="2" stroke-linecap="round"
                   stroke-linejoin="round" aria-hidden="true">
                <path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z" />
              </svg>
            </button>
          </div>

          <div v-if="loading" class="text-sm text-ink-2" role="status">加载中...</div>
          <div v-else-if="groups.length === 0" class="text-sm text-ink-2">该簇暂无照片</div>
          <template v-else>
            <div v-for="g in groups" :key="`${g.year}-${g.month}`" class="mb-4">
              <h3 class="mb-1.5 text-xs font-medium text-ink-2">{{ groupTitle(g) }}</h3>
              <JustifiedGrid
                :items="g.images"
                :show-filename="showFilenames"
                :badge-for="showLocation ? locationText : undefined"
                @open="openLightbox"
                @menu-action="onGridMenuAction"
              />
            </div>
            <!-- 与图库文件夹浏览同款分页条：超过一页才出现 -->
            <PaginationBar v-if="totalPages > 1" :page="page"
                           :total-pages="totalPages" @change="changePage" />
          </template>
        </section>
      </div>
    </main>
    <ImageLightbox
      v-if="lightboxId !== null && flatImages.some((it) => it.id === lightboxId)"
      :items="flatImages"
      :start-id="lightboxId"
      :location-resolver="locationText"
      @close="lightboxId = null"
      @deleted="onImageDeleted"
      @view-in-folder="onViewInFolder"
    />
  </div>
</template>
