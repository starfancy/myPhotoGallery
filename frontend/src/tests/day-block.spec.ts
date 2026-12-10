import { mount } from "@vue/test-utils"
import { describe, expect, it } from "vitest"
import DayBlock from "../components/timeline/DayBlock.vue"

describe("DayBlock", () => {
  it("2024-03 共 31 天，周一切组：首组残周 1-3（五六日），共 5 组", () => {
    const w = mount(DayBlock, {
      props: { year: 2024, month: 3, counts: { 12: 88 }, selectedDay: null,
               frameActive: false, ariaLabel: "按日选择" },
    })
    expect(w.findAll("button")).toHaveLength(31)
    const groups = w.findAll(".day-week-group")
    expect(groups).toHaveLength(5)
    expect(groups[0].findAll("button").map((b) => b.text().charAt(0))).toEqual(
      ["1", "2", "3"])
  })

  it("闰年 2024-02 有 29 天；平年 2023-02 有 28 天", () => {
    const leap = mount(DayBlock, {
      props: { year: 2024, month: 2, counts: {}, selectedDay: null,
               frameActive: false, ariaLabel: "按日选择" },
    })
    expect(leap.findAll("button")).toHaveLength(29)
    const flat = mount(DayBlock, {
      props: { year: 2023, month: 2, counts: {}, selectedDay: null,
               frameActive: false, ariaLabel: "按日选择" },
    })
    expect(flat.findAll("button")).toHaveLength(28)
  })

  it("周末副标签用强调色，工作日用 muted", () => {
    const w = mount(DayBlock, {
      props: { year: 2024, month: 3, counts: {}, selectedDay: null,
               frameActive: false, ariaLabel: "按日选择" },
    })
    // 2024-03-02 是周六
    const sat = w.findAll("button")[1]
    expect(sat.find(".pill-sublabel").classes().join(" ")).toContain("text-primary")
    // 2024-03-04 是周一
    const mon = w.findAll("button")[3]
    expect(mon.find(".pill-sublabel").classes().join(" ")).toContain("text-ink-muted")
  })

  it("零照片日禁用且无数字；有照片日可点并发日期", async () => {
    const w = mount(DayBlock, {
      props: { year: 2024, month: 3, counts: { 12: 88 }, selectedDay: null,
               frameActive: false, ariaLabel: "按日选择" },
    })
    const day1 = w.findAll("button")[0]
    expect(day1.attributes("disabled")).toBeDefined()
    expect(day1.text()).not.toContain("0")
    const day12 = w.findAll("button")[11]
    expect(day12.text()).toContain("88")
    await day12.trigger("click")
    expect(w.emitted("select")?.[0]).toEqual([12])
  })

  it("frameActive 时外框为强调色；选中日 aria-pressed", () => {
    const inactive = mount(DayBlock, {
      props: { year: 2024, month: 3, counts: { 12: 88 }, selectedDay: null,
               frameActive: false, ariaLabel: "按日选择" },
    })
    expect(inactive.find(".day-frame").classes()).not.toContain("border-primary")
    const active = mount(DayBlock, {
      props: { year: 2024, month: 3, counts: { 12: 88 }, selectedDay: null,
               frameActive: true, ariaLabel: "按日选择" },
    })
    expect(active.find(".day-frame").classes()).toContain("border-primary")
    const picked = mount(DayBlock, {
      props: { year: 2024, month: 3, counts: { 12: 88 }, selectedDay: 12,
               frameActive: false, ariaLabel: "按日选择" },
    })
    expect(picked.findAll("button")[11].attributes("aria-pressed")).toBe("true")
  })
})
