import { mount } from "@vue/test-utils"
import { describe, expect, it } from "vitest"
import TimelinePill from "../components/timeline/TimelinePill.vue"

describe("TimelinePill", () => {
  it("有照片：渲染标签与数量，点击发 select", async () => {
    const w = mount(TimelinePill, {
      props: { label: "2024", count: 900, selected: false, size: "wide",
               ariaLabel: "2024年，900 张" },
    })
    const btn = w.find("button")
    expect(btn.text()).toContain("2024")
    expect(btn.text()).toContain("900")
    expect(btn.attributes("aria-pressed")).toBe("false")
    expect(btn.attributes("aria-label")).toBe("2024年，900 张")
    await btn.trigger("click")
    expect(w.emitted("select")).toHaveLength(1)
  })

  it("选中态：aria-pressed 与强调色 class", () => {
    const w = mount(TimelinePill, {
      props: { label: "3月", count: 10, selected: true, size: "month",
               ariaLabel: "3月，10 张" },
    })
    const btn = w.find("button")
    expect(btn.attributes("aria-pressed")).toBe("true")
    expect(btn.classes().join(" ")).toContain("bg-primary")
  })

  it("零照片：disabled、无数字、点击无事件、数量位仍占位", async () => {
    const w = mount(TimelinePill, {
      props: { label: "1月", count: 0, selected: false, size: "month",
               ariaLabel: "1月，无照片" },
    })
    const btn = w.find("button")
    expect(btn.attributes("disabled")).toBeDefined()
    expect(btn.text()).not.toContain("0")
    await btn.trigger("click")
    expect(w.emitted("select")).toBeUndefined()
    // 固定 16px 数量位始终渲染
    expect(w.find(".pill-count").exists()).toBe(true)
  })

  it("零照片禁用态与默认态拉开明度反差（浅 bg-surface-4 / 深 bg-surface-3）", () => {
    const w = mount(TimelinePill, {
      props: { label: "1月", count: 0, selected: false, size: "month",
               ariaLabel: "1月，无照片" },
    })
    const cls = w.find("button").classes().join(" ")
    expect(cls).toContain("bg-surface-4")
    expect(cls).toContain("dark:bg-surface-3")
    // 旧的弱反差配色不得残留
    expect(cls).not.toContain("dark:bg-surface-2")
  })

  it("outline 变体带描边 class", () => {
    const w = mount(TimelinePill, {
      props: { label: "未知日期", count: 5, selected: false, size: "wide",
               variant: "outline", ariaLabel: "未知日期，5 张" },
    })
    expect(w.find("button").classes().join(" ")).toContain("border-line-strong")
  })

  it("日药丸：副标签周末用强调色，工作日用 muted", () => {
    const sat = mount(TimelinePill, {
      props: { label: "2", sublabel: "六", sublabelTone: "weekend",
               count: 3, selected: false, size: "day", ariaLabel: "2日，星期六，3 张" },
    })
    expect(sat.find(".pill-sublabel").classes().join(" ")).toContain("text-primary")
    const mon = mount(TimelinePill, {
      props: { label: "4", sublabel: "一", sublabelTone: "normal",
               count: 1, selected: false, size: "day", ariaLabel: "4日，星期一，1 张" },
    })
    expect(mon.find(".pill-sublabel").classes().join(" ")).toContain("text-ink-muted")
  })

  it("月药丸标签竖排；尺寸映射正确", () => {
    const m = mount(TimelinePill, {
      props: { label: "十一月", count: 4, selected: false, size: "month",
               ariaLabel: "11月，4 张" },
    })
    expect(m.find(".vtext").exists()).toBe(true)
    const d = mount(TimelinePill, {
      props: { label: "12", count: 8, selected: false, size: "day",
               ariaLabel: "12日，8 张" },
    })
    expect(d.find(".vtext").exists()).toBe(false)
  })
})
