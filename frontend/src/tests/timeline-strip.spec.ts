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

  it("选中变化后仅用容器 scrollLeft 横向居中，不调用会滚动 window 的 scrollIntoView", async () => {
    const sivSpy = vi.fn()
    const original = Element.prototype.scrollIntoView
    Element.prototype.scrollIntoView = sivSpy
    try {
      const w = mount(TimelineStrip, {
        props: { items: ITEMS, selectedKey: null, ariaLabel: "按年选择" },
      })
      const container = w.element as HTMLElement
      vi.spyOn(container, "getBoundingClientRect").mockReturnValue(
        { left: 0, width: 400 } as DOMRect)
      const chip = w.findAll("button")[1].element as HTMLElement
      vi.spyOn(chip, "getBoundingClientRect").mockReturnValue(
        { left: 600, width: 80 } as DOMRect)
      await w.setProps({ selectedKey: 2024 })
      await flushPromises()
      // 居中增量 = chip 左缘 600 - 容器半宽留白 (400-80)/2 = 440
      expect(container.scrollLeft).toBe(440)
      expect(sivSpy).not.toHaveBeenCalled()
    } finally {
      Element.prototype.scrollIntoView = original
    }
  })

  it("挂载时已带 selectedKey 也立即横向居中（深链/重展路径）", async () => {
    const original = Element.prototype.scrollIntoView
    const sivSpy = vi.fn()
    Element.prototype.scrollIntoView = sivSpy
    try {
      const w = mount(TimelineStrip, {
        props: { items: ITEMS, selectedKey: 2024, ariaLabel: "按年选择" },
      })
      const container = w.element as HTMLElement
      vi.spyOn(container, "getBoundingClientRect").mockReturnValue(
        { left: 0, width: 400 } as DOMRect)
      const chip = w.findAll("button")[1].element as HTMLElement
      vi.spyOn(chip, "getBoundingClientRect").mockReturnValue(
        { left: 600, width: 80 } as DOMRect)
      await flushPromises()
      expect(container.scrollLeft).toBe(440)
      expect(sivSpy).not.toHaveBeenCalled()
    } finally {
      Element.prototype.scrollIntoView = original
    }
  })
})
