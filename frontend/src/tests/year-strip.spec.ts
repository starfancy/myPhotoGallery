import { flushPromises, mount } from "@vue/test-utils"
import { describe, expect, it, vi } from "vitest"
import YearStrip from "../components/timeline/YearStrip.vue"
import type { YearItem } from "../components/timeline/YearStrip.vue"

const ITEMS: YearItem[] = [
  { key: 2023, label: "2023", count: 10, ariaLabel: "2023年，10 张" },
  { key: 2024, label: "2024", count: 88, ariaLabel: "2024年，88 张" },
  { key: "unknown", label: "未知日期", count: 2, variant: "outline",
    ariaLabel: "未知日期，2 张" },
]

describe("YearStrip", () => {
  it("横向不换行；每个药丸后都有连线（含末尾收尾箭头）", () => {
    const w = mount(YearStrip, {
      props: { items: ITEMS, selectedKey: null, ariaLabel: "按年选择" },
    })
    expect(w.find(".overflow-x-auto").exists()).toBe(true)
    expect(w.find(".flex.w-max").exists()).toBe(true)
    expect(w.findAll("button")).toHaveLength(3)
    expect(w.findAll(".year-connector")).toHaveLength(3)
    expect(w.find('[aria-label="按年选择"]').exists()).toBe(true)
  })

  it("未知日期节点透传 outline 变体", () => {
    const w = mount(YearStrip, {
      props: { items: ITEMS, selectedKey: null, ariaLabel: "按年选择" },
    })
    const unknownBtn = w.findAll("button").find((b) => b.text().includes("未知日期"))!
    expect(unknownBtn.classes().join(" ")).toContain("border-line-strong")
  })

  it("点击药丸发出对应 key", async () => {
    const w = mount(YearStrip, {
      props: { items: ITEMS, selectedKey: null, ariaLabel: "按年选择" },
    })
    await w.findAll("button")[1].trigger("click")
    expect(w.emitted("select")?.[0]).toEqual([2024])
  })

  it("选中变化仅用容器 scrollLeft 居中，不调 scrollIntoView", async () => {
    const sivSpy = vi.fn()
    const original = Element.prototype.scrollIntoView
    Element.prototype.scrollIntoView = sivSpy
    try {
      const w = mount(YearStrip, {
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
      // 居中增量 = 600 - (400-80)/2 = 440
      expect(container.scrollLeft).toBe(440)
      expect(sivSpy).not.toHaveBeenCalled()
    } finally {
      Element.prototype.scrollIntoView = original
    }
  })
})
