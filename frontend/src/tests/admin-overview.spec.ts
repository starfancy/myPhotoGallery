import { beforeEach, describe, expect, it, vi } from "vitest"
import { flushPromises, mount } from "@vue/test-utils"
import { createPinia, setActivePinia } from "pinia"
import { createMemoryHistory, createRouter } from "vue-router"
import AdminOverview from "../views/AdminOverview.vue"

// Router is required because AdminOverview renders <router-link to="/galleries">
// and AppHeader's useRouter() would otherwise fail to inject.
function makeRouter() {
  return createRouter({
    history: createMemoryHistory(),
    routes: [
      { path: "/", component: { template: "<div />" } },
      { path: "/galleries", component: { template: "<div />" } },
      { path: "/admin", component: { template: "<div />" } },
      { path: "/admin/galleries", component: { template: "<div />" } },
      { path: "/admin/users", component: { template: "<div />" } },
    ],
  })
}

function mountView() {
  return mount(AdminOverview, {
    global: { plugins: [createPinia(), makeRouter()] },
  })
}

// 分析面板会独立请求 /api/admin/analytics；测试中给它一个空库 payload，
// 让面板安静地渲染空态，不干扰对状态页的断言。
const EMPTY_ANALYTICS = {
  total: 0, with_exif: 0, without_taken_at: 0,
  makes: [], cameras: [], focal_ranges: [], apertures: [], months: [],
}

function jsonResponse(payload: unknown, status = 200) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { "content-type": "application/json" },
  })
}

// 签名保持与旧 mockStatus 兼容：现有错误用例以 mockStatus(payload, 403) 调用。
// thumbUsage 仅在点击「统计缓存占用空间」按钮时才会被请求。
function mockStatus(
  payload: unknown,
  status = 200,
  analytics: unknown = EMPTY_ANALYTICS,
  thumbUsage: unknown = { bytes: 0, files: 0 },
) {
  vi.stubGlobal(
    "fetch",
    vi.fn().mockImplementation((url: string) =>
      Promise.resolve(jsonResponse(
        String(url).includes("/api/admin/analytics") && status === 200
          ? analytics
          : String(url).includes("/api/admin/thumb-cache/usage")
            ? thumbUsage
            : String(url).includes("/api/tags/stats")
              ? { majors: [] }
              : payload,
        status,
      )),
    ),
  )
}

const FULL_PAYLOAD = {
  stats: { images: 1234, galleries: 3, roots: 5, users: 2 },
  scan_statuses: [
    {
      root_id: 1,
      gallery_id: 1,
      label: "Main",
      absolute_path: "/photos",
      enabled: true,
      status: "idle",
      last_scan_at: 1_700_000_000,
      last_scan_status: "ok",
      last_scan_error: null,
    },
    {
      root_id: 2,
      gallery_id: 1,
      label: "Broken",
      absolute_path: "/gone",
      enabled: true,
      status: "idle",
      last_scan_at: null,
      last_scan_status: "error",
      last_scan_error: "path unreadable",
    },
  ],
  recent_audit: [
    {
      id: 10,
      ts: 1_700_000_100,
      actor_user_id: 1,
      actor_ip: "127.0.0.1",
      action: "gallery_create",
      target: "gallery:1",
      detail: "name=Home",
    },
    {
      id: 9,
      ts: 1_700_000_050,
      actor_user_id: null,
      actor_ip: "127.0.0.1",
      action: "scan_start",
      target: "root:1",
      detail: null,
    },
  ],
}

describe("AdminOverview", () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    vi.unstubAllGlobals()
    vi.useRealTimers()
  })

  it("shows loading state before fetch resolves", () => {
    // Never-resolving fetch keeps the view in the loading state.
    vi.stubGlobal("fetch", vi.fn().mockReturnValue(new Promise(() => {})))
    const w = mountView()
    expect(w.text()).toContain("加载中")
  })

  it("renders stats, scan statuses, and recent audit on success", async () => {
    mockStatus(FULL_PAYLOAD)
    const w = mountView()
    await flushPromises()

    // Stats: assert the number renders in any common locale form
    // (en-US: "1,234", zh-CN: "1,234", de: "1.234", CI-safe fallback: "1234").
    const t = w.text()
    expect(t).toMatch(/1[,. ]?234/)
    expect(t).toContain("图片")
    expect(t).toContain("图库")
    expect(t).toContain("根目录")
    expect(t).toContain("用户")

    // Scan status list: labels + status text (Chinese) present.
    expect(w.text()).toContain("Main")
    expect(w.text()).toContain("/photos")
    expect(w.text()).toContain("空闲") // status=idle
    expect(w.text()).toContain("path unreadable") // error message shown

    // Recent audit is collapsed by default: expand before asserting rows.
    await w.find('[data-testid="audit-toggle"]').trigger("click")

    // Recent audit: Chinese action labels rendered.
    expect(w.text()).toContain("创建图库")
    expect(w.text()).toContain("开始扫描")
    expect(w.text()).toContain("gallery:1")
    expect(w.text()).toContain("name=Home")
  })

  it("最近审计默认折叠，点击切换按钮展开/收起", async () => {
    mockStatus(FULL_PAYLOAD)
    const w = mountView()
    await flushPromises()

    const toggle = w.find('[data-testid="audit-toggle"]')
    expect(toggle.exists()).toBe(true)
    expect(toggle.attributes("aria-expanded")).toBe("false")
    expect(toggle.attributes("aria-label")).toBe("展开审计记录")
    // 折叠时审计条目不渲染进 DOM
    expect(w.text()).not.toContain("创建图库")

    await toggle.trigger("click")
    expect(toggle.attributes("aria-expanded")).toBe("true")
    expect(toggle.attributes("aria-label")).toBe("折叠审计记录")
    expect(w.text()).toContain("创建图库")

    await toggle.trigger("click")
    expect(toggle.attributes("aria-expanded")).toBe("false")
    expect(w.text()).not.toContain("创建图库")
  })

  it("renders empty-state messages when there are no roots or audits", async () => {
    mockStatus({
      stats: { images: 0, galleries: 0, roots: 0, users: 1 },
      scan_statuses: [],
      recent_audit: [],
    })
    const w = mountView()
    await flushPromises()
    expect(w.text()).toContain("暂无根目录")
    // 审计空态也在折叠面板内，默认不可见
    expect(w.text()).not.toContain("暂无审计记录")
    await w.find('[data-testid="audit-toggle"]').trigger("click")
    expect(w.text()).toContain("暂无审计记录")
  })

  it("shows an error message when the API returns 4xx", async () => {
    mockStatus({ error: { code: "forbidden", message: "admin only" } }, 403)
    const w = mountView()
    await flushPromises()
    expect(w.text()).toContain("admin only")
  })

  it("shows an unknown action code verbatim when not in the label map", async () => {
    // Guards against silent fallback when the backend adds a new action.
    mockStatus({
      stats: { images: 0, galleries: 0, roots: 0, users: 1 },
      scan_statuses: [],
      recent_audit: [
        {
          id: 1,
          ts: 1_700_000_000,
          actor_user_id: null,
          actor_ip: "cli",
          action: "some_future_action",
          target: null,
          detail: null,
        },
      ],
    })
    const w = mountView()
    await flushPromises()
    await w.find('[data-testid="audit-toggle"]').trigger("click")
    expect(w.text()).toContain("some_future_action")
  })

  it("用户 stat card links to /admin/users (P4)", async () => {
    mockStatus(FULL_PAYLOAD)
    const w = mountView()
    await flushPromises()
    const userCard = w.find('[data-testid="users-stat-card"]')
    expect(userCard.exists()).toBe(true)
    expect(userCard.attributes("href")).toBe("/admin/users")
  })

  it("offers a usage button but does not fetch usage on mount", async () => {
    const fetchFn = vi.fn().mockImplementation((url: string) =>
      Promise.resolve(jsonResponse(
        String(url).includes("/api/admin/analytics") ? EMPTY_ANALYTICS : FULL_PAYLOAD,
      )))
    vi.stubGlobal("fetch", fetchFn)
    const w = mountView()
    await flushPromises()
    const usageCalls = fetchFn.mock.calls.filter(([url]) =>
      String(url).includes("/api/admin/thumb-cache/usage"))
    expect(usageCalls).toHaveLength(0)
    const btn = w.find('[data-testid="thumb-usage-trigger"]')
    expect(btn.exists()).toBe(true)
    expect(btn.text()).toContain("统计缓存占用空间")
    expect(w.text()).not.toContain("缩略图缓存：")
  })

  it("shows a counting indicator then usage info after the button is clicked", async () => {
    let resolveUsage: (v: Response) => void = () => {}
    const fetchFn = vi.fn().mockImplementation((url: string, init?: RequestInit) => {
      if (String(url).includes("/api/admin/thumb-cache/usage")) {
        return new Promise<Response>((resolve) => { resolveUsage = resolve })
      }
      return Promise.resolve(jsonResponse(
        String(url).includes("/api/admin/analytics") ? EMPTY_ANALYTICS : FULL_PAYLOAD,
      ))
    })
    vi.stubGlobal("fetch", fetchFn)
    const w = mountView()
    await flushPromises()

    await w.find('[data-testid="thumb-usage-trigger"]').trigger("click")
    await w.vm.$nextTick()
    expect(w.find('[data-testid="thumb-cache-row"]').text()).toContain("正在统计")

    resolveUsage(jsonResponse({ bytes: 166 * 1024 * 1024, files: 1826 }))
    await flushPromises()
    const row = w.find('[data-testid="thumb-cache-row"]')
    // 166 MiB（1024 进制）；formatBytes 一位小数取整后显示 166 MB
    expect(row.text()).toContain("166 MB")
    expect(row.text()).toContain("1,826")
    expect(w.find('[data-testid="thumb-usage-rerun"]').text()).toContain("重新统计")
  })

  it("shows zero usage after purging without a re-walk", async () => {
    const fetchFn = vi.fn().mockImplementation((url: string, init?: RequestInit) => {
      if (String(url).includes("/api/admin/thumb-cache/purge")) {
        return Promise.resolve(new Response(null, { status: 204 }))
      }
      return Promise.resolve(jsonResponse(
        String(url).includes("/api/admin/analytics") ? EMPTY_ANALYTICS : FULL_PAYLOAD,
      ))
    })
    vi.stubGlobal("fetch", fetchFn)
    vi.spyOn(window, "confirm").mockReturnValue(true)
    const w = mountView()
    await flushPromises()
    await w.find('[data-testid="thumb-purge"]').trigger("click")
    await flushPromises()
    expect(w.find('[data-testid="thumb-cache-row"]').text()).toContain("0 B")
  })

  it("no longer renders the bottom quick links (gallery/trash/users)", async () => {
    mockStatus({ ...FULL_PAYLOAD, thumb_cache: { bytes: 0, files: 0 } })
    const w = mountView()
    await flushPromises()
    // AppHeader admin dropdown is closed (v-if), so its items aren't in DOM.
    const t = w.text()
    expect(t).not.toContain("管理图库")
    expect(t).not.toContain("用户管理")
    expect(t).not.toContain("回收站")
  })

  it("colors the scan status by state (idle/queued/running)", async () => {
    mockStatus({
      stats: { images: 0, galleries: 0, roots: 0, users: 1 },
      scan_statuses: [
        { root_id: 1, gallery_id: 1, label: "A", absolute_path: "/a", enabled: true,
          status: "idle", last_scan_at: null, last_scan_status: null, last_scan_error: null },
        { root_id: 2, gallery_id: 1, label: "B", absolute_path: "/b", enabled: true,
          status: "queued", last_scan_at: null, last_scan_status: null, last_scan_error: null },
        { root_id: 3, gallery_id: 1, label: "C", absolute_path: "/c", enabled: true,
          status: "running", last_scan_at: null, last_scan_status: null, last_scan_error: null },
      ],
      recent_audit: [],
    })
    const w = mountView()
    await flushPromises()
    const html = w.html()
    // Every color class must appear somewhere in the rendered scan-list.
    expect(html).toContain("text-success")
    expect(html).toContain("text-warning")
    expect(html).toContain("text-primary-text")
  })

  it("formats timestamps as YYYY-MM-DD HH:mm:ss", async () => {
    mockStatus({
      stats: { images: 0, galleries: 0, roots: 0, users: 1 },
      scan_statuses: [],
      recent_audit: [
        {
          id: 1,
          ts: 1_700_000_000,
          actor_user_id: null,
          actor_ip: "127.0.0.1",
          action: "login_success",
          target: null,
          detail: null,
        },
      ],
    })
    const w = mountView()
    await flushPromises()
    await w.find('[data-testid="audit-toggle"]').trigger("click")
    // Locale-agnostic shape check (exact digits depend on tz).
    expect(w.text()).toMatch(/\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}/)
  })

  it("renders progress for a running root", async () => {
    mockStatus({
      stats: { images: 0, galleries: 0, roots: 0, users: 1 },
      scan_statuses: [
        {
          root_id: 1, gallery_id: 1, label: "Main", absolute_path: "/photos",
          enabled: true, status: "running", last_scan_at: null,
          last_scan_status: null, last_scan_error: null,
          phase: "hashing", total_files: 20, processed_files: 5,
          current_path: "a/b.jpg", started_at: 1_700_000_000,
        },
      ],
      recent_audit: [],
    })
    const w = mountView()
    await flushPromises()

    expect(w.text()).toContain("5 / 20")
    expect(w.text()).toContain("25%")
    expect(w.find('[role="progressbar"]').attributes("aria-valuenow")).toBe("25")
  })

  it("shows clustering phase instead of stale progress", async () => {
    mockStatus({
      stats: { images: 0, galleries: 0, roots: 0, users: 1 },
      scan_statuses: [
        {
          root_id: 1, gallery_id: 1, label: "Main", absolute_path: "/photos",
          enabled: true, status: "running", last_scan_at: null,
          last_scan_status: null, last_scan_error: null,
          phase: "clustering", total_files: 20, processed_files: 20,
          started_at: 1_700_000_000,
        },
      ],
      recent_audit: [],
    })
    const w = mountView()
    await flushPromises()

    expect(w.text()).toContain("正在对人脸做增量聚类")
    expect(w.text()).not.toContain("(100%)")
  })

  it("polls status while a scan is running and stops when idle", async () => {
    vi.useFakeTimers()
    const running = {
      stats: { images: 0, galleries: 0, roots: 0, users: 1 },
      scan_statuses: [
        { root_id: 1, gallery_id: 1, label: "Main", absolute_path: "/photos",
          enabled: true, status: "running", last_scan_at: null,
          last_scan_status: null, last_scan_error: null,
          total_files: 20, processed_files: 5 },
      ],
      recent_audit: [],
    }
    const idle = {
      stats: { images: 0, galleries: 0, roots: 0, users: 1 },
      scan_statuses: [
        { root_id: 1, gallery_id: 1, label: "Main", absolute_path: "/photos",
          enabled: true, status: "idle", last_scan_at: 1_700_000_000,
          last_scan_status: "ok", last_scan_error: null },
      ],
      recent_audit: [],
    }
    const statusSeq = [running, running, idle]
    let statusCalls = 0
    const fetchFn = vi.fn().mockImplementation((url: string) => {
      if (String(url).includes("/api/admin/analytics")) {
        return Promise.resolve(jsonResponse(EMPTY_ANALYTICS))
      }
      if (String(url).includes("/api/tags/stats")) {
        return Promise.resolve(jsonResponse({ majors: [] }))
      }
      return Promise.resolve(jsonResponse(statusSeq[statusCalls++]))
    })
    vi.stubGlobal("fetch", fetchFn)

    const w = mountView()
    await flushPromises()
    expect(statusCalls).toBe(1)

    vi.advanceTimersByTime(2000)
    await flushPromises()
    expect(statusCalls).toBe(2)

    vi.advanceTimersByTime(2000)
    await flushPromises()
    expect(statusCalls).toBe(3)

    vi.advanceTimersByTime(5000)
    await flushPromises()
    expect(statusCalls).toBe(3)

    w.unmount()
    // No fetch may fire after unmount even if timers advance.
    vi.advanceTimersByTime(5000)
    await flushPromises()
    expect(statusCalls).toBe(3)
  })
})
