/**
 * squarified treemap 布局（Bruls/Huijing/van Wijk）。
 * 纯函数、无 DOM 依赖；以 100×100 虚拟容器计算，输出坐标可直接作为 CSS 百分比。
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

interface Box {
  x: number
  y: number
  w: number
  h: number
}

interface Cell extends TreemapInput {
  area: number
}

export function squarify(
  items: TreemapInput[],
  w = 100,
  h = 100,
): TreemapRect[] {
  const positive = items.filter((i) => i.count > 0)
  if (positive.length === 0) return []

  const total = positive.reduce((s, i) => s + i.count, 0)
  const cells: Cell[] = positive.map((i) => ({
    ...i,
    area: (i.count / total) * w * h,
  }))

  const out: TreemapRect[] = []
  let box: Box = { x: 0, y: 0, w, h }
  let row: Cell[] = []
  let queue = [...cells]

  // 行内最差宽高比（>=1）；空行返回 Infinity，保证第一个元素总能入组
  function worstRatio(rowCells: Cell[], side: number): number {
    if (rowCells.length === 0) return Infinity
    const sum = rowCells.reduce((s, c) => s + c.area, 0)
    let rMax = 0
    let rMin = Infinity
    for (const c of rowCells) {
      const r = (side * side * c.area) / (sum * sum)
      rMax = Math.max(rMax, r)
      rMin = Math.min(rMin, r)
    }
    return Math.max(rMax, 1 / rMin)
  }

  // 把一行落地为条带；isFinal 时条带直接吃满剩余容器（吸收浮点接缝）
  function layoutRow(rowCells: Cell[], b: Box, isFinal: boolean): Box {
    const sum = rowCells.reduce((s, c) => s + c.area, 0)
    // 注意：正方形容器（w===h）走纵向条带分支，保证 75/25 等用例按宽度切分
    if (b.w > b.h) {
      // 横向条带（最短边是高）：条带厚度 = 行总面积 / 条带长度
      const stripH = isFinal ? b.h : sum / b.w
      let cx = b.x
      rowCells.forEach((c, idx) => {
        // 行内最后一块贴齐条带右边缘，避免累计浮点误差留缝
        const cw =
          idx === rowCells.length - 1 ? b.x + b.w - cx : c.area / stripH
        out.push({ name: c.name, count: c.count, x: cx, y: b.y, w: cw, h: stripH })
        cx += cw
      })
      return { x: b.x, y: b.y + stripH, w: b.w, h: b.h - stripH }
    }
    // 纵向条带（最短边是宽）
    const stripW = isFinal ? b.w : sum / b.h
    let cy = b.y
    rowCells.forEach((c, idx) => {
      const ch =
        idx === rowCells.length - 1 ? b.y + b.h - cy : c.area / stripW
      out.push({ name: c.name, count: c.count, x: b.x, y: cy, w: stripW, h: ch })
      cy += ch
    })
    return { x: b.x + stripW, y: b.y, w: b.w - stripW, h: b.h }
  }

  while (queue.length > 0) {
    const side = Math.min(box.w, box.h)
    const candidate = queue[0]
    if (
      worstRatio(row, side) >= worstRatio([...row, candidate], side)
    ) {
      row.push(candidate)
      queue = queue.slice(1)
    } else {
      box = layoutRow(row, box, false)
      row = []
    }
  }
  if (row.length > 0) layoutRow(row, box, true)

  // 浮点兜底：把 ±1e-6 级的越界夹回边界
  return out.map((r) => ({
    ...r,
    x: snap(r.x),
    y: snap(r.y),
    w: snap(r.w),
    h: snap(r.h),
  }))
}

function snap(v: number): number {
  if (v < 0 && v > -1e-6) return 0
  if (v > 100 && v < 100 + 1e-6) return 100
  return v
}
