import { mount } from "@vue/test-utils"
import { describe, expect, it } from "vitest"
import DayBlock from "../components/timeline/DayBlock.vue"

describe("DayBlock", () => {
  it("固定 7 列星期网格；2024-03 共 31 天，首日周五落在第 5 列、周一归第 1 列", () => {
    const w = mount(DayBlock, {
      props: { year: 2024, month: 3, counts: { 12: 88 }, selectedDay: null,
               frameActive: false, ariaLabel: "按日选择" },
    })
    expect(w.findAll("button")).toHaveLength(31)
    const grid = w.find(".grid-cols-7")
    expect(grid.exists()).toBe(true)
    // 旧的可变宽周组容器已移除，换行后也必须按星期列对齐
    expect(w.find(".day-week-group").exists()).toBe(false)
    const buttons = w.findAll("button")
    // 3 月 1 日周五 → 第 5 列；3 月 3 日周日 → 第 7 列；3 月 4 日周一 → 第 1 列
    expect(buttons[0].element.style.gridColumnStart).toBe("5")
    expect(buttons[2].element.style.gridColumnStart).toBe("7")
    expect(buttons[3].element.style.gridColumnStart).toBe("1")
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

  it("月视图外框为柔蓝描边+淡蓝底；常态中性描边；选中日 aria-pressed", () => {
    const inactive = mount(DayBlock, {
      props: { year: 2024, month: 3, counts: { 12: 88 }, selectedDay: null,
               frameActive: false, ariaLabel: "按日选择" },
    })
    const frameCls = inactive.find(".day-frame").classes().join(" ")
    expect(frameCls).toContain("border-line")
    expect(frameCls).not.toContain("border-primary")

    const active = mount(DayBlock, {
      props: { year: 2024, month: 3, counts: { 12: 88 }, selectedDay: null,
               frameActive: true, ariaLabel: "按日选择" },
    })
    const activeCls = active.find(".day-frame").classes().join(" ")
    expect(activeCls).toContain("border-primary/40")
    expect(activeCls).toContain("bg-primary/5")
    expect(activeCls).toContain("shadow-sm")
    // 不得残留攻击性的纯蓝实描边
    expect(activeCls.split(" ")).not.toContain("border-primary")

    const picked = mount(DayBlock, {
      props: { year: 2024, month: 3, counts: { 12: 88 }, selectedDay: 12,
               frameActive: false, ariaLabel: "按日选择" },
    })
    expect(picked.findAll("button")[11].attributes("aria-pressed")).toBe("true")
  })
})
