import { flushPromises, mount } from "@vue/test-utils"
import { beforeAll, describe, expect, it, vi } from "vitest"
import YearStrip from "../components/timeline/YearStrip.vue"
import type { YearItem } from "../components/timeline/YearStrip.vue"

beforeAll(() => {
  vi.stubGlobal("ResizeObserver", class {
    observe() {} unobserve() {} disconnect() {}
  })
})

const ITEMS: YearItem[] = [
  { key: 2023, label: "2023", count: 10, ariaLabel: "2023年，10 张" },
  { key: 2024, label: "2024", count: 88, ariaLabel: "2024年，88 张" },
  { key: "unknown", label: "未知日期", count: 2, variant: "outline",
    ariaLabel: "未知日期，2 张" },
]

/** 让容器在 jsdom 中表现为可横向滚动，返回修改几何属性的工具函数。 */
function mockScrollGeometry(w: ReturnType<typeof mount>,
                            scrollWidth: number, clientWidth: number) {
  const el = w.find(".year-scroll").element as HTMLElement
  Object.defineProperty(el, "scrollWidth", { configurable: true, value: scrollWidth })
  Object.defineProperty(el, "clientWidth", { configurable: true, value: clientWidth })
  return el
}

describe("YearStrip", () => {
  it("横向不换行；连线只在节点之间，末尾未知节点两侧无连线", () => {
    const w = mount(YearStrip, {
      props: { items: ITEMS, selectedKey: null, ariaLabel: "按年选择" },
    })
    expect(w.find(".year-scroll").exists()).toBe(true)
    expect(w.find(".flex.w-max").exists()).toBe(true)
    expect(w.findAll("button")).toHaveLength(5) // 3 个年份药丸 + 2 个边缘箭头
    expect(w.findAll(".year-connector")).toHaveLength(2)
    expect(w.find('[aria-label="按年选择"]').exists()).toBe(true)
    // 未知日期是最后一个节点，它的包裹单元后面不得再跟连线
    const unknownBtn = w.findAll("button").find((b) => b.text().includes("未知日期"))!
    const unknownWrap = unknownBtn.element.closest(".pill-wrap")
    expect(unknownWrap?.nextElementSibling).toBeNull()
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
    const yearPills = w.findAll("button").filter((b) => b.text().includes("2024"))
    await yearPills[0].trigger("click")
    expect(w.emitted("select")?.[0]).toEqual([2024])
  })

  it("不可滚动时边缘箭头视觉隐藏但保留布局槽位；滚动到中段两箭头均显示", async () => {
    const w = mount(YearStrip, {
      props: { items: ITEMS, selectedKey: null, ariaLabel: "按年选择" },
    })
    const left = w.find('[aria-label="向左滚动年份"]')
    const right = w.find('[aria-label="向右滚动年份"]')
    // 恒留 32px 槽位：display 永不塌缩，只靠 opacity/pointer-events 视觉隐藏，
    // 避免按钮消失后药丸回流到按钮区造成误触
    expect((left.element as HTMLElement).style.display).toBe("")
    expect((right.element as HTMLElement).style.display).toBe("")
    expect(left.classes().join(" ")).toContain("opacity-0")
    expect(right.classes().join(" ")).toContain("opacity-0")

    const el = mockScrollGeometry(w, 1000, 400)
    Object.defineProperty(el, "scrollLeft", { configurable: true, writable: true, value: 0 })
    el.dispatchEvent(new Event("scroll"))
    await flushPromises()
    expect(left.classes().join(" ")).toContain("opacity-0")
    expect(right.classes().join(" ")).not.toContain("opacity-0")

    Object.defineProperty(el, "scrollLeft", { configurable: true, writable: true, value: 300 })
    el.dispatchEvent(new Event("scroll"))
    await flushPromises()
    expect(left.classes().join(" ")).not.toContain("opacity-0")
    expect(right.classes().join(" ")).not.toContain("opacity-0")

    Object.defineProperty(el, "scrollLeft", {
      configurable: true, writable: true, value: 1000 - 400,
    })
    el.dispatchEvent(new Event("scroll"))
    await flushPromises()
    expect(left.classes().join(" ")).not.toContain("opacity-0")
    expect(right.classes().join(" ")).toContain("opacity-0")
  })

  it("视觉隐藏的按钮同时禁用指针事件且移出 Tab 序列", () => {
    const w = mount(YearStrip, {
      props: { items: ITEMS, selectedKey: null, ariaLabel: "按年选择" },
    })
    const left = w.find('[aria-label="向左滚动年份"]')
    expect(left.attributes("tabindex")).toBe("-1")
    expect(left.classes().join(" ")).toContain("pointer-events-none")
  })

  it("边缘按钮在滚动容器之外的 flex 行中，与滚动视口物理隔离不重叠", () => {
    const w = mount(YearStrip, {
      props: { items: ITEMS, selectedKey: null, ariaLabel: "按年选择" },
    })
    const scroller = w.find(".year-scroll")
    const navs = w.findAll(".year-nav")
    expect(navs).toHaveLength(2)
    // 按钮不是滚动容器的后代，而是同一 flex 父行的兄弟节点——文档流隔离，
    // 不依赖随内容滚动的 padding，任何滚动位置按钮下都不会有药丸
    for (const nav of navs) {
      expect(scroller.element.contains(nav.element)).toBe(false)
      expect(nav.element.parentElement).toBe(scroller.element.parentElement)
    }
    expect(scroller.element.parentElement!.className).toContain("flex")
    // 滚动容器弹性占满按钮之间的空间
    expect(scroller.classes().join(" ")).toContain("flex-1")
  })

  it("边缘按钮收窄为 32px（w-8），且不再绝对定位浮层", () => {
    const w = mount(YearStrip, {
      props: { items: ITEMS, selectedKey: null, ariaLabel: "按年选择" },
    })
    const nav = w.find(".year-nav")
    expect(nav.classes().join(" ")).toContain("w-8")
    expect(nav.classes().join(" ")).not.toContain("w-9")
    expect(nav.classes().join(" ")).not.toContain("absolute")
  })

  it("点右箭头以容器宽度的 80% 向右滚动，点左箭头反向", async () => {
    const scrollBySpy = vi.fn()
    const original = Element.prototype.scrollBy
    Element.prototype.scrollBy = scrollBySpy
    try {
      const w = mount(YearStrip, {
        props: { items: ITEMS, selectedKey: null, ariaLabel: "按年选择" },
      })
      mockScrollGeometry(w, 1000, 400)
      await w.find('[aria-label="向右滚动年份"]').trigger("click")
      expect(scrollBySpy).toHaveBeenCalledTimes(1)
      expect(scrollBySpy.mock.calls[0][0].left).toBeCloseTo(320, 5)
      await w.find('[aria-label="向左滚动年份"]').trigger("click")
      expect(scrollBySpy.mock.calls[1][0].left).toBeCloseTo(-320, 5)
    } finally {
      Element.prototype.scrollBy = original
    }
  })

  it("选中变化仅用容器 scrollLeft 居中，不调 scrollIntoView", async () => {
    const sivSpy = vi.fn()
    const original = Element.prototype.scrollIntoView
    Element.prototype.scrollIntoView = sivSpy
    try {
      const w = mount(YearStrip, {
        props: { items: ITEMS, selectedKey: null, ariaLabel: "按年选择" },
      })
      const container = w.find(".year-scroll").element as HTMLElement
      vi.spyOn(container, "getBoundingClientRect").mockReturnValue(
        { left: 0, width: 400 } as DOMRect)
      const chip = w.findAll("button").find((b) => b.text().includes("2024"))!.element as HTMLElement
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
