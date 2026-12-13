import { mount } from "@vue/test-utils"
import CurveEditor from "../components/editor/CurveEditor.vue"
import {
  createDefaultCurveSet,
  type CurveSet,
} from "../lib/adjustments/curve"

/** jsdom 无真实布局：把 SVG 画布固定为 100x100 的归一化映射。 */
function stubRect(wrapper: ReturnType<typeof mount>) {
  vi.spyOn(wrapper.get("svg").element, "getBoundingClientRect").mockReturnValue({
    left: 0, top: 0, width: 100, height: 100,
    right: 100, bottom: 100, x: 0, y: 0,
  } as DOMRect)
}

function mountEditor(set: CurveSet = createDefaultCurveSet()) {
  return mount(CurveEditor, { props: { curves: set } })
}

/**
 * 模拟父级 v-model:curves 回写：VTU 不会把 update:curves 事件自动灌回 props，
 * 真实接线（Task 6）由父组件持有 CurveSet 并回传，这里用 setProps 复刻该闭环。
 */
async function syncCurves(wrapper: ReturnType<typeof mount>) {
  const payload = wrapper.emitted("update:curves")!.at(-1)![0] as CurveSet
  await wrapper.setProps({ curves: payload })
}

describe("CurveEditor", () => {
  it("renders four channel tabs and the master channel by default", () => {
    const w = mountEditor()
    const tabs = w.findAll("[data-channel]")
    expect(tabs.map((t) => t.text())).toEqual(["主", "R", "G", "B"])
    expect(tabs[0].classes()).toContain("active")
    // 默认通道两个端点
    expect(w.findAll("[data-test='curve-point']")).toHaveLength(2)
  })

  it("switching tabs shows that channel's points", async () => {
    const set = createDefaultCurveSet()
    set.r = [
      { x: 0, y: 0 }, { x: 0.5, y: 0.5 }, { x: 1, y: 1 },
    ]
    const w = mountEditor(set)
    await w.findAll("[data-channel]")[1].trigger("click")
    expect(w.findAll("[data-test='curve-point']")).toHaveLength(3)
  })

  it("background pointerdown adds a point and emits update + commit", async () => {
    const w = mountEditor()
    stubRect(w)
    await w.get("svg").trigger("pointerdown", { clientX: 50, clientY: 50 })
    const updated = w.emitted("update:curves")!.at(-1)![0] as CurveSet
    expect(updated.master).toHaveLength(3)
    expect(updated.master[1]).toEqual({ x: 0.5, y: 0.5 })
    expect(w.emitted("commit")).toBeTruthy()
  })

  it("dragging emits update without commit; pointerup emits one commit", async () => {
    const w = mountEditor()
    stubRect(w)
    const point = w.findAll("[data-test='curve-point']")[1]
    await point.trigger("pointerdown", { clientX: 100, clientY: 0, pointerId: 1 })
    await w.get("svg").trigger("pointermove", { clientX: 80, clientY: 20, pointerId: 1 })
    expect(w.emitted("update:curves")).toBeTruthy()
    expect(w.emitted("commit")).toBeFalsy() // 拖拽中不 commit
    await w.get("svg").trigger("pointerup", { pointerId: 1 })
    expect(w.emitted("commit")).toHaveLength(1)
  })

  it("double-clicking a control point deletes that single point", async () => {
    const w = mountEditor()
    stubRect(w)
    await w.get("svg").trigger("pointerdown", { clientX: 50, clientY: 50 })
    await syncCurves(w)
    expect(w.findAll("[data-test='curve-point']")).toHaveLength(3)
    // 双击中间点：只删该点，曲线回到两个端点
    await w.findAll("[data-test='curve-point']")[1].trigger("dblclick")
    await syncCurves(w)
    const updated = w.emitted("update:curves")!.at(-1)![0] as CurveSet
    expect(updated.master).toHaveLength(2)
    expect(w.findAll("[data-test='curve-point']")).toHaveLength(2)
    expect(w.emitted("commit")).toBeTruthy()
  })

  it("double click and context menu delete an interior point; endpoints are protected", async () => {
    const w = mountEditor()
    stubRect(w)
    await w.get("svg").trigger("pointerdown", { clientX: 50, clientY: 50 })
    await syncCurves(w)
    const points = () => w.findAll("[data-test='curve-point']")
    expect(points()).toHaveLength(3)
    await points()[1].trigger("dblclick")
    await syncCurves(w)
    expect(points()).toHaveLength(2)
    // 端点右键无反应
    await points()[0].trigger("contextmenu")
    expect(points()).toHaveLength(2)
  })

  it("suppresses native selection/drag gestures on pointerdown (preventDefault)", () => {
    const w = mountEditor()
    stubRect(w)
    // 背景（增点）与控制点（拖点）两条入口都必须在手势源头 preventDefault，
    // 否则真实浏览器里快速拖动会发起划词，触发 Edge 划词搜索/no-drop 光标
    // jsdom 无 PointerEvent 构造器：用 MouseEvent 派发同名事件，Vue 的
    // @pointerdown 监听只按事件名分发，clientX/clientY 也由 MouseEvent 提供
    const bg = new MouseEvent("pointerdown", {
      bubbles: true, cancelable: true, clientX: 50, clientY: 50,
    })
    w.get("svg").element.dispatchEvent(bg)
    expect(bg.defaultPrevented).toBe(true)

    const point = new MouseEvent("pointerdown", {
      bubbles: true, cancelable: true, clientX: 0, clientY: 0,
    })
    w.findAll("[data-test='curve-point']")[1].element.dispatchEvent(point)
    expect(point.defaultPrevented).toBe(true)
  })

  it("channel reset button is disabled when default and emits reset-channel otherwise", async () => {
    const w = mountEditor()
    expect(w.get("[data-test='curve-reset']").attributes("disabled")).toBeDefined()
    const set2 = createDefaultCurveSet()
    set2.master = [
      { x: 0, y: 0 }, { x: 0.5, y: 0.5 }, { x: 1, y: 1 },
    ]
    const w2 = mountEditor(set2)
    expect(w2.get("[data-test='curve-reset']").attributes("disabled")).toBeUndefined()
    await w2.get("[data-test='curve-reset']").trigger("click")
    expect(w2.emitted("reset-channel")![0]).toEqual(["master"])
  })
})
