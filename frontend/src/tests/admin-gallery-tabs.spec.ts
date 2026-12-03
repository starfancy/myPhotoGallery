import { beforeEach, describe, expect, it, vi } from "vitest"
import { flushPromises, mount } from "@vue/test-utils"
import { createMemoryHistory, createRouter, type Router } from "vue-router"
import { createPinia, setActivePinia } from "pinia"
import AdminGalleryList from "../views/AdminGalleryList.vue"

const GALLERIES = [
  { id: 1, name: "Home", description: null, root_count: 1, image_count: 10 },
]

function response(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  })
}

function makeRouter(): Router {
  return createRouter({
    history: createMemoryHistory(),
    routes: [
      { path: "/admin/galleries", component: AdminGalleryList },
      { path: "/admin/galleries/:gid", component: { template: "<div />" } },
    ],
  })
}

function stubFetch() {
  const fetchFn = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : (input as Request).url ?? String(input)
    const method = init?.method ?? "GET"
    if (url.startsWith("/api/admin/galleries") && method === "GET") {
      return response(GALLERIES)
    }
    if (url.startsWith("/api/trash") && method === "GET") {
      return response({ entries: [], next_cursor: null })
    }
    return response({ error: { code: "not_found", message: "not mocked" } }, 404)
  })
  vi.stubGlobal("fetch", fetchFn)
  return fetchFn
}

async function mountAt(path: string) {
  const router = makeRouter()
  await router.push(path)
  const w = mount(AdminGalleryList, {
    global: { plugins: [createPinia(), router] },
  })
  await flushPromises()
  return { w, router }
}

function tabs(w: ReturnType<typeof mount>) {
  return w.findAll('button[role="tab"]')
}

describe("AdminGalleryList 标签壳", () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    vi.unstubAllGlobals()
  })

  it("默认显示图库标签，不挂载回收站、不请求 /api/trash", async () => {
    const fetchFn = stubFetch()
    const { w } = await mountAt("/admin/galleries")

    const tabButtons = tabs(w)
    expect(tabButtons.map((b) => b.text())).toEqual(["图库", "回收站"])
    expect(tabButtons[0].attributes("aria-selected")).toBe("true")
    expect(tabButtons[1].attributes("aria-selected")).toBe("false")

    // 图库面板挂载
    expect(w.text()).toContain("新建图库")
    // 回收站面板未挂载
    expect(w.text()).not.toContain("回收站为空")
    const trashCalls = fetchFn.mock.calls.filter((c) =>
      String(c[0]).startsWith("/api/trash"),
    )
    expect(trashCalls).toHaveLength(0)
  })

  it("点击回收站标签后切换面板、URL 带 ?tab=trash 并请求回收站接口", async () => {
    const fetchFn = stubFetch()
    const { w, router } = await mountAt("/admin/galleries")

    await tabs(w)[1].trigger("click")
    await flushPromises()

    expect(router.currentRoute.value.path).toBe("/admin/galleries")
    expect(router.currentRoute.value.query.tab).toBe("trash")
    expect(tabs(w)[1].attributes("aria-selected")).toBe("true")
    expect(tabs(w)[0].attributes("aria-selected")).toBe("false")

    // 回收站面板挂载、图库面板卸载
    expect(w.text()).toContain("回收站为空")
    expect(w.text()).not.toContain("新建图库")
    const trashCalls = fetchFn.mock.calls.filter((c) =>
      String(c[0]).startsWith("/api/trash"),
    )
    expect(trashCalls.length).toBeGreaterThan(0)
  })

  it("从回收站标签切回图库时清除 tab query", async () => {
    stubFetch()
    const { w, router } = await mountAt("/admin/galleries")

    await tabs(w)[1].trigger("click")
    await flushPromises()
    expect(router.currentRoute.value.query.tab).toBe("trash")

    await tabs(w)[0].trigger("click")
    await flushPromises()
    expect(router.currentRoute.value.query.tab).toBeUndefined()
    expect(w.text()).toContain("新建图库")
    expect(w.text()).not.toContain("回收站为空")
  })

  it("深链 ?tab=trash 进入时直接挂载回收站面板", async () => {
    stubFetch()
    const { w, router } = await mountAt("/admin/galleries?tab=trash")

    expect(router.currentRoute.value.query.tab).toBe("trash")
    expect(tabs(w)[1].attributes("aria-selected")).toBe("true")
    expect(w.text()).toContain("回收站为空")
    expect(w.text()).not.toContain("新建图库")
  })

  it("未知 tab 值回退到图库标签", async () => {
    stubFetch()
    const { w } = await mountAt("/admin/galleries?tab=nope")

    expect(tabs(w)[0].attributes("aria-selected")).toBe("true")
    expect(w.text()).toContain("新建图库")
  })
})
