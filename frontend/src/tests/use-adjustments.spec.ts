import { nextTick } from "vue"
import { useAdjustments } from "../lib/adjustments/useAdjustments"
import { DEFAULT_PARAMS } from "../lib/adjustments/types"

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
})
