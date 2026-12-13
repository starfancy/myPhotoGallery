/**
 * 裁剪/旋转的纯函数几何（Phase 5）：组件归一化坐标、shader UV 仿射、输出像素尺寸。
 *
 * 两套坐标系：
 *  - 业务归一化坐标（CropRect/display/源图）：左上原点、y 向下，与 DOM/SVG 同向；
 *  - GL 纹理 UV（v_uv/sourceUvGl）：左下原点、v 向上（texImage2D 经 UNPACK_FLIP_Y 上传）。
 * 旋转方向均指视觉顺时针（rotateCw）；crop 永远以旋转前源图为参照，
 * 旋转后的视觉位置由 displayRect/displayToSource 统一吸收轴交换。
 */

export type Rotation = 0 | 90 | 180 | 270

export interface CropRect {
  x: number
  y: number
  w: number
  h: number
}

export interface GeometryState {
  rotation: Rotation
  crop: CropRect | null
}

export const DEFAULT_GEOMETRY: GeometryState = { rotation: 0, crop: null }

const FULL_CROP: CropRect = { x: 0, y: 0, w: 1, h: 1 }

export function isDefaultGeometry(g: GeometryState): boolean {
  return g.rotation === 0 && g.crop === null
}

/**
 * 预览态几何：保留旋转、剥离裁剪。
 * 预览画布始终显示完整画面（裁剪框是 DOM 选区 + 框外暗化），只有导出帧才应用 crop，
 * 否则 shader 实时裁剪会让 DOM 选区与画面内容无法对齐。
 */
export function toPreviewGeometry(g: GeometryState): GeometryState {
  return { rotation: g.rotation, crop: null }
}

/** 视觉顺时针 90°：0→90→180→270→0。 */
export function rotateCw(rotation: Rotation): Rotation {
  return ((rotation + 90) % 360) as Rotation
}

/** 视觉逆时针 90°。 */
export function rotateCcw(rotation: Rotation): Rotation {
  return ((rotation + 270) % 360) as Rotation
}

function asFull(crop: CropRect | null): CropRect {
  return crop ?? FULL_CROP
}

/**
 * 旋转后画布上的显示矩形（左上原点）。
 * 前向映射（左上坐标）：90 CW (sx,sy)→(1-sy,sx)；180→(1-sx,1-sy)；270→(sy,1-sx)，
 * 对源裁剪区四角求包络即得下表。
 */
export function displayRect(g: GeometryState): CropRect {
  const { x, y, w, h } = asFull(g.crop)
  switch (g.rotation) {
    case 0:
      return { x, y, w, h }
    case 90:
      return { x: 1 - y - h, y: x, w: h, h: w }
    case 180:
      return { x: 1 - x - w, y: 1 - y - h, w, h }
    case 270:
      return { x: y, y: 1 - x - w, w: h, h: w }
  }
}

/**
 * 显示归一化坐标（左上原点）→ 源图归一化坐标（左上原点）。
 * 先把显示点映到绝对显示坐标 (DX,DY)，再按旋转反演；裁剪区外的点由仿射外推给出定义。
 */
export function displayToSource(
  g: GeometryState,
  dx: number,
  dy: number,
): [number, number] {
  const r = displayRect(g)
  const DX = r.x + r.w * dx
  const DY = r.y + r.h * dy
  switch (g.rotation) {
    case 0:
      return [DX, DY]
    case 90:
      // 正向 (sx,sy)→(1-sy,sx) 的逆：sx=DY，sy=1-DX
      return [DY, 1 - DX]
    case 180:
      return [1 - DX, 1 - DY]
    case 270:
      // 正向 (sx,sy)→(sy,1-sx) 的逆：sx=1-DY，sy=DX
      return [1 - DY, DX]
  }
}

/**
 * GL UV 仿射系数：srcUv = m·(gu,gv) + o（左下原点）。
 * m=(a,b,d,e)、o=(c,f)，即 su=a*gu+b*gv+c、sv=d*gu+e*gv+f。
 * 系数表与 sourceUvGl 的反演路径是两套独立推导，测试在网格点上锁死一致。
 */
export interface UvTransform {
  m: [number, number, number, number]
  o: [number, number]
}

export const IDENTITY_UV_TRANSFORM: UvTransform = {
  m: [1, 0, 0, 1],
  o: [0, 0],
}

export function uvTransform(g: GeometryState): UvTransform {
  const { x, y, w, h } = asFull(g.crop)
  switch (g.rotation) {
    case 0:
      return { m: [w, 0, 0, h], o: [x, 1 - y - h] }
    case 90:
      return { m: [0, -w, h, 0], o: [x + w, 1 - y - h] }
    case 180:
      return { m: [-w, 0, 0, -h], o: [x + w, 1 - y] }
    case 270:
      return { m: [0, w, -h, 0], o: [x, 1 - y] }
  }
}

/**
 * TS 参考实现（GL 左下原点 UV）：经 displayToSource 反演后做 y 轴翻转，
 * 与 GLSL sourceUv() 同公式职责，harness T9/T10 用它做真机逐像素对拍。
 */
export function sourceUvGl(
  g: GeometryState,
  gu: number,
  gv: number,
): [number, number] {
  const [sx, sy] = displayToSource(g, gu, 1 - gv)
  return [sx, 1 - sy]
}

/** 裁剪（含旋转）后的输出像素尺寸；90/270 交换宽高，结果至少 1px。 */
export function outputPixelSize(
  g: GeometryState,
  srcW: number,
  srcH: number,
): { width: number; height: number } {
  const c = asFull(g.crop)
  const cw = Math.max(1, Math.round(srcW * c.w))
  const ch = Math.max(1, Math.round(srcH * c.h))
  return g.rotation === 90 || g.rotation === 270
    ? { width: ch, height: cw }
    : { width: cw, height: ch }
}
