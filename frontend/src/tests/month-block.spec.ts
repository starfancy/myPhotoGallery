import { mount } from "@vue/test-utils"
import { describe, expect, it } from "vitest"
import MonthBlock from "../components/timeline/MonthBlock.vue"

describe("MonthBlock", () => {
  it("固定 12 个槽位，带外框，计数查表、缺失即 0 禁用", () => {
    const w = mount(MonthBlock, {
      props: { counts: { 3: 150, 11: 34 }, selectedMonth: null,
               ariaLabel: "按月选择" },
    })
    const btns = w.findAll("button")
    expect(btns).toHaveLength(12)
    expect(w.find(".rounded-2xl.border").exists()).toBe(true)
    // 数量位与按钮一一对应（数量在圆角矩形外下方）
    const counts = w.findAll(".pill-count")
    expect(counts).toHaveLength(12)
    // 3 月有照片：可点、数量位显示 150
    const mar = btns[2]
    expect(mar.attributes("disabled")).toBeUndefined()
    expect(counts[2].text()).toContain("150")
    // 1 月无照片：禁用、数量位为空
    const jan = btns[0]
    expect(jan.attributes("disabled")).toBeDefined()
    expect(counts[0].text()).toBe("")
    // 11 月有照片
    expect(counts[10].text()).toContain("34")
  })

  it("选中月 aria-pressed=true", () => {
    const w = mount(MonthBlock, {
      props: { counts: { 3: 150 }, selectedMonth: 3, ariaLabel: "按月选择" },
    })
    expect(w.findAll("button")[2].attributes("aria-pressed")).toBe("true")
  })

  it("点击有照片的月发出月份数字", async () => {
    const w = mount(MonthBlock, {
      props: { counts: { 5: 1 }, selectedMonth: null, ariaLabel: "按月选择" },
    })
    await w.findAll("button")[4].trigger("click")
    expect(w.emitted("select")?.[0]).toEqual([5])
  })

  it("aria-label 区分有照片与无照片", () => {
    const w = mount(MonthBlock, {
      props: { counts: { 1: 9 }, selectedMonth: null, ariaLabel: "按月选择" },
    })
    const btns = w.findAll("button")
    expect(btns[0].attributes("aria-label")).toBe("1月，9 张")
    expect(btns[1].attributes("aria-label")).toBe("2月，无照片")
  })
})
