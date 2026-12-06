/**
 * 纵向 strip treemap 布局（Bederson/Shneiderman/Wattenberg strip 算法的纵向版）。
 * 纯函数、无 DOM 依赖；以 100×100 虚拟容器计算，输出坐标可直接作为 CSS 百分比。
 * 列从左到右排布，列内单元格自上而下严格按输入顺序堆叠；每列宽度由
 * 「加入下一项是否改善列内最差宽高比」决定。宽容器（如概览页 h-72 面板）下
 * 实测宽高比远优于 squarified：小类被收进末列堆叠而非各自成细竖条。
 * 输入需已按 count 降序；count<=0 的项被过滤，函数本身不排序。
 */

export interface TreemapInput {
  name: string
  count: number
}

export interface TreemapRect extends TreemapInput {
  /** 相对容器的百分比坐标与尺寸，取值 0..100 */
  x: number
  y: number
  w: number
  h: number
}

interface Cell extends TreemapInput {
  area: number
}

export function verticalStrip(
  items: TreemapInput[],
  w = 100,
  h = 100,
): TreemapRect[] {
  const positive = items.filter((i) => i.count > 0)
  if (positive.length === 0) return []

  const total = positive.reduce((s, i) => s + i.count, 0)
  const queue: Cell[] = positive.map((i) => ({
    ...i,
    area: (i.count / total) * w * h,
  }))

  const out: TreemapRect[] = []
  let x = 0

  // 列宽 = 列内总面积 / 容器高度（列始终通高）
  const colWidth = (col: Cell[]) =>
    col.reduce((s, c) => s + c.area, 0) / h

  // 列内最差宽高比（>=1）
  const worstRatio = (col: Cell[], cw: number): number => {
    let worst = 0
    for (const c of col) {
      const ch = c.area / cw
      worst = Math.max(worst, cw / ch, ch / cw)
    }
    return worst
  }

  while (queue.length > 0) {
    let col: Cell[] = [queue[0]]
    let cw = colWidth(col)
    let best = worstRatio(col, cw)
    let i = 1
    // 入列能改善（或持平）最差宽高比就继续吞并，持平也吞并以减少列数
    while (i < queue.length) {
      const trial = [...col, queue[i]]
      const trialW = colWidth(trial)
      const trialRatio = worstRatio(trial, trialW)
      if (trialRatio <= best) {
        col = trial
        cw = trialW
        best = trialRatio
        i++
      } else {
        break
      }
    }

    let cy = 0
    col.forEach((c, idx) => {
      // 列内最后一块吃满剩余高度，吸收累计浮点误差，保证底边贴齐
      const ch = idx === col.length - 1 ? h - cy : c.area / cw
      out.push({ name: c.name, count: c.count, x, y: cy, w: cw, h: ch })
      cy += ch
    })

    x += cw
    queue.splice(0, col.length)
  }

  // 浮点兜底：把 ±1e-6 级的越界夹回边界；最后一列宽度贴齐容器右缘
  return out.map((r, idx) => ({
    ...r,
    x: snap(r.x),
    y: snap(r.y),
    w: idx === out.length - 1 ? snap(w - r.x) : snap(r.w),
    h: snap(r.h),
  }))
}

function snap(v: number): number {
  if (v < 0 && v > -1e-6) return 0
  if (v > 100 && v < 100 + 1e-6) return 100
  return v
}
