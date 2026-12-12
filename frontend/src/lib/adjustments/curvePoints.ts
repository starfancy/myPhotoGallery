/**
 * CurveEditor 的控制点纯操作：全部不可变更新，坐标归一化 0..1。
 * 拒绝场景返回原数组引用（===），调用方据此判断是否被接受；不抛异常、不碰 DOM。
 */
import { CURVE_POINT_LIMIT, type CurvePoint } from "./curve"

/** 相邻控制点 x 的最小间距，防止点堆叠加不出可编辑区间。 */
export const CURVE_MIN_GAP = 0.005

function clamp01(v: number): number {
  return Math.min(1, Math.max(0, v))
}

/** 按 x 有序插入；间距不足或超过 16 点上限时拒绝（返回原数组）。 */
export function addPoint(points: CurvePoint[], p: CurvePoint): CurvePoint[] {
  const point: CurvePoint = { x: clamp01(p.x), y: clamp01(p.y) }
  if (points.length >= CURVE_POINT_LIMIT) return points
  const index = points.findIndex((q) => q.x > point.x)
  const at = index === -1 ? points.length : index
  const left = points[at - 1]
  const right = points[at]
  if (left && point.x - left.x < CURVE_MIN_GAP) return points
  if (right && right.x - point.x < CURVE_MIN_GAP) return points
  const next = [...points]
  next.splice(at, 0, point)
  return next
}

/**
 * 移动第 index 点：y 钳 0..1；x 钳在左右邻点之间（各留 CURVE_MIN_GAP）；
 * 首尾端点 x 锁死 0/1（y 仍可动）。插入期守卫保证邻点间距 ≥ 2*CURVE_MIN_GAP，
 * 因此 minX ≤ maxX 恒成立，移动后严格递增不被破坏。
 */
export function movePoint(
  points: CurvePoint[],
  index: number,
  x: number,
  y: number,
): CurvePoint[] {
  if (index < 0 || index >= points.length) return points
  const next = points.map((p) => ({ ...p }))
  const cur = next[index]
  cur.y = clamp01(y)
  if (index === 0) {
    cur.x = 0
  } else if (index === points.length - 1) {
    cur.x = 1
  } else {
    const minX = next[index - 1].x + CURVE_MIN_GAP
    const maxX = next[index + 1].x - CURVE_MIN_GAP
    cur.x = Math.min(maxX, Math.max(minX, clamp01(x)))
  }
  return next
}

/** 删除第 index 点；首尾端点禁止删除（保证定义域全覆盖）。 */
export function removePoint(points: CurvePoint[], index: number): CurvePoint[] {
  if (index <= 0 || index >= points.length - 1) return points
  const next = [...points]
  next.splice(index, 1)
  return next
}
