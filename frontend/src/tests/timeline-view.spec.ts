import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest"
import { defineComponent } from "vue"
import { flushPromises, mount } from "@vue/test-utils"
import { createMemoryHistory, createRouter } from "vue-router"
import { createPinia, setActivePinia } from "pinia"
import TimelineView from "../views/TimelineView.vue"
import YearStrip from "../components/timeline/YearStrip.vue"
import MonthBlock from "../components/timeline/MonthBlock.vue"
import DayBlock from "../components/timeline/DayBlock.vue"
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
    if (u.includes("month=2024-03")) {
      return json({ items: [dayImage(40, "2024-03-12")],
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

describe("TimelineView 三级选择器与 URL 状态", () => {
  beforeEach(() => {
    vi.unstubAllGlobals()
    vi.stubGlobal("ResizeObserver", class {
      observe() {} unobserve() {} disconnect() {}
    })
    localStorage.clear()
  })

  it("无 query 默认最近一天：三级块齐全并写 date URL", async () => {
    const { w, router } = await mountView()
    expect(router.currentRoute.value.query.date).toBe("2024-04-01")
    expect(w.findComponent(YearStrip).exists()).toBe(true)
    expect(w.findComponent(MonthBlock).exists()).toBe(true)
    expect(w.findComponent(DayBlock).exists()).toBe(true)
    expect(w.findAll("img").some((im) => im.attributes("alt") === "p30.jpg")).toBe(true)
    // 月/日块同处一个 flex-wrap 容器，行宽不够可整体换行
    const layout = w.findAll("section").find((s) =>
      s.findComponent(MonthBlock).exists() && s.findComponent(DayBlock).exists())
    expect(layout).toBeUndefined()  // 两者各自是 section，被同一个 flex 父 div 包裹
    const monthSection = w.findComponent(MonthBlock).element.closest("div.flex.flex-wrap")
    expect(monthSection).not.toBeNull()
    expect(monthSection!.contains(w.findComponent(DayBlock).element)).toBe(true)
    // 月块按内容收宽（w-fit），轮廓贴合 12 月药丸不撑满整行；
    // shrink-0 防压缩、max-w-full 保证窄屏下收缩回容器不横向溢出
    const monthWrap = w.findComponent(MonthBlock).element.closest("section")!
    expect(monthWrap.className).toContain("w-fit")
    expect(monthWrap.className).toContain("shrink-0")
    expect(monthWrap.className).toContain("max-w-full")
  })

  it("点年进入年视图：写 year query、不请求图片、月块显日块隐", async () => {
    const { w, router, fetchFn } = await mountView()
    const callsBefore = fetchFn.mock.calls.filter((c) =>
      String(c[0]).includes("/api/timeline/images")).length
    const year2023 = w.findComponent(YearStrip).findAll("button")
      .find((b) => b.text().includes("2023"))!
    await year2023.trigger("click")
    await flushPromises()
    expect(router.currentRoute.value.query).toEqual({ year: "2023" })
    expect(w.findComponent(MonthBlock).exists()).toBe(true)
    expect(w.findComponent(DayBlock).exists()).toBe(false)
    expect(w.text()).toContain("请选择月份查看照片")
    expect(w.text()).not.toContain("没有照片")
    const callsAfter = fetchFn.mock.calls.filter((c) =>
      String(c[0]).includes("/api/timeline/images")).length
    expect(callsAfter).toBe(callsBefore)
  })

  it("年视图月块只有有照片的月可点；零照片月禁用", async () => {
    const { w } = await mountView({ year: "2023" })
    const months = w.findComponent(MonthBlock).findAll("button")
    expect(months).toHaveLength(12)
    expect(months[0].attributes("disabled")).toBeDefined()  // 一月无照片
    expect(months[4].attributes("disabled")).toBeUndefined() // 五月有照片
  })

  it("点月写 month query 展示整月；再点已选月从日视图回到月视图", async () => {
    const { w, router } = await mountView({ date: "2024-03-12" })
    await flushPromises()
    const mar = w.findComponent(MonthBlock).findAll("button")[2]
    expect(mar.attributes("aria-pressed")).toBe("true")
    await mar.trigger("click")
    await flushPromises()
    expect(router.currentRoute.value.query.month).toBe("2024-03")
    expect(router.currentRoute.value.query.date).toBeUndefined()
    expect(w.findAll("img").some((im) => im.attributes("alt") === "p40.jpg")).toBe(true)
    // 月视图：日块外框为柔蓝描边+淡蓝底选中态
    const frameCls = w.findComponent(DayBlock).find(".day-frame").classes().join(" ")
    expect(frameCls).toContain("border-primary/40")
    expect(frameCls).toContain("bg-primary/5")
  })

  it("点日写 date query；零照片日禁用不可点（经展开浮层）", async () => {
    const { w, router } = await mountView({ month: "2024-03" })
    await flushPromises()
    const dayBlock = w.findComponent(DayBlock)
    // 折叠态只有一周 + 展开按钮，默认无浮层
    expect(dayBlock.find("#day-popover").exists()).toBe(false)
    await dayBlock.find('[aria-label="展开完整日历"]').trigger("click")
    await flushPromises()
    const popButtons = dayBlock.findAll("#day-popover button[aria-pressed]")
    // 3 月 1 日无照片：浮层中禁用
    const day1 = popButtons.find((b) => b.attributes("aria-label")?.startsWith("1日"))!
    expect(day1.attributes("disabled")).toBeDefined()
    // 3 月 12 日有照片
    const day12 = popButtons.find((b) => b.attributes("aria-label")?.startsWith("12日"))!
    await day12.trigger("click")
    await flushPromises()
    expect(router.currentRoute.value.query.date).toBe("2024-03-12")
    expect(router.currentRoute.value.query.month).toBeUndefined()
    // 选中后浮层自动折叠
    expect(dayBlock.find("#day-popover").exists()).toBe(false)
  })

  it("?year= 深链反选年；不存在年份 12 月全禁用且不改 URL", async () => {
    const { w, router } = await mountView({ year: "1999" })
    expect(router.currentRoute.value.query.year).toBe("1999")
    const months = w.findComponent(MonthBlock).findAll("button")
    expect(months.every((b) => b.attributes("disabled") !== undefined)).toBe(true)
    expect(w.findComponent(DayBlock).exists()).toBe(false)
    expect(w.text()).toContain("请选择月份查看照片")
    expect(w.text()).not.toContain("没有照片")
  })

  it("多参并存按 date>month>year 归一", async () => {
    const first = await mountView({
      date: "2024-03-12", month: "2024-04", year: "2023",
    })
    expect(first.router.currentRoute.value.query.date).toBe("2024-03-12")
    const second = await mountView({ month: "2024-03", year: "2023" })
    expect(second.router.currentRoute.value.query.month).toBe("2024-03")
    expect(second.w.findComponent(DayBlock).exists()).toBe(true)
  })

  it("date query 反推日选中态：无 NaN，日药丸 aria-pressed 与上下文文案正确", async () => {
    const { w } = await mountView({ date: "2024-03-12" })
    await flushPromises()
    // 回归：selectedDay 正则缺捕获组导致 d[3]=undefined→NaN，日选中态失效、文案出现 NaN日
    expect(w.text()).not.toContain("NaN")
    expect(w.text()).toContain("2024年3月12日")
    const pressed = w.findComponent(DayBlock).findAll("button").filter(
      (b) => b.attributes("aria-pressed") === "true")
    expect(pressed).toHaveLength(1)
    expect(pressed[0].text()).toContain("12")
  })

  it("零照片 month query：空状态文案且不改 URL", async () => {
    const { w, router } = await mountView({ month: "2024-02" })
    await flushPromises()
    expect(router.currentRoute.value.query.month).toBe("2024-02")
    expect(w.text()).toContain("该月份没有照片")
  })

  it("query 日期在树中不存在：空状态且不改 URL", async () => {
    const { w, router } = await mountView({ date: "2020-01-01" })
    await flushPromises()
    expect(router.currentRoute.value.query.date).toBe("2020-01-01")
    expect(w.text()).toContain("没有照片")
  })

  it("未知日期：写 unknown=1，月/日块隐藏", async () => {
    const { w, router } = await mountView()
    const unknownChip = w.findComponent(YearStrip).findAll("button")
      .find((b) => b.text().includes("未知日期"))!
    await unknownChip.trigger("click")
    await flushPromises()
    expect(router.currentRoute.value.query.unknown).toBe("1")
    expect(w.findComponent(MonthBlock).exists()).toBe(false)
    expect(w.findComponent(DayBlock).exists()).toBe(false)
    expect(w.findAll("img").some((im) => im.attributes("alt") === "p99.jpg")).toBe(true)
  })

  it("total 201 出现分页；翻页拉 page=2", async () => {
    const { w } = await mountView({ date: "2024-03-12" })
    await flushPromises()
    expect(w.findComponent(PaginationBar).exists()).toBe(true)
    const next = w.findAll("button").find((b) => b.text() === "下一页")!
    await next.trigger("click")
    await flushPromises()
    expect(w.findAll("img").some((im) => im.attributes("alt") === "p12.jpg")).toBe(true)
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

  it("当日图片 500：错误面板可经重试恢复", async () => {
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
    imagesFail = false
    await retry.trigger("click")
    await flushPromises()
    await flushPromises()
    expect(w.find('[role="alert"]').exists()).toBe(false)
    expect(w.findAll("img").some((im) => im.attributes("alt") === "p11.jpg")).toBe(true)
  })

  it("选择模式：勾选累计并发起批量下载；切换上下文清空选择", async () => {
    const { w, fetchFn } = await mountView({ date: "2024-03-12" })
    await flushPromises()
    const selectBtn = w.findAll("button").find((b) => b.text() === "选择")!
    await selectBtn.trigger("click")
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

    // 切到未知日期：选择模式退出、选择集清空
    const unknownChip = w.findComponent(YearStrip).findAll("button")
      .find((b) => b.text().includes("未知日期"))!
    await unknownChip.trigger("click")
    await flushPromises()
    expect(w.text()).not.toContain("已选")
    expect(w.findAll("button").some((b) => b.text() === "选择")).toBe(true)
  })

  it("换日加载期间保留旧网格，避免文档高度骤变", async () => {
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
    expect(w.findAll("img").some((im) => im.attributes("alt") === "p11.jpg")).toBe(true)
    expect(w.text()).not.toContain("没有照片")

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
