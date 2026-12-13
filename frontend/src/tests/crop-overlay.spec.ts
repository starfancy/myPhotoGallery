import { mount } from "@vue/test-utils"
import CropOverlay from "../components/editor/CropOverlay.vue"
import {
  DEFAULT_GEOMETRY,
  displayRect,
  type GeometryState,
} from "../lib/adjustments/geometry"

/** jsdom 无布局：覆盖层固定 100×100，clientX/Y 即归一化坐标百分比。 */
function stubRect(wrapper: ReturnType<typeof mount>) {
  vi.spyOn(wrapper.get('[data-test="crop-overlay"]').element, "getBoundingClientRect")
    .mockReturnValue({
      left: 0, top: 0, width: 100, height: 100,
      right: 100, bottom: 100, x: 0, y: 0,
    } as DOMRect)
}

function mountOverlay(g: GeometryState = { ...DEFAULT_GEOMETRY }) {
  return mount(CropOverlay, { props: { geometry: g } })
}

/** jsdom 无 PointerEvent 构造器：与 curve-editor.spec 同模式，用 MouseEvent 派发同名事件。 */
function pointer(type: string, x: number, y: number): MouseEvent {
  return new MouseEvent(type, {
    bubbles: true, cancelable: true, clientX: x, clientY: y,
  })
}

describe("CropOverlay", () => {
  it("renders toolbar, full-frame box, nine-grid lines and eight handles by default", () => {
    const w = mountOverlay()
    for (const t of ["crop-rotate-ccw", "crop-rotate-cw", "crop-reset", "crop-done"]) {
      expect(w.find(`[data-test="${t}"]`).exists()).toBe(true)
    }
    expect(w.findAll(".crop-vline")).toHaveLength(2)
    expect(w.findAll(".crop-hline")).toHaveLength(2)
    expect(w.findAll(".crop-handle")).toHaveLength(8)
    const box = w.get(".crop-box").attributes("style")
    expect(box).toContain("left: 0%")
    expect(box).toContain("width: 100%")
  })

  it("positions the box from displayRect so rotation swaps the visual rectangle", () => {
    const g: GeometryState = {
      rotation: 90,
      crop: { x: 0.2, y: 0.1, w: 0.5, h: 0.4 },
    }
    const w = mountOverlay(g)
    const r = displayRect(g)
    const style = w.get(".crop-box").attributes("style")
    expect(style).toContain(`left: ${r.x * 100}%`)
    expect(style).toContain(`top: ${r.y * 100}%`)
    expect(style).toContain(`width: ${r.w * 100}%`)
    expect(style).toContain(`height: ${r.h * 100}%`)
  })

  it("九宫格线与手柄使用裁剪框内部局部坐标，不随框的绝对位置双重偏移", () => {
    // 非满幅裁剪：若子元素错用 overlay 绝对坐标，百分比会相对 crop-box 二次解析而错位
    const g: GeometryState = {
      rotation: 0,
      crop: { x: 0.2, y: 0.1, w: 0.5, h: 0.4 },
    }
    const w = mountOverlay(g)
    const [v1, v2] = w.findAll(".crop-vline")
    expect(v1.attributes("style")).toContain("left: 33.333")
    expect(v2.attributes("style")).toContain("left: 66.666")
    expect(v1.attributes("style")).toContain("top: 0%")
    expect(v1.attributes("style")).toContain("height: 100%")
    const [h1, h2] = w.findAll(".crop-hline")
    expect(h1.attributes("style")).toContain("top: 33.333")
    expect(h2.attributes("style")).toContain("top: 66.666")
    expect(h1.attributes("style")).toContain("left: 0%")
    expect(h1.attributes("style")).toContain("width: 100%")
    // 8 手柄：角点 0/100%、边中点 50%，全部是框内局部坐标
    const byHandle = Object.fromEntries(
      w.findAll(".crop-handle").map((el) => [el.attributes("data-handle"), el.attributes("style")]),
    )
    expect(byHandle.nw).toContain("left: 0%")
    expect(byHandle.nw).toContain("top: 0%")
    expect(byHandle.n).toContain("left: 50%")
    expect(byHandle.n).toContain("top: 0%")
    expect(byHandle.se).toContain("left: 100%")
    expect(byHandle.se).toContain("top: 100%")
    expect(byHandle.w).toContain("left: 0%")
    expect(byHandle.w).toContain("top: 50%")
    // 任何子元素样式都不得出现框原点 r.x=20%/r.y=10% 的绝对坐标泄漏
    for (const el of [...w.findAll(".crop-vline"), ...w.findAll(".crop-hline"), ...w.findAll(".crop-handle")]) {
      expect(el.attributes("style")).not.toContain("20%")
      expect(el.attributes("style")).not.toContain("10%")
    }
  })

  it("toolbar emits rotate direction, reset and exit", async () => {
    const w = mountOverlay()
    await w.get('[data-test="crop-rotate-cw"]').trigger("click")
    await w.get('[data-test="crop-rotate-ccw"]').trigger("click")
    expect(w.emitted("rotate")!.map((e) => e[0])).toEqual([1, -1])
    await w.get('[data-test="crop-reset"]').trigger("click")
    expect(w.emitted("reset")).toBeTruthy()
    await w.get('[data-test="crop-done"]').trigger("click")
    expect(w.emitted("exit")).toBeTruthy()
  })

  it("draws a new crop rect by dragging on the overlay outside the box", async () => {
    const w = mountOverlay()
    stubRect(w)
    const root = w.get('[data-test="crop-overlay"]')
    await root.element.dispatchEvent(pointer("pointerdown", 10, 10))
    await root.element.dispatchEvent(pointer("pointermove", 60, 60))
    await root.element.dispatchEvent(pointer("pointerup", 60, 60))
    const g = w.emitted("update:geometry")!.at(-1)![0] as GeometryState
    expect(g.crop).not.toBeNull()
    // 默认几何下显示坐标即源坐标：框约 (0.1,0.1)→(0.6,0.6)
    expect(g.crop!.x).toBeCloseTo(0.1, 6)
    expect(g.crop!.y).toBeCloseTo(0.1, 6)
    expect(g.crop!.w).toBeCloseTo(0.5, 6)
    expect(g.crop!.h).toBeCloseTo(0.5, 6)
  })

  it("rejects draw gestures smaller than the 5% minimum edge", async () => {
    const w = mountOverlay()
    stubRect(w)
    const root = w.get('[data-test="crop-overlay"]')
    await root.element.dispatchEvent(pointer("pointerdown", 50, 50))
    await root.element.dispatchEvent(pointer("pointermove", 52, 52))
    expect(w.emitted("update:geometry")).toBeFalsy()
  })

  it("se handle drag resizes the crop and clamps to the unit bounds", async () => {
    const g: GeometryState = {
      rotation: 0,
      crop: { x: 0.2, y: 0.2, w: 0.6, h: 0.6 },
    }
    const w = mountOverlay(g)
    stubRect(w)
    const se = w.get('[data-handle="se"]')
    await se.element.dispatchEvent(pointer("pointerdown", 80, 80))
    await w.get('[data-test="crop-overlay"]').element
      .dispatchEvent(pointer("pointermove", 95, 95))
    // 不做 syncGeometry：props 保持原始 .6 裁剪，下面的钳位断言才能以原矩形为基准
    // 显示 (.95,.95) 经 displayToSource 映进裁剪区：源点 = .2+.6*.95 = .77，
    // se 拖到 (.77,.77) → 新矩形 (.2,.2,.57,.57)
    const updated = w.emitted("update:geometry")!.at(-1)![0] as GeometryState
    expect(updated.crop!.x).toBeCloseTo(0.2, 6)
    expect(updated.crop!.y).toBeCloseTo(0.2, 6)
    expect(updated.crop!.w).toBeCloseTo(0.57, 6)
    expect(updated.crop!.h).toBeCloseTo(0.57, 6)

    // 继续拖出显示边界：显示点钳到 (1,1) → 源 (.8,.8)，不出界、不出负宽
    await w.get('[data-test="crop-overlay"]').element
      .dispatchEvent(pointer("pointermove", 140, 140))
    const clamped = w.emitted("update:geometry")!.at(-1)![0] as GeometryState
    expect(clamped.crop!.x + clamped.crop!.w).toBeLessThanOrEqual(1)
    expect(clamped.crop!.y + clamped.crop!.h).toBeLessThanOrEqual(1)
    expect(clamped.crop!.w).toBeCloseTo(0.6, 6)
  })

  it("box body drag translates the crop and clamps at the bounds", async () => {
    const g: GeometryState = {
      rotation: 0,
      crop: { x: 0.2, y: 0.2, w: 0.6, h: 0.6 },
    }
    const w = mountOverlay(g)
    stubRect(w)
    const box = w.get(".crop-box")
    await box.element.dispatchEvent(pointer("pointerdown", 50, 50))
    await w.get('[data-test="crop-overlay"]').element
      .dispatchEvent(pointer("pointermove", 80, 80))
    const moved = w.emitted("update:geometry")!.at(-1)![0] as GeometryState
    // 起手显示 (.5,.5)→源 (.5,.5)；移动到显示 (.8,.8)→源 (.68,.68)，源空间位移 .18；
    // .2+.18=.38 未撞 1-.6=.4 的边，宽高保持 .6
    expect(moved.crop!.x).toBeCloseTo(0.38, 6)
    expect(moved.crop!.y).toBeCloseTo(0.38, 6)
    expect(moved.crop!.w).toBeCloseTo(0.6, 6)
    expect(moved.crop!.h).toBeCloseTo(0.6, 6)
  })

  it("keeps crop in source space when rotated 90 (handle math goes through displayToSource)", async () => {
    const g: GeometryState = {
      rotation: 90,
      crop: { x: 0.2, y: 0.2, w: 0.6, h: 0.6 },
    }
    const w = mountOverlay(g)
    stubRect(w)
    // 视觉 se 手柄拖到显示右下角：源坐标经 90° 反演，crop 仍为合法源空间矩形
    const se = w.get('[data-handle="se"]')
    await se.element.dispatchEvent(pointer("pointerdown", 80, 80))
    await w.get('[data-test="crop-overlay"]').element
      .dispatchEvent(pointer("pointermove", 90, 90))
    const out = w.emitted("update:geometry")!.at(-1)![0] as GeometryState
    expect(out.rotation).toBe(90)
    expect(out.crop).not.toBeNull()
    for (const v of [out.crop!.x, out.crop!.y, out.crop!.w, out.crop!.h]) {
      expect(v).toBeGreaterThanOrEqual(0)
      expect(v).toBeLessThanOrEqual(1)
    }
    expect(out.crop!.x + out.crop!.w).toBeLessThanOrEqual(1)
    expect(out.crop!.y + out.crop!.h).toBeLessThanOrEqual(1)
  })

  it("suppresses native gestures on every pointerdown (preventDefault)", () => {
    const w = mountOverlay()
    stubRect(w)
    const ev = pointer("pointerdown", 50, 50)
    w.get('[data-test="crop-overlay"]').element.dispatchEvent(ev)
    expect(ev.defaultPrevented).toBe(true)
  })

  /** 真实父组件闭环：每次 emit 后新 geometry 灌回 props（视图 onGeometryUpdate 的行为）。 */
  async function syncProps(wrapper: ReturnType<typeof mount>) {
    const payload = wrapper.emitted("update:geometry")!.at(-1)![0] as GeometryState
    await wrapper.setProps({ geometry: payload })
  }

  it("闭环回归：框体平移时 props 回流不产生漂移，静止指针的重复 move 结果恒定", async () => {
    const g: GeometryState = {
      rotation: 0,
      crop: { x: 0.2, y: 0.2, w: 0.6, h: 0.6 },
    }
    const w = mountOverlay(g)
    stubRect(w)
    const root = w.get('[data-test="crop-overlay"]').element
    await w.get(".crop-box").element.dispatchEvent(pointer("pointerdown", 50, 50))
    await root.dispatchEvent(pointer("pointermove", 80, 80))
    const first = (w.emitted("update:geometry")!.at(-1)![0] as GeometryState).crop!
    await syncProps(w)
    // 指针停在 (80,80) 不动，再发一次 move：有反馈漂移时结果会继续变化
    await root.dispatchEvent(pointer("pointermove", 80, 80))
    const second = (w.emitted("update:geometry")!.at(-1)![0] as GeometryState).crop!
    expect(second).toEqual(first)
    // 跟手性：显示位移 .3 在源空间（rotation 0）也是 .3，框从 .2 移到 .38（未撞 .4 的边）
    expect(second.x).toBeCloseTo(0.38, 6)
  })

  it("闭环回归：手柄缩放时 props 回流不产生漂移，静止指针的重复 move 结果恒定", async () => {
    const g: GeometryState = {
      rotation: 0,
      crop: { x: 0.2, y: 0.2, w: 0.6, h: 0.6 },
    }
    const w = mountOverlay(g)
    stubRect(w)
    const root = w.get('[data-test="crop-overlay"]').element
    await w.get('[data-handle="se"]').element.dispatchEvent(pointer("pointerdown", 80, 80))
    await root.dispatchEvent(pointer("pointermove", 95, 95))
    const first = (w.emitted("update:geometry")!.at(-1)![0] as GeometryState).crop!
    await syncProps(w)
    await root.dispatchEvent(pointer("pointermove", 95, 95))
    const second = (w.emitted("update:geometry")!.at(-1)![0] as GeometryState).crop!
    expect(second).toEqual(first)
  })
})
