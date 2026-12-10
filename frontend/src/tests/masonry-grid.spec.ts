import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest"
import { flushPromises, mount } from "@vue/test-utils"
import { createPinia, setActivePinia } from "pinia"
import MasonryGrid from "../components/MasonryGrid.vue"
import { useAuthStore } from "../stores/auth"

beforeAll(() => {
  // jsdom 缺 ResizeObserver
  vi.stubGlobal("ResizeObserver", class {
    observe() {}
    unobserve() {}
    disconnect() {}
  })
})

const items = [
  { id: 1, filename: "a.jpg", width: 400, height: 300, sha1: "sha1", size_bytes: 1, taken_at: null, mtime: 0, is_raw: false },
  { id: 2, filename: "b.jpg", width: 300, height: 400, sha1: "sha2", size_bytes: 1, taken_at: null, mtime: 0, is_raw: false },
]

async function mountGrid(role: "admin" | "viewer") {
  setActivePinia(createPinia())
  const auth = useAuthStore()
  auth.$patch({
    user: { id: 1, username: "u", role, access_scope: "lan_only" },
  })
  const w = mount(MasonryGrid, {
    props: { items },
  })
  await flushPromises()
  return w
}

describe("MasonryGrid", () => {
  beforeEach(() => {
    setActivePinia(createPinia())
  })

  it("renders one thumbnail per item", async () => {
    const w = await mountGrid("viewer")
    expect(w.findAll("img").length).toBe(2)
  })

  it("assigns the portrait image a taller grid span", async () => {
    const w = await mountGrid("viewer")
    // jsdom 下 clientWidth=0，列宽为 0、span 退化为 1；
    // 这里直接断言布局算法在 DOM 上以 grid-row span 内联样式体现
    const cells = w.findAll(".lb-grid-cell")
    expect(cells.length).toBe(2)
    for (const c of cells) {
      expect(c.attributes("style")).toContain("grid-row: span")
    }
  })

  it("does not render the three-dot menu button for viewer", async () => {
    const w = await mountGrid("viewer")
    expect(w.findAll('button[aria-label^="更多操作"]').length).toBe(0)
  })

  it("shows bottom filename captions only when showFilename is set", async () => {
    const off = await mountGrid("viewer")
    expect(off.findAll(".lb-cell-filename").length).toBe(0)

    setActivePinia(createPinia())
    const on = mount(MasonryGrid, { props: { items, showFilename: true } })
    await flushPromises()
    const caps = on.findAll(".lb-cell-filename")
    expect(caps.length).toBe(items.length)
    expect(caps[0].text()).toBe("a.jpg")
  })

  it("renders the three-dot menu button for admin", async () => {
    const w = await mountGrid("admin")
    const btns = w.findAll('button[aria-label^="更多操作"]')
    expect(btns.length).toBe(items.length)
  })

  it("emits open when the thumbnail button is clicked", async () => {
    const w = await mountGrid("admin")
    const cellButtons = w.findAll("button").filter(
      (b) => !b.attributes("aria-label")?.startsWith("更多操作"),
    ).slice(0, 2)
    await cellButtons[0].trigger("click")
    expect(w.emitted().open?.[0]).toEqual([1])
  })

  it("hands the (capped) column width to every cell as the img slot width", async () => {
    // 5000 宽容器：8 列自然列宽 611 → 封顶 600；sizes 须为精确像素槽
    vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(5000)
    const w = await mountGrid("viewer")
    const sizes = w.findAll("img").map((i) => i.attributes("sizes"))
    expect(sizes).toEqual(["600px", "600px"])
    vi.restoreAllMocks()
  })

  it("uses the natural column width as slot width below the cap", async () => {
    // 1376 容器：4 列自然列宽 (1376-48)/4 = 332，不触发封顶
    vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(1376)
    const w = await mountGrid("viewer")
    expect(w.findAll("img").map((i) => i.attributes("sizes"))).toEqual(["332px", "332px"])
    vi.restoreAllMocks()
  })

  it("centers the capped grid with max-width on wide containers", async () => {
    vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(5000)
    const w = await mountGrid("viewer")
    // 8 列 ×600 + 7 间隙 ×16 = 4912
    const innerStyle = w.get(".lb-grid-cell").element.parentElement?.getAttribute("style") ?? ""
    expect(innerStyle).toContain("max-width: 4912px")
    expect(innerStyle).toContain("margin")
    expect(innerStyle).toContain("auto")
    vi.restoreAllMocks()
  })

  it("emits menuAction 'delete' after opening menu and clicking the item", async () => {
    const w = await mountGrid("admin")
    const menuBtn = w.findAll('button[aria-label^="更多操作"]')[1]
    await menuBtn.trigger("click")
    await flushPromises()
    const menuItem = w.get(".lb-cell-menu-item")
    expect(menuItem.text()).toContain("移入回收站")
    await menuItem.trigger("click")
    const events = w.emitted("menuAction") ?? []
    expect(events.length).toBe(1)
    expect(events[0]).toEqual([2, "delete"])
  })
})
