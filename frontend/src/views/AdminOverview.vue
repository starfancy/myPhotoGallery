<template>
  <!--
    Deviation from spec §7.5:
      Spec calls for "3 overview cards + 2 space cards (thumbnail cache /
      trash) + active-scan list + recent 20 audit". The plan (P2-9) revises
      this to 4 stat cards (images/galleries/roots/users) + scan list +
      audit + manage-galleries link. Space cards require backend fields
      (cache size on disk, trash count) that /api/admin/status does not
      return today. The thumbnail-cache card later shipped as its own
      on-demand section below; trash management lives in the 回收站 tab
      of the merged gallery admin page (/admin/galleries?tab=trash).
      Section order below matches the plan: stats -> scan -> audit -> link.
  -->
  <div>
    <AppHeader>
      <template #title><span class="text-ink-2">管理</span></template>
    </AppHeader>
    <main id="main-content" class="p-4 space-y-6">
      <div v-if="loading" class="text-ink-2">加载中...</div>
      <div v-else-if="error" role="alert" class="text-danger-text">{{ error }}</div>
      <template v-else-if="data">
        <!-- Stats cards -->
        <section class="grid grid-cols-2 gap-4 sm:grid-cols-4">
          <div class="rounded-lg bg-surface p-4">
            <div class="text-xs text-ink-2">图片</div>
            <div class="mt-1 text-2xl font-medium">{{ data.stats.images.toLocaleString() }}</div>
          </div>
          <div class="rounded-lg bg-surface p-4">
            <div class="text-xs text-ink-2">图库</div>
            <div class="mt-1 text-2xl font-medium">{{ data.stats.galleries.toLocaleString() }}</div>
          </div>
          <div class="rounded-lg bg-surface p-4">
            <div class="text-xs text-ink-2">根目录</div>
            <div class="mt-1 text-2xl font-medium">{{ data.stats.roots.toLocaleString() }}</div>
          </div>
          <!-- P4: 用户卡片 → 链接到 /admin/users -->
          <router-link to="/admin/users"
            class="rounded-lg bg-surface p-4 transition-colors hover:bg-surface-2"
            data-testid="users-stat-card">
            <div class="text-xs text-ink-2">用户</div>
            <div class="mt-1 text-2xl font-medium">{{ data.stats.users.toLocaleString() }}</div>
          </router-link>
        </section>

        <!-- P8: EXIF 数据分析面板（独立请求 /api/admin/analytics，不参与状态轮询） -->
        <AnalyticsPanel v-if="data" />

        <!-- tags Phase 2: 标签分布面板 -->
        <TagStatsPanel />

        <!-- Scan status list -->
        <section>
          <h2 class="mb-2 text-sm font-medium text-ink-2">扫描状态</h2>
          <div v-if="data.scan_statuses.length === 0" class="text-sm text-ink-2" role="status">
            暂无根目录
          </div>
          <ul v-else class="divide-y divide-line rounded-lg bg-surface">
            <li v-for="s in data.scan_statuses" :key="s.root_id"
                class="flex flex-col gap-1 p-3 sm:flex-row sm:items-center sm:justify-between">
              <div class="min-w-0 flex-1">
                <div class="font-medium">{{ s.label }}</div>
                <div class="truncate text-xs text-ink-muted" :title="s.absolute_path">
                  {{ s.absolute_path }}
                </div>
              </div>
              <div class="flex items-center gap-3 text-xs">
                <span :class="scanStatusClass(s.status)">
                  {{ scanStatusLabel(s.status) }}
                </span>
                <span v-if="s.last_scan_at" class="text-ink-muted">
                  {{ formatTs(s.last_scan_at) }}
                </span>
                <span v-if="s.last_scan_error" class="max-w-xs truncate text-danger-text"
                      :title="s.last_scan_error">
                  {{ s.last_scan_error }}
                </span>
              </div>
              <div v-if="isRunning(s)" class="mt-1 w-full">
                <div class="h-1 w-full overflow-hidden rounded bg-surface-2"
                     role="progressbar"
                     :aria-valuemin="0"
                     :aria-valuemax="100"
                     :aria-valuenow="scanPercent(s)">
                  <div class="h-1 rounded bg-primary"
                       :style="{ width: scanPercent(s) + '%' }"></div>
                </div>
                <div class="mt-1 text-xs text-ink-2">
                  <template v-if="s.phase === 'clustering'">
                    扫描已完成，正在对人脸做增量聚类...
                  </template>
                  <template v-else>
                    {{ s.processed_files ?? 0 }} / {{ s.total_files ?? 0 }} ({{ scanPercent(s) }}%)
                    <span v-if="s.current_path" class="ml-2 truncate" :title="s.current_path">
                      {{ s.current_path }}
                    </span>
                  </template>
                </div>
              </div>
            </li>
          </ul>
        </section>

        <!-- P8: 图片缓存占用——按需统计（遍历可能涉及数万文件），导航入口已在头部菜单中 -->
        <section>
          <h2 class="mb-2 text-sm font-medium text-ink-2">图片缓存</h2>
          <div data-testid="thumb-cache-row"
               class="flex flex-wrap items-center gap-x-3 gap-y-2 rounded-lg bg-surface p-4 text-xs text-ink-2">
            <button v-if="!usage" type="button"
                    data-testid="thumb-usage-trigger"
                    class="inline-flex items-center rounded border border-line-strong bg-surface px-2 py-1 text-xs text-ink-2 hover:bg-surface-2 disabled:opacity-50"
                    :disabled="usageLoading"
                    @click="loadUsage">
              {{ usageLoading ? "正在统计..." : "统计缓存占用空间" }}
            </button>
            <template v-else>
              <span class="text-sm font-medium text-ink">
                {{ formatBytes(usage.bytes) }}
                <span class="ml-1 font-normal text-ink-2">
                  · {{ usage.files.toLocaleString() }} 个文件
                </span>
              </span>
              <button type="button"
                      data-testid="thumb-usage-rerun"
                      class="inline-flex items-center rounded bg-surface-3 px-2 py-1 text-xs hover:bg-surface-4 disabled:opacity-50"
                      :disabled="usageLoading"
                      @click="loadUsage">
                {{ usageLoading ? "正在统计..." : "重新统计" }}
              </button>
            </template>
            <button type="button"
                    data-testid="thumb-purge"
                    class="ml-auto inline-flex items-center rounded bg-surface-3 px-2 py-1 text-xs hover:bg-surface-4 disabled:opacity-50"
                    :disabled="purging || usageLoading"
                    @click="purgeThumbCache">
              {{ purging ? "清理中..." : "清理图片缓存" }}
            </button>
            <span v-if="usageError" class="basis-full text-danger-text">{{ usageError }}</span>
            <span v-if="purgeError" class="basis-full text-danger-text">{{ purgeError }}</span>
            <span v-else-if="purgeDone" class="basis-full text-success">
              已清理，缓存图片将在下次浏览时自动重新生成
            </span>
          </div>
        </section>

        <!-- Recent audit：默认折叠，点击标题旁按钮展开（样式与 AdminLuts 分组折叠一致） -->
        <section>
          <h2 class="mb-2 flex items-center gap-2 text-sm font-medium text-ink-2">
            <button type="button"
                    data-testid="audit-toggle"
                    class="flex h-6 w-6 items-center justify-center rounded bg-surface-2 text-ink hover:bg-surface-3"
                    :aria-expanded="auditExpanded"
                    :aria-label="auditExpanded ? '折叠审计记录' : '展开审计记录'"
                    @click="auditExpanded = !auditExpanded">
              {{ auditExpanded ? "▼" : "▶" }}
            </button>
            <span>最近审计 (20 条)</span>
            <router-link to="/admin/audit" class="ml-auto text-xs text-primary-text hover:underline">
              查看全部 →
            </router-link>
          </h2>
          <div v-if="auditExpanded">
            <div v-if="data.recent_audit.length === 0" class="text-sm text-ink-2" role="status">
              暂无审计记录
            </div>
            <ul v-else class="divide-y divide-line rounded-lg bg-surface">
              <li v-for="a in data.recent_audit" :key="a.id"
                  class="flex flex-col gap-1 p-3 text-sm sm:flex-row sm:items-baseline sm:gap-4">
                <span class="w-32 shrink-0 text-xs text-ink-muted">{{ formatTs(a.ts) }}</span>
                <span class="w-24 shrink-0 font-medium">{{ auditActionLabel(a.action) }}</span>
                <span class="w-36 shrink-0 truncate text-xs text-ink-2"
                      :title="a.actor_ip">{{ a.actor_ip }}</span>
                <span class="min-w-0 flex-1 truncate text-xs text-ink-2"
                      :title="auditDetailText(a)">
                  {{ auditDetailText(a) }}
                </span>
              </li>
            </ul>
          </div>
        </section>

      </template>
    </main>
  </div>
</template>

<script setup lang="ts">
import { onMounted, onUnmounted, ref } from "vue"
import AppHeader from "../components/AppHeader.vue"
import { apiGet, apiPost, HttpError } from "../api"
import { auditActionLabel } from "../utils/audit"
import AnalyticsPanel from "../components/charts/AnalyticsPanel.vue"
import TagStatsPanel from "../components/charts/TagStatsPanel.vue"

interface Stats {
  images: number
  galleries: number
  roots: number
  users: number
}

interface ScanStatus {
  root_id: number
  gallery_id: number
  label: string
  absolute_path: string
  enabled: boolean
  status: string
  last_scan_at: number | null
  last_scan_status: string | null
  last_scan_error: string | null
  phase?: string
  total_files?: number
  processed_files?: number
  current_path?: string | null
  started_at?: number | null
}

interface AuditEntry {
  id: number
  ts: number
  actor_user_id: number | null
  actor_ip: string
  action: string
  target: string | null
  detail: string | null
}

interface ThumbCache {
  bytes: number
  files: number
}

interface StatusResponse {
  stats: Stats
  scan_statuses: ScanStatus[]
  recent_audit: AuditEntry[]
}

const data = ref<StatusResponse | null>(null)
const loading = ref(true)
const error = ref("")

// 最近审计默认收起，避免 20 行记录把概览页撑得过长
const auditExpanded = ref(false)

async function loadStatus(silent = false) {
  if (!silent) loading.value = true
  try {
    data.value = await apiGet<StatusResponse>("/api/admin/status")
  } catch (err) {
    error.value = (err as HttpError).message || "加载失败"
  } finally {
    if (!silent) loading.value = false
  }
  schedulePoll()
}

// ---- 图片缓存：按需统计 + 清理 ----
// 只删服务端 .cache/thumbnails，不碰原图；下次浏览时按新代码懒重新生成。
// 注意：浏览器对缩略图是 immutable 长缓存，清理后用户仍需硬刷新一次。
const usage = ref<ThumbCache | null>(null)
const usageLoading = ref(false)
const usageError = ref("")
const purging = ref(false)
const purgeError = ref("")
const purgeDone = ref(false)

async function loadUsage() {
  usageLoading.value = true
  usageError.value = ""
  try {
    usage.value = await apiGet<ThumbCache>("/api/admin/thumb-cache/usage")
  } catch (err) {
    usageError.value = (err as HttpError).message || "统计失败"
  } finally {
    usageLoading.value = false
  }
}

async function purgeThumbCache() {
  if (!window.confirm(
    "确定清空图片缓存？\n\n不会删除任何原图；下次浏览照片时缓存会自动重新生成（首次加载会稍慢）。",
  )) return
  purging.value = true
  purgeError.value = ""
  purgeDone.value = false
  try {
    await apiPost("/api/admin/thumb-cache/purge")
    // 服务端 purge 后把统计直接记零；前端同步显示，无需再遍历一次
    usage.value = { bytes: 0, files: 0 }
    purgeDone.value = true
    // 静默刷新，让审计列表出现本次 thumb_cache_purge 记录
    await loadStatus(true)
  } catch (err) {
    purgeError.value = (err as HttpError).message || "清理失败"
  } finally {
    purging.value = false
  }
}

let pollTimer: ReturnType<typeof setTimeout> | null = null

function anyScanRunning(): boolean {
  return data.value?.scan_statuses.some(
    (s) => s.status === "queued" || s.status === "running",
  ) ?? false
}

function schedulePoll() {
  if (pollTimer !== null) {
    clearTimeout(pollTimer)
    pollTimer = null
  }
  if (anyScanRunning()) {
    pollTimer = setTimeout(() => {
      void loadStatus(true)
    }, 2000)
  }
}

function isRunning(s: ScanStatus): boolean {
  return s.status === "queued" || s.status === "running"
}

function scanPercent(s: ScanStatus): number {
  if (!s.total_files || s.total_files <= 0) return 0
  return Math.round(((s.processed_files ?? 0) / s.total_files) * 100)
}

onMounted(() => {
  void loadStatus()
})

onUnmounted(() => {
  if (pollTimer !== null) clearTimeout(pollTimer)
})

// ---- display helpers ----

const SCAN_STATUS_LABELS: Record<string, string> = {
  idle: "空闲",
  queued: "排队中",
  running: "扫描中",
}

function scanStatusLabel(status: string): string {
  return SCAN_STATUS_LABELS[status] ?? status
}

function scanStatusClass(status: string): string {
  switch (status) {
    case "running":
      return "text-primary-text"
    case "queued":
      return "text-warning"
    case "idle":
      return "text-success"
    default:
      return "text-ink-2"
  }
}

function auditDetailText(a: AuditEntry): string {
  // Combine target and detail into a single string so the tooltip and
  // visible column show the same content even when the row is truncated.
  const parts: string[] = []
  if (a.target) parts.push(a.target)
  if (a.detail) parts.push(a.detail)
  return parts.join(" · ")
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  const units = ["KB", "MB", "GB", "TB"]
  let value = bytes
  let i = -1
  do {
    value /= 1024
    i++
  } while (value >= 1024 && i < units.length - 1)
  return `${value.toFixed(value < 10 ? 1 : 0)} ${units[i]}`
}

function formatTs(ts: number): string {
  // Server timestamps are Unix seconds; render as YYYY-MM-DD HH:mm:ss in
  // the viewer's local timezone.
  const d = new Date(ts * 1000)
  const pad = (n: number) => String(n).padStart(2, "0")
  return (
    d.getFullYear() + "-" + pad(d.getMonth() + 1) + "-" + pad(d.getDate()) +
    " " + pad(d.getHours()) + ":" + pad(d.getMinutes()) + ":" + pad(d.getSeconds())
  )
}
</script>
