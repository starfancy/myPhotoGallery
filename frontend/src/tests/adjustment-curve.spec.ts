import {
  CURVE_LUT_SIZE,
  DEFAULT_CURVE_POINTS,
  buildCurveLut,
  identityCurveLut,
  monotoneCubic,
} from "../lib/adjustments/curve"

describe("monotone cubic curve", () => {
  it("default two-point curve is the identity y=x", () => {
    const f = monotoneCubic(DEFAULT_CURVE_POINTS)
    expect(f(0)).toBe(0)
    expect(f(0.5)).toBeCloseTo(0.5, 10)
    expect(f(1)).toBe(1)
  })

  it("clamps evaluation outside the point range to endpoint y values", () => {
    const f = monotoneCubic([{ x: 0.2, y: 0.1 }, { x: 0.8, y: 0.9 }])
    expect(f(-1)).toBe(0.1)
    expect(f(2)).toBe(0.9)
  })

  it("passes through every control point exactly", () => {
    const pts = [
      { x: 0, y: 0 }, { x: 0.25, y: 0.2 }, { x: 0.5, y: 0.55 },
      { x: 0.75, y: 0.8 }, { x: 1, y: 1 },
    ]
    const f = monotoneCubic(pts)
    for (const p of pts) expect(f(p.x)).toBeCloseTo(p.y, 10)
  })

  it("never decreases on a monotone-nondecreasing point set", () => {
    const pts = [
      { x: 0, y: 0 }, { x: 0.25, y: 0.2 }, { x: 0.5, y: 0.55 },
      { x: 0.75, y: 0.8 }, { x: 1, y: 1 },
    ]
    const f = monotoneCubic(pts)
    let prev = -1
    for (let i = 0; i <= 100; i++) {
      const v = f(i / 100)
      expect(v).toBeGreaterThanOrEqual(prev - 1e-12)
      prev = v
    }
  })

  it("handles a flat segment (equal y neighbors) without overshoot", () => {
    const f = monotoneCubic([
      { x: 0, y: 0 }, { x: 0.4, y: 0.4 }, { x: 0.6, y: 0.4 }, { x: 1, y: 1 },
    ])
    for (let i = 0; i <= 100; i++) {
      const v = f(i / 100)
      expect(v).toBeGreaterThanOrEqual(-1e-12)
      expect(v).toBeLessThanOrEqual(1 + 1e-12)
    }
  })

  it("rejects non-increasing x and point sets under two points", () => {
    expect(() => monotoneCubic([{ x: 0.5, y: 0 }, { x: 0.5, y: 1 }])).toThrow()
    expect(() => monotoneCubic([{ x: 0, y: 0 }])).toThrow()
  })
})

describe("curve LUT baking", () => {
  it("identity LUT stores rgb=i and alpha=255", () => {
    const lut = identityCurveLut()
    expect(lut).toHaveLength(CURVE_LUT_SIZE * 4)
    expect(lut[0]).toBe(0)
    expect(lut[3]).toBe(255)
    expect(lut[255 * 4]).toBe(255)
    expect(lut[255 * 4 + 1]).toBe(255)
    expect(lut[255 * 4 + 3]).toBe(255)
  })

  it("baked default curve equals the identity LUT", () => {
    expect(Array.from(buildCurveLut(DEFAULT_CURVE_POINTS))).toEqual(Array.from(identityCurveLut()))
  })

  it("bakes an S-curve into clamped 0..255 RGBA bytes with gray channels equal", () => {
    const lut = buildCurveLut([
      { x: 0, y: 0 }, { x: 0.5, y: 0.42 }, { x: 1, y: 1 },
    ])
    expect(lut.length).toBe(CURVE_LUT_SIZE * 4)
    for (let i = 0; i < CURVE_LUT_SIZE; i++) {
      expect(lut[i * 4]).toBe(lut[i * 4 + 1])
      expect(lut[i * 4 + 1]).toBe(lut[i * 4 + 2])
      expect(lut[i * 4 + 3]).toBe(255)
      expect(lut[i * 4]).toBeGreaterThanOrEqual(0)
      expect(lut[i * 4]).toBeLessThanOrEqual(255)
    }
    // 中点被压暗：128 号输入的输出字节小于 128
    expect(lut[128 * 4]).toBeLessThan(128)
  })
})
