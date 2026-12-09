import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest"
import { defineComponent } from "vue"
import { flushPromises, mount } from "@vue/test-utils"
import { createMemoryHistory, createRouter } from "vue-router"
import { createPinia, setActivePinia } from "pinia"
import TimelineView from "../views/TimelineView.vue"
import TimelineStrip from "../components/timeline/TimelineStrip.vue"
import PaginationBar from "../components/PaginationBar.vue"
import { useAuthStore } from "../stores/auth"

beforeAll(() => {
  vi.stubGlobal("ResizeObserver", class {
    observe() {} unobserve() {} disconnect() {}
  })
})

const TREE = {
  years: [
    { year: 2023, count: 1, months: [
      { month: 5, count: 1, days: [{ day: 1, count: 1 }] }] },
    { year: 2024, count: 4, months: [
      { month: 3, count: 3, days: [{ day: 11, count: 1 }, { day: 12, count: 2 }] },
      { month: 4, count: 1, days: [{ day: 1, count: 1 }] }] },
  ],
  unknown_count: 2,
}

function dayImage(id: number, date: string, over: Record<string, unknown> = {}) {
  return {
    id, filename: `p${id}.jpg`, width: 400, height: 300, sha1: `s${id}`,
    taken_at: Date.parse(`${date}T01:00:00`) / 1000, size_bytes: 100,
    mtime: 1700000000, is_raw: false, scene_major: null, scene_minor: null,
    gallery_id: 7, root_id: 9, gallery_name: "家庭", folder_path: "2024",
    ...over,
  }
}

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  })
}

// PhotoSwipe 依赖真实 DOM 布局，jsdom 不可用；与 person-cluster-view.spec.ts 同模式打桩
const LightboxStub = defineComponent({
  name: "ImageLightbox",
  props: ["items", "startId", "locationResolver"],
  emits: ["close", "change", "deleted", "viewInFolder"],
  template: `<div class="lb-stub" />`,
})

async function mountView(startQuery: Record<string, string> = {}) {
  const fetchFn = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const u = String(input)
    const method = init?.method ?? "GET"
    if (method === "POST" && u.includes("/api/download-batch")) {
      return json({ ticket: "t1", filename: "f.zip", count: 1 })
    }
    if (method === "POST" && u.includes("/api/images/batch-delete")) {
      return json({ deleted: [], failed: [] })
    }
    if (u.includes("/api/timeline/tree")) return json(TREE)
    if (u.includes("unknown=1")) {
      return json({ items: [dayImage(99, "2024-03-12", { taken_at: null })],
                    total: 1, page: 1, page_size: 200 })
    }
    if (u.includes("date=2024-03-12")) {
      const page = u.includes("page=2") ? 2 : 1
      return json({
        items: [dayImage(10 + page, "2024-03-12"), dayImage(20 + page, "2024-03-12")],
        total: 201, page, page_size: 200,
      })
    }
    if (u.includes("date=2024-04-01")) {
      return json({ items: [dayImage(30, "2024-04-01")], total: 1, page: 1, page_size: 200 })
    }
    return json({ items: [], total: 0, page: 1, page_size: 200 })
  })
  vi.stubGlobal("fetch", fetchFn)
  setActivePinia(createPinia())
  const auth = useAuthStore()
  auth.$patch({ user: { id: 1, username: "u", role: "admin",
                        access_scope: "lan_only", download_batch_limit: 100 } })
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [
      { path: "/timeline", component: TimelineView },
      { path: "/galleries/:gid/r/:rid/:path(.*)*", component: { template: "<div/>" } },
    ],
  })
  await router.push({ path: "/timeline", query: startQuery })
  localStorage.clear()
  const w = mount(TimelineView, {
    global: { plugins: [router], stubs: { ImageLightbox: LightboxStub } },
  })
  await flushPromises()
  await flushPromises()
  return { w, router, fetchFn }
}

describe("TimelineView 下钻与 URL 状态", () => {
  beforeEach(() => {
    vi.unstubAllGlobals()
    vi.stubGlobal("ResizeObserver", class {
      observe() {} unobserve() {} disconnect() {}
    })
    localStorage.clear()
  })

  it("无 query 时默认选中最近一天并写入 URL，渲染三级条带与计数", async () => {
    const { w, router } = await mountView()
    expect(router.currentRoute.value.query.date).toBe("2024-04-01")
    const strips = w.findAllComponents(TimelineStrip)
    expect(strips).toHaveLength(3)
    const yearText = strips[0].text()
    expect(yearText).toContain("2024")
    expect(yearText).toContain("4")
    expect(yearText).toContain("未知日期")
    expect(yearText).toContain("2")
    // 当日网格：文件名层默认关，断言走常驻 img[alt] 而非叠加文本
    expect(w.findAll(".lb-cell-filename").length).toBe(0)
    expect(w.findAll("img").some((im) => im.attributes("alt") === "p30.jpg")).toBe(true)
  })

  it("点年展开月、点月展开日、点日切换日期并重拉", async () => {
    const { w, router } = await mountView()
    const strips = w.findAllComponents(TimelineStrip)
    const year2023 = strips[0].findAll("button").find((b) => b.text().includes("2023"))!
    await year2023.trigger("click")
    await flushPromises()
    // 月条带出现 5月
    expect(w.findAllComponents(TimelineStrip)[1].text()).toContain("5月")
    await w.findAllComponents(TimelineStrip)[1].findAll("button")[0].trigger("click")
    await flushPromises()
    expect(w.findAllComponents(TimelineStrip)[2].text()).toContain("1")
    await w.findAllComponents(TimelineStrip)[2].findAll("button")[0].trigger("click")
    await flushPromises()
    expect(router.currentRoute.value.query.date).toBe("2023-05-01")
  })

  it("未知日期 chip：写 unknown=1 且收起月/日条带", async () => {
    const { w, router } = await mountView()
    const unknownChip = w.findAllComponents(TimelineStrip)[0]
      .findAll("button").find((b) => b.text().includes("未知日期"))!
    await unknownChip.trigger("click")
    await flushPromises()
    expect(router.currentRoute.value.query.unknown).toBe("1")
    expect(w.findAllComponents(TimelineStrip)).toHaveLength(1)
    expect(w.findAll("img").some((im) => im.attributes("alt") === "p99.jpg")).toBe(true)
  })

  it("total 201 出现分页；翻页拉 page=2", async () => {
    const { w } = await mountView({ date: "2024-03-12" })
    await flushPromises()
    expect(w.findAllComponents(PaginationBar).length).toBe(1)
    const next = w.findAll("button").find((b) => b.text() === "下一页")!
    await next.trigger("click")
    await flushPromises()
    expect(w.findAll("img").some((im) => im.attributes("alt") === "p12.jpg")).toBe(true)
  })

  it("query 日期在树中不存在：显示空状态且不改写 URL", async () => {
    const { w, router } = await mountView({ date: "2020-01-01" })
    await flushPromises()
    expect(router.currentRoute.value.query.date).toBe("2020-01-01")
    expect(w.text()).toContain("没有照片")
  })

  it("树加载失败显示重试按钮", async () => {
    vi.stubGlobal("fetch", vi.fn(async () =>
      new Response("x", { status: 500 })))
    setActivePinia(createPinia())
    useAuthStore().$patch({ user: { id: 1, username: "u", role: "admin",
                                    access_scope: "lan_only", download_batch_limit: 100 } })
    const router = createRouter({
      history: createMemoryHistory(),
      routes: [{ path: "/timeline", component: TimelineView }],
    })
    await router.push("/timeline")
    const w = mount(TimelineView, { global: { plugins: [router] } })
    await flushPromises()
    expect(w.text()).toContain("重试")
  })

  it("当日图片页 500：错误面板可经重试恢复网格（树成功）", async () => {
    // 重试前所有 /api/timeline/images 请求均 500；翻开关后后续请求成功。
    // 用标志位而非一次性计数：挂载期 watcher 与 init 可能各发一次图片请求，
    // 标志位保证重试前的每次请求都确定失败、与调用次数无关。
    let imagesFail = true
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      const u = String(input)
      if (u.includes("/api/timeline/images")) {
        if (imagesFail) return new Response("x", { status: 500 })
        return json({
          items: [dayImage(11, "2024-03-12"), dayImage(21, "2024-03-12")],
          total: 201, page: 1, page_size: 200,
        })
      }
      if (u.includes("/api/timeline/tree")) return json(TREE)
      return json({ items: [], total: 0, page: 1, page_size: 200 })
    }))
    setActivePinia(createPinia())
    useAuthStore().$patch({ user: { id: 1, username: "u", role: "admin",
                                    access_scope: "lan_only", download_batch_limit: 100 } })
    const router = createRouter({
      history: createMemoryHistory(),
      routes: [{ path: "/timeline", component: TimelineView }],
    })
    await router.push({ path: "/timeline", query: { date: "2024-03-12" } })
    const w = mount(TimelineView, { global: { plugins: [router] } })
    await flushPromises()
    await flushPromises()
    expect(w.find('[role="alert"]').exists()).toBe(true)
    const retry = w.findAll("button").find((b) => b.text() === "重试")!
    expect(retry).toBeTruthy()

    imagesFail = false
    await retry.trigger("click")
    await flushPromises()
    await flushPromises()
    expect(w.find('[role="alert"]').exists()).toBe(false)
    expect(w.findAll("img").some((im) => im.attributes("alt") === "p11.jpg")).toBe(true)
  })

  it("选择模式：勾选累计并发起批量下载", async () => {
    const { w, fetchFn } = await mountView({ date: "2024-03-12" })
    await flushPromises()
    // 2024-03-12 第 1 页 mock 返回 id 11、21
    const selectBtn = w.findAll("button").find((b) => b.text() === "选择")!
    await selectBtn.trigger("click")
    expect(w.text()).toContain("已选 0 项")
    await w.find(".lb-grid-cell button").trigger("click")
    await flushPromises()
    expect(w.text()).toContain("已选 1 项")
    const dl = w.findAll("button").find((b) => b.text().includes("下载 ZIP"))!
    await dl.trigger("click")
    await flushPromises()
    const post = fetchFn.mock.calls.find((c) =>
      String(c[0]).includes("/api/download-batch"))
    expect(post).toBeTruthy()
    expect(JSON.parse((post![1] as RequestInit).body as string)).toEqual({ image_ids: [11] })
  })

  it("切换日期/未知态时退出选择模式并清空选择", async () => {
    const { w } = await mountView({ date: "2024-03-12" })
    await flushPromises()
    const selectBtn = w.findAll("button").find((b) => b.text() === "选择")!
    await selectBtn.trigger("click")
    await w.find(".lb-grid-cell button").trigger("click")
    await flushPromises()
    expect(w.text()).toContain("已选 1 项")
    // 同年条带点「未知日期」切换上下文（与未知日期用例同一导航路径）
    const unknownChip = w.findAllComponents(TimelineStrip)[0]
      .findAll("button").find((b) => b.text().includes("未知日期"))!
    await unknownChip.trigger("click")
    await flushPromises()
    // 底部浮动工具条与「已选 N 项」一并消失，选择入口按钮回归
    expect(w.text()).not.toContain("已选")
    expect(w.findAll("button").some((b) => b.text() === "选择")).toBe(true)
  })

  it("换日加载期间保留旧网格，避免文档高度骤变导致滚动跳动", async () => {
    // 第二个日期的请求受控挂起，用于观察 loading 期间 DOM 是否卸载旧网格
    let resolvePending: (r: Response) => void = () => {}
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      const u = String(input)
      if (u.includes("/api/timeline/tree")) return json(TREE)
      if (u.includes("date=2024-03-12")) {
        return json({
          items: [dayImage(11, "2024-03-12"), dayImage(21, "2024-03-12")],
          total: 2, page: 1, page_size: 200,
        })
      }
      if (u.includes("date=2024-04-01")) {
        return new Promise<Response>((res) => { resolvePending = res })
      }
      return json({ items: [], total: 0, page: 1, page_size: 200 })
    }))
    setActivePinia(createPinia())
    useAuthStore().$patch({ user: { id: 1, username: "u", role: "admin",
                                    access_scope: "lan_only", download_batch_limit: 100 } })
    const router = createRouter({
      history: createMemoryHistory(),
      routes: [{ path: "/timeline", component: TimelineView }],
    })
    await router.push({ path: "/timeline", query: { date: "2024-03-12" } })
    const w = mount(TimelineView, {
      global: { plugins: [router], stubs: { ImageLightbox: LightboxStub } },
    })
    await flushPromises()
    await flushPromises()
    expect(w.findAll("img").some((im) => im.attributes("alt") === "p11.jpg")).toBe(true)

    await router.replace({ query: { date: "2024-04-01" } })
    await flushPromises()
    // 请求未决：旧网格必须仍在（旧实现会用一行“加载中”替换，img 全部消失）
    expect(w.findAll("img").some((im) => im.attributes("alt") === "p11.jpg")).toBe(true)
    expect(w.text()).not.toContain("该日期没有照片")

    resolvePending(json({ items: [dayImage(30, "2024-04-01")], total: 1, page: 1, page_size: 200 }))
    await flushPromises()
    await flushPromises()
    expect(w.findAll("img").some((im) => im.attributes("alt") === "p30.jpg")).toBe(true)
    expect(w.findAll("img").some((im) => im.attributes("alt") === "p11.jpg")).toBe(false)
  })

  it("灯箱：打开同步 image query，viewInFolder 跳普通浏览页", async () => {
    const { w, router } = await mountView({ date: "2024-04-01" })
    await flushPromises()
    await w.find(".lb-grid-cell button").trigger("click")
    await flushPromises()
    expect(router.currentRoute.value.query.image).toBe("30")
    const lb = w.findComponent(LightboxStub)
    expect(lb.exists()).toBe(true)
    lb.vm.$emit("viewInFolder", lb.props("items")[0])
    await flushPromises()
    expect(router.currentRoute.value.path).toBe("/galleries/7/r/9/2024")
  })
})
