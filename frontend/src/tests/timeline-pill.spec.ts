import { mount } from "@vue/test-utils"
import { describe, expect, it } from "vitest"
import TimelinePill from "../components/timeline/TimelinePill.vue"

describe("TimelinePill", () => {
  it("有照片：标签在按钮内、数量在按钮外下方且无边框，点击发 select", async () => {
    const w = mount(TimelinePill, {
      props: { label: "2024", count: 900, selected: false, size: "wide",
               ariaLabel: "2024年，900 张" },
    })
    const btn = w.find("button")
    expect(btn.text()).toContain("2024")
    // 数量已移出圆角矩形：按钮内不得出现数字
    expect(btn.text()).not.toContain("900")
    const count = w.find(".pill-count")
    expect(count.exists()).toBe(true)
    expect(count.text()).toContain("900")
    // 数量位是按钮的兄弟节点，且对 AT 隐藏（数量已含在 aria-label 中，避免重复朗读）
    expect(btn.element.parentElement?.contains(count.element)).toBe(true)
    expect(btn.element.contains(count.element)).toBe(false)
    expect(count.attributes("aria-hidden")).toBe("true")
    expect(btn.attributes("aria-pressed")).toBe("false")
    expect(btn.attributes("aria-label")).toBe("2024年，900 张")
    await btn.trigger("click")
    expect(w.emitted("select")).toHaveLength(1)
  })

  it("选中态：aria-pressed 与强调色 class，数量用强调色而非白字", () => {
    const w = mount(TimelinePill, {
      props: { label: "3月", count: 10, selected: true, size: "month",
               ariaLabel: "3月，10 张" },
    })
    const btn = w.find("button")
    expect(btn.attributes("aria-pressed")).toBe("true")
    expect(btn.classes().join(" ")).toContain("bg-primary")
    expect(w.find(".pill-count").classes().join(" ")).toContain("text-primary")
  })

  it("零照片：disabled、数量位为空但仍占位、点击无事件", async () => {
    const w = mount(TimelinePill, {
      props: { label: "1月", count: 0, selected: false, size: "month",
               ariaLabel: "1月，无照片" },
    })
    const btn = w.find("button")
    expect(btn.attributes("disabled")).toBeDefined()
    expect(btn.text()).not.toContain("0")
    await btn.trigger("click")
    expect(w.emitted("select")).toBeUndefined()
    // 固定 16px 数量位始终渲染（空内容），保证行列对齐
    const count = w.find(".pill-count")
    expect(count.exists()).toBe(true)
    expect(count.text()).toBe("")
  })

  it("零照片禁用态与默认态拉开明度反差（浅 bg-surface-4 / 深 bg-surface-3），不用禁用光标", () => {
    const w = mount(TimelinePill, {
      props: { label: "1月", count: 0, selected: false, size: "month",
               ariaLabel: "1月，无照片" },
    })
    const cls = w.find("button").classes().join(" ")
    expect(cls).toContain("bg-surface-4")
    expect(cls).toContain("dark:bg-surface-3")
    // 旧的弱反差配色不得残留
    expect(cls).not.toContain("dark:bg-surface-2")
    // 不可点格保持普通箭头指针，不用突兀的禁用光标
    expect(cls).not.toContain("cursor-not-allowed")
  })

  it("muted 变体（邻月格）：透明填充透出容器底色，仍禁用且无边框变化", () => {
    const w = mount(TimelinePill, {
      props: { label: "30", count: 0, selected: false, size: "day",
               variant: "muted", ariaLabel: "11月30日，上月日期，不可选" },
    })
    const btn = w.find("button")
    expect(btn.attributes("disabled")).toBeDefined()
    const cls = btn.classes().join(" ")
    expect(cls).toContain("bg-transparent")
    expect(cls).toContain("border-transparent")
    // 文字比普通禁用格更淡（50% 透明度），弱化邻月格存在感
    expect(cls).toContain("text-ink-muted/50")
    // 不得使用普通禁用格的填充色
    expect(cls).not.toContain("bg-surface-4")
    expect(cls).not.toContain("cursor-not-allowed")
  })

  it("muted 变体即使周末也弱化星期字，不显示周末强调蓝", () => {
    const w = mount(TimelinePill, {
      props: { label: "2", sublabel: "六", sublabelTone: "weekend",
               count: 0, selected: false, size: "day", variant: "muted",
               ariaLabel: "11月2日，上月日期，不可选" },
    })
    const subCls = w.find(".pill-sublabel").classes().join(" ")
    expect(subCls).toContain("text-ink-muted/50")
    expect(subCls).not.toContain("text-primary")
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

  it("月药丸标签竖排；日药丸紧凑：圆角 rounded（4px）、min-w-7、min-h-10", () => {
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
    const cls = d.find("button").classes().join(" ")
    expect(cls).toContain("rounded")
    expect(cls).not.toContain("rounded-lg")
    expect(cls).toContain("min-w-7")
    expect(cls).toContain("min-h-10")
    // 月/年药丸保持 44px 触摸高度与较大圆角
    expect(m.find("button").classes().join(" ")).toContain("min-h-11")
  })
})
