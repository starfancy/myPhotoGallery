/**
 * 标签分布面板共享类型与配色。
 * 配色按「类名固定映射」而非排名轮换，保证同一标签在 treemap 各视图之间、跨访问颜色稳定；
 * 条形图（HBarChart）统一使用单一 primary 填充，不消费此映射；
 * 色值是 CSS 变量字符串，明暗主题随 base.css 自动切换。
 */

export interface MinorGroup {
  name: string
  count: number
}

export interface MajorGroup {
  name: string
  count: number
  minors: MinorGroup[]
}

export interface TreemapCell {
  name: string
  count: number
  color: string
}

export interface MajorColor {
  /** 对应 --color-chart-N 的 N（1..6） */
  n: number
  /** 复用色相时的基础透明度（前 6 类为 1，后 3 类为 0.75） */
  alpha: number
}

const MAJOR_COLORS: Record<string, MajorColor> = {
  自然风光: { n: 1, alpha: 1 },
  植物花卉: { n: 2, alpha: 1 },
  城市建筑: { n: 3, alpha: 1 },
  人物: { n: 4, alpha: 1 },
  室内家居: { n: 5, alpha: 1 },
  食物: { n: 6, alpha: 1 },
  宠物动物: { n: 1, alpha: 0.75 },
  交通工具: { n: 2, alpha: 0.75 },
  文档截图: { n: 3, alpha: 0.75 },
}

/** 二级透明度阶梯：同色系深浅表达量级，下限 0.32 */
const ALPHA_LADDER = [1, 0.82, 0.66, 0.52, 0.42, 0.36, 0.32]

/** HIERARCHY 之外的未知类名：按出现下标循环 6 色兜底 */
export function majorColor(name: string, fallbackIndex: number): MajorColor {
  return MAJOR_COLORS[name] ?? { n: (fallbackIndex % 6) + 1, alpha: 1 }
}

export function chartColor(n: number, alpha = 1): string {
  return `rgb(var(--color-chart-${n}) / ${alpha})`
}

/** 二级块颜色：父级色相 × 阶梯透明度 */
export function minorColor(parent: MajorColor, minorIndex: number): string {
  const ladder =
    ALPHA_LADDER[Math.min(minorIndex, ALPHA_LADDER.length - 1)]
  return chartColor(parent.n, parent.alpha * ladder)
}

export function displayMinorName(name: string): string {
  return name === "" ? "未细分" : name
}
