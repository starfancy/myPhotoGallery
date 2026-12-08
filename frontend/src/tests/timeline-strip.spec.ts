import { flushPromises, mount } from "@vue/test-utils"
import { describe, expect, it, vi } from "vitest"
import TimelineStrip from "../components/timeline/TimelineStrip.vue"

const ITEMS = [
  { key: 2023, label: "2023", count: 10 },
  { key: 2024, label: "2024", count: 88 },
]

describe("TimelineStrip", () => {
  it("横向不换行、chip 不收缩，渲染标签与数量", () => {
    const w = mount(TimelineStrip, {
      props: { items: ITEMS, selectedKey: null, ariaLabel: "按年选择" },
    })
    expect(w.find(".overflow-x-auto").exists()).toBe(true)
    const chips = w.findAll("button")
    expect(chips).toHaveLength(2)
    expect(chips[1].classes()).toContain("shrink-0")
    expect(chips[1].text()).toContain("2024")
    expect(chips[1].text()).toContain("88")
    expect(w.find('[aria-label="按年选择"]').exists()).toBe(true)
  })

  it("点击发出 select；选中 chip aria-pressed=true", async () => {
    const w = mount(TimelineStrip, {
      props: { items: ITEMS, selectedKey: 2024, ariaLabel: "按年选择" },
    })
    expect(w.findAll("button")[1].attributes("aria-pressed")).toBe("true")
    expect(w.findAll("button")[0].attributes("aria-pressed")).toBe("false")
    await w.findAll("button")[0].trigger("click")
    expect(w.emitted("select")?.[0]).toEqual([2023])
  })

  it("选中变化后调用 scrollIntoView 居中", async () => {
    const spy = vi.fn()
    Element.prototype.scrollIntoView = spy
    const w = mount(TimelineStrip, {
      props: { items: ITEMS, selectedKey: null, ariaLabel: "按年选择" },
    })
    await w.setProps({ selectedKey: 2024 })
    await flushPromises()
    expect(spy).toHaveBeenCalled()
    expect(spy.mock.calls[0][0]).toMatchObject({ inline: "center", block: "nearest" })
  })

  it("挂载时已带 selectedKey 也立即调用 scrollIntoView 居中（深链/重展路径）", async () => {
    const original = Element.prototype.scrollIntoView
    const spy = vi.fn()
    Element.prototype.scrollIntoView = spy
    try {
      mount(TimelineStrip, {
        props: { items: ITEMS, selectedKey: 2024, ariaLabel: "按年选择" },
      })
      await flushPromises()
      expect(spy).toHaveBeenCalled()
      expect(spy.mock.calls[0][0]).toMatchObject({ inline: "center", block: "nearest" })
    } finally {
      Element.prototype.scrollIntoView = original
    }
  })
})
