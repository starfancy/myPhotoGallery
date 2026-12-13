import { mount } from "@vue/test-utils"
import AdjustPanel from "../components/editor/AdjustPanel.vue"
import { DEFAULT_PARAMS, type AdjustmentParams } from "../lib/adjustments/types"

function mountPanel(p: Partial<AdjustmentParams> = {}) {
  const model = { ...DEFAULT_PARAMS, ...p }
  return mount(AdjustPanel, {
    props: { modelValue: model },
    global: {
      // 滑块 input 事件在 jsdom 下手动派发即可，无需插件
    },
  })
}

describe("AdjustPanel", () => {
  it("renders four groups with all fifteen labeled sliders", () => {
    const w = mountPanel()
    expect(w.text()).toContain("光效")
    expect(w.text()).toContain("颜色")
    expect(w.text()).toContain("效果")
    expect(w.text()).toContain("细节")
    expect(w.text()).toContain("清晰度")
    expect(w.findAll('input[type="range"]')).toHaveLength(15)
    expect(w.text()).toContain("曝光")
    expect(w.text()).toContain("自然饱和度")
    expect(w.text()).toContain("去雾")
  })

  it("emits update:modelValue with the changed field on slider input", async () => {
    const w = mountPanel()
    const exposure = w.findAll('input[type="range"]')[0]
    await exposure.setValue("1.5")
    const emitted = w.emitted("update:modelValue")!
    expect(emitted[0]).toEqual([{ field: "exposure", value: 1.5 }])
  })

  it("double-clicking a slider emits reset-field with its field name", async () => {
    const w = mountPanel()
    const contrast = w.findAll('input[type="range"]')[1]
    await contrast.trigger("dblclick")
    expect(w.emitted("reset-field")![0]).toEqual(["contrast"])
  })

  it("group reset buttons emit reset-group; top button emits reset-all", async () => {
    const w = mountPanel()
    // 干净参数下无 dirty，顶部复位按钮必须禁用（jsdom 对禁用按钮不投递 click）
    expect(w.get('button[data-test="reset-all"]').attributes("disabled")).toBeDefined()
    const groupBtns = w.findAll("button[data-group-reset]")
    expect(groupBtns).toHaveLength(4)
    await groupBtns[0].trigger("click")
    expect(w.emitted("reset-group")![0]).toEqual(["light"])
    // 存在改动后按钮启用，点击发出 reset-all
    const dirty = mountPanel({ exposure: 0.5 })
    expect(dirty.get('button[data-test="reset-all"]').attributes("disabled")).toBeUndefined()
    await dirty.get('button[data-test="reset-all"]').trigger("click")
    expect(dirty.emitted("reset-all")).toBeTruthy()
  })

  it("reflects current param values into slider positions", () => {
    const w = mountPanel({ temperature: 42, exposure: -1 })
    const inputs = w.findAll('input[type="range"]')
    const byLabel = Object.fromEntries(
      w.findAll("[data-field]").map((row) => [
        row.attributes("data-field"),
        row.find('input[type="range"]').element as HTMLInputElement,
      ]),
    )
    expect(byLabel.exposure.value).toBe("-1")
    expect(byLabel.temperature.value).toBe("42")
    expect(inputs).toHaveLength(15)
  })

  it("清晰度滑块改值发 clarity 字段，双击发 reset-field", async () => {
    const w = mountPanel()
    const clarityRow = w.get('[data-field="clarity"]')
    await clarityRow.find('input[type="range"]').setValue("35")
    expect(w.emitted("update:modelValue")!.at(-1)).toEqual([{ field: "clarity", value: 35 }])
    await clarityRow.find('input[type="range"]').trigger("dblclick")
    expect(w.emitted("reset-field")!.at(-1)).toEqual(["clarity"])
  })
})
