import { nextTick } from "vue"
import { useAdjustments } from "../lib/adjustments/useAdjustments"
import { DEFAULT_PARAMS } from "../lib/adjustments/types"
import {
  createDefaultCurveSet,
  isDefaultCurveSet,
  type CurveSet,
} from "../lib/adjustments/curve"
import { DEFAULT_GEOMETRY, type GeometryState } from "../lib/adjustments/geometry"
import { createDefaultDenoise } from "../lib/adjustments/denoise"

describe("useAdjustments", () => {
  beforeEach(() => {
    vi.useFakeTimers()
    vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
      return setTimeout(() => cb(performance.now()), 16) as unknown as number
    })
    vi.stubGlobal("cancelAnimationFrame", (id: number) => clearTimeout(id))
  })
  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
  })

  it("starts from zero defaults and is not dirty", () => {
    const a = useAdjustments()
    expect(a.params.value).toEqual(DEFAULT_PARAMS)
    expect(a.dirty.value).toBe(false)
  })

  it("coalesces multiple scheduleRender calls into one draw per frame", () => {
    const a = useAdjustments()
    const draw = vi.fn()
    a.scheduleRender(draw)
    a.scheduleRender(draw)
    a.scheduleRender(draw)
    expect(draw).not.toHaveBeenCalled()
    vi.advanceTimersByTime(20)
    expect(draw).toHaveBeenCalledTimes(1)
  })

  it("marks dirty after a field changes", async () => {
    const a = useAdjustments()
    a.params.value.exposure = 1
    await nextTick()
    expect(a.dirty.value).toBe(true)
  })

  it("resetField restores one field only", () => {
    const a = useAdjustments()
    a.params.value.exposure = 1.5
    a.params.value.contrast = 20
    a.resetField("exposure")
    expect(a.params.value.exposure).toBe(0)
    expect(a.params.value.contrast).toBe(20)
  })

  it("resetGroup zeroes only the named group fields", () => {
    const a = useAdjustments()
    a.params.value.contrast = 30
    a.params.value.temperature = 40
    a.resetGroup("light")
    expect(a.params.value.contrast).toBe(0)
    expect(a.params.value.temperature).toBe(40) // 颜色组不受影响
  })

  it("resetAll restores every field to zero and clears dirty", async () => {
    const a = useAdjustments()
    a.params.value.saturation = -50
    a.params.value.tint = 8
    a.resetAll()
    expect(a.params.value).toEqual(DEFAULT_PARAMS)
    await nextTick()
    expect(a.dirty.value).toBe(false)
  })

  it("exposes a default CurveSet and stays clean until curves change", async () => {
    const a = useAdjustments()
    expect(isDefaultCurveSet(a.curves.value)).toBe(true)
    expect(a.dirty.value).toBe(false)
    const edited: CurveSet = {
      ...createDefaultCurveSet(),
      master: [{ x: 0, y: 0 }, { x: 1, y: 0.5 }],
    }
    a.curves.value = edited
    await nextTick()
    expect(a.dirty.value).toBe(true)
  })

  it("resetChannel restores one channel only", () => {
    const a = useAdjustments()
    a.curves.value = {
      ...createDefaultCurveSet(),
      master: [{ x: 0, y: 0 }, { x: 1, y: 0.5 }],
      r: [{ x: 0, y: 0 }, { x: 1, y: 0.6 }],
    }
    a.resetChannel("master")
    expect(a.curves.value.master).toEqual([{ x: 0, y: 0 }, { x: 1, y: 1 }])
    expect(a.curves.value.r).toEqual([{ x: 0, y: 0 }, { x: 1, y: 0.6 }])
  })

  it("resetCurves restores every channel and clears dirty", async () => {
    const a = useAdjustments()
    a.curves.value = {
      ...createDefaultCurveSet(),
      b: [{ x: 0, y: 0 }, { x: 1, y: 0.2 }],
    }
    a.resetCurves()
    expect(isDefaultCurveSet(a.curves.value)).toBe(true)
    await nextTick()
    expect(a.dirty.value).toBe(false)
  })

  it("resetAll restores both scalar params and curves", async () => {
    const a = useAdjustments()
    a.params.value.exposure = 1
    a.curves.value = {
      ...createDefaultCurveSet(),
      master: [{ x: 0, y: 0 }, { x: 1, y: 0.5 }],
    }
    a.resetAll()
    expect(a.params.value).toEqual(DEFAULT_PARAMS)
    expect(isDefaultCurveSet(a.curves.value)).toBe(true)
    await nextTick()
    expect(a.dirty.value).toBe(false)
  })

  it("geometry starts at DEFAULT_GEOMETRY and does not affect dirty initially", () => {
    const a = useAdjustments()
    expect(a.geometry.value).toEqual(DEFAULT_GEOMETRY)
    expect(a.dirty.value).toBe(false)
  })

  it("marks dirty after rotation or crop changes", async () => {
    const a = useAdjustments()
    a.geometry.value = { rotation: 90, crop: null }
    await nextTick()
    expect(a.dirty.value).toBe(true)

    a.resetGeometry()
    const cropped: GeometryState = { rotation: 0, crop: { x: 0.1, y: 0.1, w: 0.5, h: 0.5 } }
    a.geometry.value = cropped
    await nextTick()
    expect(a.dirty.value).toBe(true)
  })

  it("resetGeometry restores rotation and crop without touching scalar params", () => {
    const a = useAdjustments()
    a.params.value.exposure = 1
    a.geometry.value = { rotation: 180, crop: { x: 0.2, y: 0.2, w: 0.4, h: 0.4 } }
    a.resetGeometry()
    expect(a.geometry.value).toEqual(DEFAULT_GEOMETRY)
    expect(a.params.value.exposure).toBe(1)
  })

  it("resetAll restores scalar params, curves and geometry together", async () => {
    const a = useAdjustments()
    a.params.value.exposure = 1
    a.geometry.value = { rotation: 270, crop: null }
    a.curves.value = {
      ...createDefaultCurveSet(),
      master: [{ x: 0, y: 0 }, { x: 1, y: 0.5 }],
    }
    a.resetAll()
    expect(a.params.value).toEqual(DEFAULT_PARAMS)
    expect(a.geometry.value).toEqual(DEFAULT_GEOMETRY)
    expect(isDefaultCurveSet(a.curves.value)).toBe(true)
    await nextTick()
    expect(a.dirty.value).toBe(false)
  })

  it("resetGroup('effect') zeroes the four effect fields and leaves other groups", () => {
    const a = useAdjustments()
    a.params.value.dehaze = 30
    a.params.value.vignetteAmount = -20
    a.params.value.vignetteMidpoint = 40
    a.params.value.grainAmount = 20
    a.params.value.exposure = 1
    a.resetGroup("effect")
    expect(a.params.value.dehaze).toBe(0)
    expect(a.params.value.vignetteAmount).toBe(0)
    expect(a.params.value.vignetteMidpoint).toBe(0)
    expect(a.params.value.grainAmount).toBe(0)
    expect(a.params.value.exposure).toBe(1) // 光效组不受影响
  })

  it("denoise 默认关闭且不影响 dirty，开启后 dirty=true", () => {
    const a = useAdjustments()
    expect(a.denoise.value.enabled).toBe(false)
    expect(a.dirty.value).toBe(false)
    a.setDenoiseEnabled(true)
    expect(a.denoise.value.enabled).toBe(true)
    expect(a.dirty.value).toBe(true)
  })

  it("setDenoiseStrength 量化到 5 档", () => {
    const a = useAdjustments()
    a.setDenoiseStrength(0.62)
    expect(a.denoise.value.strength).toBe(0.5)
    a.setDenoiseStrength(0.9)
    expect(a.denoise.value.strength).toBe(1)
  })

  it("resetAll 与 resetDenoise 都能复位降噪状态", () => {
    const a = useAdjustments()
    a.setDenoiseEnabled(true)
    a.setDenoiseStrength(1)
    a.resetDenoise()
    expect(a.denoise.value).toEqual(createDefaultDenoise())
    a.setDenoiseEnabled(true)
    a.resetAll()
    expect(a.denoise.value.enabled).toBe(false)
  })
})
