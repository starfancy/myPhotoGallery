import { mount } from "@vue/test-utils"
import AdjustPanel from "../components/editor/AdjustPanel.vue"
import { DEFAULT_PARAMS, type AdjustmentParams } from "../lib/adjustments/types"
import {
  createDefaultDenoise,
  DEFAULT_DENOISE_STRENGTH,
  type DenoiseState,
} from "../lib/adjustments/denoise"

interface MountPanelOptions extends Partial<AdjustmentParams> {
  denoise?: DenoiseState
  /** 映射到组件 prop availableStrategies */
  strategies?: string[]
  relNoiseHint?: boolean
}

function mountPanel(p: MountPanelOptions = {}) {
  const { denoise, strategies, relNoiseHint, ...params } = p
  const model = { ...DEFAULT_PARAMS, ...params }
  const wrapper = mount(AdjustPanel, {
    props: {
      modelValue: model,
      // 降噪为必填 prop，既有不传 denoise 的用例回退到默认关闭状态
      denoise: denoise ?? createDefaultDenoise(),
      ...(strategies !== undefined ? { availableStrategies: strategies } : {}),
      ...(relNoiseHint !== undefined ? { relNoiseHint } : {}),
      // 模拟父级：面板是纯展示组件，update:denoise 由父级回流为新 prop
      "onUpdate:denoise": (next: DenoiseState) => {
        void wrapper.setProps({ denoise: next })
      },
    },
  })
  return wrapper
}

describe("AdjustPanel", () => {
  it("renders four groups with all fifteen labeled sliders", () => {
    const w = mountPanel()
    expect(w.text()).toContain("光效")
    expect(w.text()).toContain("颜色")
    expect(w.text()).toContain("效果")
    expect(w.text()).toContain("细节")
    expect(w.text()).toContain("清晰度")
    expect(w.findAll('input[type="range"]')).toHaveLength(16)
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
    expect(inputs).toHaveLength(16)
  })

  it("清晰度滑块改值发 clarity 字段，双击发 reset-field", async () => {
    const w = mountPanel()
    const clarityRow = w.get('[data-field="clarity"]')
    await clarityRow.find('input[type="range"]').setValue("35")
    expect(w.emitted("update:modelValue")!.at(-1)).toEqual([{ field: "clarity", value: 35 }])
    await clarityRow.find('input[type="range"]').trigger("dblclick")
    expect(w.emitted("reset-field")!.at(-1)).toEqual(["clarity"])
  })

  it("降噪开关关闭时强度滑块禁用", () => {
    const wrapper = mountPanel({ denoise: createDefaultDenoise() })
    const strength = wrapper.find("[data-testid=denoise-strength]")
    expect(strength.attributes("disabled")).toBeDefined()
  })

  it("打开开关后启用强度滑块并发出更新", async () => {
    const wrapper = mountPanel({ denoise: createDefaultDenoise() })
    await wrapper.find("[data-testid=denoise-toggle]").setValue(true)
    expect(wrapper.emitted("update:denoise")?.[0]).toBeTruthy()
    expect(wrapper.find("[data-testid=denoise-strength]").attributes("disabled")).toBeUndefined()
  })

  it("nafnet 方式仅在 availableStrategies 含 nafnet 时出现", () => {
    const w1 = mountPanel({ denoise: createDefaultDenoise(), strategies: ["chroma"] })
    expect(w1.text()).not.toContain("深度平滑")
    const w2 = mountPanel({ denoise: createDefaultDenoise(), strategies: ["chroma", "nafnet"] })
    expect(w2.text()).toContain("深度平滑")
  })

  it("relNoise 提示在低噪声图上显示", () => {
    const wrapper = mountPanel({ denoise: createDefaultDenoise(), relNoiseHint: true })
    expect(wrapper.text()).toContain("噪声很低")
    expect(wrapper.text()).toContain("该图噪声很低，通常无需降噪")
  })

  it("availableStrategies 为空时整个降噪区块不渲染", () => {
    const wrapper = mountPanel({ strategies: [] })
    expect(wrapper.find("[data-testid=denoise-block]").exists()).toBe(false)
    expect(wrapper.findAll('input[type="range"]')).toHaveLength(15)
  })

  it("默认挂载即渲染降噪区块、开关标签与 chroma 选项", () => {
    const wrapper = mountPanel()
    expect(wrapper.find("[data-testid=denoise-block]").exists()).toBe(true)
    expect(wrapper.text()).toContain("AI 降噪")
    expect(wrapper.text()).toContain("色度分离（推荐）")
    // 开关关闭时方式 select 仍渲染但灰掉（不用 v-if）
    expect(wrapper.get("[data-testid=denoise-strategy]").attributes("disabled")).toBeDefined()
  })

  it("开关切换仅发 update:denoise，payload 翻转 enabled 且不触发 commit", async () => {
    const wrapper = mountPanel({ denoise: createDefaultDenoise() })
    await wrapper.get("[data-testid=denoise-toggle]").setValue(true)
    expect(wrapper.emitted("update:denoise")!).toHaveLength(1)
    expect(wrapper.emitted("update:denoise")![0][0]).toMatchObject({ enabled: true })
    expect(wrapper.emitted("denoise-strength-commit")).toBeFalsy()
  })

  it("强度 input 只发未量化 update:denoise，change 再发 commit", async () => {
    const wrapper = mountPanel({
      denoise: { enabled: true, strategy: "chroma", strength: 0.5 },
    })
    const strength = wrapper.get("[data-testid=denoise-strength]")
    // VTU 的 setValue 会同时派发 input+change（v-model.lazy 兼容），
    // 这里手动只派发 input，模拟拖动中的事件路径
    const el = strength.element as HTMLInputElement
    el.value = "33"
    await strength.trigger("input")
    // 面板不做量化：0.33 原样透传，量化是父级 composable 的职责
    expect(wrapper.emitted("update:denoise")!.at(-1)?.[0]).toEqual({
      enabled: true,
      strategy: "chroma",
      strength: 0.33,
    })
    expect(wrapper.emitted("denoise-strength-commit")).toBeFalsy()
    await strength.trigger("change")
    expect(wrapper.emitted("update:denoise")!).toHaveLength(2)
    expect(wrapper.emitted("denoise-strength-commit")).toHaveLength(1)
  })

  it("双击强度滑块复位默认强度并补发 commit", async () => {
    const wrapper = mountPanel({
      denoise: { enabled: true, strategy: "chroma", strength: 0.75 },
    })
    await wrapper.get("[data-testid=denoise-strength]").trigger("dblclick")
    expect(wrapper.emitted("update:denoise")!.at(-1)?.[0]).toEqual({
      enabled: true,
      strategy: "chroma",
      strength: DEFAULT_DENOISE_STRENGTH,
    })
    expect(wrapper.emitted("denoise-strength-commit")).toHaveLength(1)
  })

  it("方式 select 切换发 update:denoise 且不发 commit", async () => {
    const wrapper = mountPanel({
      denoise: { enabled: true, strategy: "chroma", strength: 0.5 },
      strategies: ["chroma", "nafnet"],
    })
    await wrapper.get("[data-testid=denoise-strategy]").setValue("nafnet")
    expect(wrapper.emitted("update:denoise")!.at(-1)?.[0]).toMatchObject({
      strategy: "nafnet",
      enabled: true,
    })
    expect(wrapper.emitted("denoise-strength-commit")).toBeFalsy()
  })
})
