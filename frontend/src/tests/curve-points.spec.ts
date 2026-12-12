import { CURVE_POINT_LIMIT, type CurvePoint } from "../lib/adjustments/curve"
import {
  CURVE_MIN_GAP,
  addPoint,
  movePoint,
  removePoint,
} from "../lib/adjustments/curvePoints"

const twoPoints = (): CurvePoint[] => [
  { x: 0, y: 0 },
  { x: 1, y: 1 },
]

describe("curve point operations", () => {
  it("addPoint inserts in x order and does not mutate the input", () => {
    const src = twoPoints()
    const next = addPoint(src, { x: 0.5, y: 0.4 })
    expect(next.map((p) => p.x)).toEqual([0, 0.5, 1])
    expect(src).toHaveLength(2) // 入参未动
    expect(next).not.toBe(src)
  })

  it("clamps inserted x/y into 0..1", () => {
    // 选在区间内部，避免钳到端点后被 CURVE_MIN_GAP 守卫拒绝（端点零距离）
    const next = addPoint(twoPoints(), { x: 0.7, y: -3 })
    expect(next[1]).toEqual({ x: 0.7, y: 0 })
  })

  it("rejects points closer than CURVE_MIN_GAP to a neighbor and returns the same array", () => {
    const src = addPoint(twoPoints(), { x: 0.5, y: 0.5 })
    const rejected = addPoint(src, { x: 0.5 + CURVE_MIN_GAP / 2, y: 0.2 })
    expect(rejected).toBe(src)
  })

  it("rejects beyond the 16-point limit", () => {
    let pts = twoPoints()
    for (let i = 1; i < CURVE_POINT_LIMIT - 1; i++) {
      pts = addPoint(pts, { x: i / CURVE_POINT_LIMIT, y: 0.5 })
    }
    expect(pts).toHaveLength(CURVE_POINT_LIMIT)
    const rejected = addPoint(pts, { x: 0.99, y: 0.5 })
    expect(rejected).toBe(pts)
  })

  it("movePoint clamps y to 0..1 and keeps x strictly between neighbors", () => {
    const src = addPoint(twoPoints(), { x: 0.5, y: 0.5 })
    // x=-5 钳到邻点下界 0.005、y=5 钳到 1（参数顺序 x 在前 y 在后）
    const next = movePoint(src, 1, -5, 5)
    expect(next[1].x).toBeLessThan(1)
    expect(next[1].x).toBeGreaterThan(0)
    expect(next[1].y).toBe(1) // y 钳到 1
    expect(src[1]).toEqual({ x: 0.5, y: 0.5 }) // 不可变
  })

  it("movePoint locks endpoint x to 0/1 but allows y changes", () => {
    const src = twoPoints()
    const first = movePoint(src, 0, 0.7, 0.3)
    expect(first[0]).toEqual({ x: 0, y: 0.3 })
    const last = movePoint(src, 1, 0.2, 0.7)
    expect(last[1]).toEqual({ x: 1, y: 0.7 })
  })

  it("removePoint deletes interior points but protects both endpoints", () => {
    const src = addPoint(twoPoints(), { x: 0.5, y: 0.5 })
    expect(removePoint(src, 1)).toHaveLength(2)
    expect(removePoint(src, 0)).toBe(src)
    expect(removePoint(src, 2)).toBe(src)
  })

  it("movePoint with an out-of-range index returns the same array", () => {
    const src = twoPoints()
    expect(movePoint(src, 9, 0.5, 0.5)).toBe(src)
  })
})
