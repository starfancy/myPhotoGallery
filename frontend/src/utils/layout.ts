export interface LayoutInput {
  w: number
  h: number
}

export interface LayoutItem extends LayoutInput {
  scaledW: number
  scaledH: number
}

export interface LayoutRow {
  items: LayoutItem[]
  height: number
}

/**
 * 按给定行高定形一行：先满足容器宽度（调用方算好的 height 已含满行缩放），
 * 再施加 600 宽度守卫——行内最宽格（最大宽高比 × 行高）不得超过 CELL_MAX_EDGE。
 * 被守卫压矮的行右侧留白、左对齐，不裁切画面。
 */
function finalizeRow(cursor: LayoutInput[], height: number): LayoutRow {
  const maxAspect = Math.max(...cursor.map((x) => x.w / x.h))
  const cappedHeight = Math.min(height, CELL_MAX_EDGE / maxAspect)
  return {
    items: cursor.map((x) => ({
      ...x,
      scaledW: (x.w / x.h) * cappedHeight,
      scaledH: cappedHeight,
    })),
    height: cappedHeight,
  }
}

export function justifiedRows(
  items: LayoutInput[],
  containerWidth: number,
  targetHeight = 200,
  gap = 4,
): LayoutRow[] {
  const rows: LayoutRow[] = []
  let cursor: LayoutInput[] = []
  for (const it of items) {
    cursor.push(it)
    const aspectSum = cursor.reduce((a, x) => a + x.w / x.h, 0)
    const rowW = aspectSum * targetHeight + gap * (cursor.length - 1)
    if (rowW >= containerWidth) {
      const scale = (containerWidth - gap * (cursor.length - 1)) / (aspectSum * targetHeight)
      rows.push(finalizeRow(cursor, targetHeight * scale))
      cursor = []
    }
  }
  if (cursor.length) {
    rows.push(finalizeRow(cursor, targetHeight))
  }
  return rows
}

// ---------- masonry：列等宽、竖图按比例占更多高度，行顺序阅读 ----------

export const MASONRY_TARGET_COLUMN_WIDTH = 280
export const MASONRY_MIN_COLUMNS = 2
export const MASONRY_MAX_COLUMNS = 6
/** 基础行轨道高度；图片高度按它取整定跨度，误差由 object-cover 吸收 */
export const MASONRY_ROW_UNIT = 4

/**
 * 缩略图显示盒最长边上限（px）：宽、高都不得超过。
 * 与后端 600 缩略图档（最长边 600）对齐，避免格子把源图放大显示。
 */
export const CELL_MAX_EDGE = 600
/** masonry 列宽（= 每格宽度）封顶 */
export const MASONRY_MAX_COLUMN_WIDTH = CELL_MAX_EDGE
/**
 * 组件实际 gap=16 下，盒高 ≤ 600 对应的最大轨道跨度。
 * 跨 K 条轨道实际占 K*unit + (K-1)*gap：K=30 → 30*4+29*16 = 584px；K=31 → 604px 超限。
 */
export const MASONRY_MAX_CELL_SPAN = Math.floor(
  (CELL_MAX_EDGE + 16) / (MASONRY_ROW_UNIT + 16),
)

export interface MasonryLayoutItem extends LayoutInput {
  /** 占用多少条基础行轨道 */
  span: number
}

export interface MasonryLayout<T extends LayoutInput> {
  columns: number
  columnWidth: number
  items: (T & { span: number })[]
}

export function masonryColumns(
  containerWidth: number,
  targetColumnWidth = MASONRY_TARGET_COLUMN_WIDTH,
  gap = 8,
  minColumns = MASONRY_MIN_COLUMNS,
  maxColumns = MASONRY_MAX_COLUMNS,
): number {
  if (containerWidth <= 0) return minColumns
  const n = Math.floor((containerWidth + gap) / (targetColumnWidth + gap))
  return Math.min(maxColumns, Math.max(minColumns, n))
}

/**
 * 列宽固定（等分容器），每张图按原始宽高比折算高度并换算成
 * grid-row 跨度；配合 CSS Grid 的 grid-auto-flow: row dense 使用，
 * 浏览器按行顺序放置、遇空隙回填。
 */
export function masonryLayout<T extends LayoutInput>(
  items: T[],
  containerWidth: number,
  gap = 8,
  targetColumnWidth = MASONRY_TARGET_COLUMN_WIDTH,
): MasonryLayout<T> {
  const columns = masonryColumns(containerWidth, targetColumnWidth, gap)
  const naturalWidth = Math.max(0, (containerWidth - gap * (columns - 1)) / columns)
  // 宽屏下列数触顶 6，自然列宽会超过 600：封顶后由组件居中、两侧留白
  const columnWidth = Math.min(naturalWidth, MASONRY_MAX_COLUMN_WIDTH)
  // 随 gap 推导高度封顶跨度，保证实际盒高 K*unit + (K-1)*gap ≤ CELL_MAX_EDGE
  const maxSpan = Math.floor((CELL_MAX_EDGE + gap) / (MASONRY_ROW_UNIT + gap))
  const laid = items.map((it) => {
    // 等比缩放到列宽后的像素高度；跨 K 条轨道实际占 K*unit + (K-1)*gap
    const h = columnWidth * (it.h / it.w)
    const naturalSpan = Math.max(1, Math.round((h + gap) / (MASONRY_ROW_UNIT + gap)))
    // 超竖图截短到封顶高度，宽高比失真由 object-cover 居中裁切吸收
    const span = Math.min(naturalSpan, maxSpan)
    return { ...it, span }
  })
  return { columns, columnWidth, items: laid }
}
