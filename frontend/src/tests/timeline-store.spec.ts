import { beforeEach, describe, expect, it, vi } from "vitest"
import { createPinia, setActivePinia } from "pinia"
import { useTimelineStore } from "../stores/timeline"

const TREE = {
  years: [{
    year: 2024, count: 2,
    months: [{ month: 3, count: 2, days: [{ day: 12, count: 2 }] }],
  }],
  unknown_count: 1,
}

function json(body: unknown) {
  return new Response(JSON.stringify(body), {
    headers: { "content-type": "application/json" },
  })
}

beforeEach(() => {
  setActivePinia(createPinia())
  vi.unstubAllGlobals()
})

describe("timeline store", () => {
  it("fetchTree 拉树并保存", async () => {
    const fetchFn = vi.fn(async (_input: RequestInfo | URL) => json(TREE))
    vi.stubGlobal("fetch", fetchFn)
    const store = useTimelineStore()
    const t = await store.fetchTree()
    expect(t.unknown_count).toBe(1)
    expect(store.tree?.years[0].year).toBe(2024)
    expect(String(fetchFn.mock.calls[0][0])).toContain("/api/timeline/tree")
  })

  it("loadImages 同页命中缓存不重复请求，翻页带 page 参数", async () => {
    const fetchFn = vi.fn(async (input: RequestInfo | URL) => {
      const u = String(input)
      if (u.includes("/tree")) return json(TREE)
      if (u.includes("date=2024-03-12")) {
        const page = u.includes("page=2") ? 2 : 1
        return json({ items: [{ id: page }], total: 201, page, page_size: 200 })
      }
      return json({ items: [], total: 0, page: 1, page_size: 200 })
    })
    vi.stubGlobal("fetch", fetchFn)
    const store = useTimelineStore()
    const key = "date:2024-03-12"
    const r1 = await store.loadImages(key, 1)
    const r2 = await store.loadImages(key, 1)
    expect(r1).toEqual(r2)
    const r3 = await store.loadImages(key, 2)
    expect(r3.items[0].id).toBe(2)
    const urls = fetchFn.mock.calls.map((c) => String(c[0]))
    expect(urls.filter((u) => u.includes("date=2024-03-12")).length).toBe(2)
  })

  it("month key 走 month=YYYY-MM 参数且不带 date/unknown", async () => {
    const fetchFn = vi.fn(async (input: RequestInfo | URL) => {
      const u = String(input)
      expect(u).toContain("month=2024-03")
      expect(u).not.toContain("date=")
      expect(u).not.toContain("unknown=")
      return json({ items: [{ id: 7 }], total: 1, page: 1, page_size: 200 })
    })
    vi.stubGlobal("fetch", fetchFn)
    const store = useTimelineStore()
    const r = await store.loadImages("month:2024-03", 1)
    expect(r.items[0].id).toBe(7)
  })

  it("unknown key 走 unknown=1 参数", async () => {
    const fetchFn = vi.fn(async (input: RequestInfo | URL) => {
      const u = String(input)
      expect(u).toContain("unknown=1")
      return json({ items: [], total: 0, page: 1, page_size: 200 })
    })
    vi.stubGlobal("fetch", fetchFn)
    const store = useTimelineStore()
    await store.loadImages("unknown", 1)
  })

  it("LRU：超过 20 个 key 淘汰最旧条目", async () => {
    const fetchFn = vi.fn(async () =>
      json({ items: [], total: 0, page: 1, page_size: 200 }))
    vi.stubGlobal("fetch", fetchFn)
    const store = useTimelineStore()
    for (let i = 1; i <= 21; i++) {
      await store.loadImages(`date:2024-01-${String(i).padStart(2, "0")}`, 1)
    }
    expect(store.cache.size).toBe(20)
    expect(store.cache.has("date:2024-01-01")).toBe(false)
    expect(store.cache.has("date:2024-01-21")).toBe(true)
  })

  it("invalidate 后重拉；不同 key 互相隔离", async () => {
    const fetchFn = vi.fn(async (input: RequestInfo | URL) => {
      const u = String(input)
      if (u.includes("date=2024-03-12")) return json({ items: [{ id: 1 }], total: 1, page: 1, page_size: 200 })
      return json({ items: [{ id: 9 }], total: 1, page: 1, page_size: 200 })
    })
    vi.stubGlobal("fetch", fetchFn)
    const store = useTimelineStore()
    await store.loadImages("date:2024-03-12", 1)
    await store.loadImages("month:2024-03", 1)
    store.invalidate("date:2024-03-12")
    const again = await store.loadImages("date:2024-03-12", 1)
    expect(again.items[0].id).toBe(1)
    expect(fetchFn.mock.calls.length).toBe(3)
    store.clearAll()
    await store.loadImages("month:2024-03", 1)
    expect(fetchFn.mock.calls.length).toBe(4)
  })
})
