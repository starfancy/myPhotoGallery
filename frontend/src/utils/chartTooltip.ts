/**
 * 图表浮动提示框的定位纯函数：按鼠标锚点计算 fixed 坐标，
 * 靠近视口边缘时向另一侧翻转，最终钳制在安全边距内。
 * 抽成纯函数便于单测；DOM 测量由 ChartTooltip.vue 负责。
 */

export const TOOLTIP_OFFSET = 12
export const VIEWPORT_MARGIN = 8

export interface Point {
  x: number
  y: number
}

export interface Size {
  width: number
  height: number
}

export function placeTooltip(
  anchor: Point,
  size: Size,
  viewport: Size,
): Point {
  // 默认右下方偏移
  let x = anchor.x + TOOLTIP_OFFSET
  let y = anchor.y + TOOLTIP_OFFSET

  // 右/下边缘放不下时翻转到鼠标另一侧
  if (x + size.width > viewport.width - VIEWPORT_MARGIN) {
    x = anchor.x - size.width - TOOLTIP_OFFSET
  }
  if (y + size.height > viewport.height - VIEWPORT_MARGIN) {
    y = anchor.y - size.height - TOOLTIP_OFFSET
  }

  // 翻转后仍越界（窄视口 / 贴边鼠标）时钳制，保证不出现负坐标
  x = Math.max(VIEWPORT_MARGIN, Math.min(x, viewport.width - size.width - VIEWPORT_MARGIN))
  y = Math.max(VIEWPORT_MARGIN, Math.min(y, viewport.height - size.height - VIEWPORT_MARGIN))
  return { x, y }
}
