import {
  DEFAULT_GEOMETRY,
  IDENTITY_UV_TRANSFORM,
  displayRect,
  displayToSource,
  isDefaultGeometry,
  outputPixelSize,
  rotateCcw,
  rotateCw,
  sourceUvGl,
  toPreviewGeometry,
  uvTransform,
  type CropRect,
  type GeometryState,
} from "../lib/adjustments/geometry"

const CROP: CropRect = { x: 0.2, y: 0.1, w: 0.5, h: 0.4 }

describe("geometry 旋转与默认值", () => {
  it("rotateCw/rotateCcw 按视觉方向在四个 90° 档位循环", () => {
    expect(rotateCw(0)).toBe(90)
    expect(rotateCw(90)).toBe(180)
    expect(rotateCw(180)).toBe(270)
    expect(rotateCw(270)).toBe(0)
    expect(rotateCcw(0)).toBe(270)
    expect(rotateCcw(270)).toBe(180)
    // 两者互逆
    expect(rotateCcw(rotateCw(90))).toBe(90)
    expect(rotateCw(rotateCcw(180))).toBe(180)
  })

  it("DEFAULT_GEOMETRY 是唯一默认态判定，crop 满幅仍不算默认", () => {
    expect(isDefaultGeometry(DEFAULT_GEOMETRY)).toBe(true)
    expect(isDefaultGeometry({ rotation: 90, crop: null })).toBe(false)
    expect(isDefaultGeometry({ rotation: 0, crop: { ...CROP } })).toBe(false)
  })
})

describe("displayRect 旋转后显示矩形（左上原点）", () => {
  it("无裁剪时任何旋转都是满幅", () => {
    for (const rotation of [0, 90, 180, 270] as const) {
      expect(displayRect({ rotation, crop: null })).toEqual({ x: 0, y: 0, w: 1, h: 1 })
    }
  })

  it("rotation=0 恒等、180 中心对称", () => {
    expect(displayRect({ rotation: 0, crop: CROP })).toEqual(CROP)
    expect(displayRect({ rotation: 180, crop: CROP })).toEqual({
      x: 1 - 0.2 - 0.5, y: 1 - 0.1 - 0.4, w: 0.5, h: 0.4,
    })
  })

  it("90/270 交换宽高并把源矩形映到显示坐标", () => {
    // 90 CW：{ x: 1-y-h, y: x, w: h, h: w }
    expect(displayRect({ rotation: 90, crop: CROP })).toEqual({
      x: 1 - 0.1 - 0.4, y: 0.2, w: 0.4, h: 0.5,
    })
    // 270 CW：{ x: y, y: 1-x-w, w: h, h: w }
    expect(displayRect({ rotation: 270, crop: CROP })).toEqual({
      x: 0.1, y: 1 - 0.2 - 0.5, w: 0.4, h: 0.5,
    })
  })
})

describe("displayToSource 显示→源反演", () => {
  it("默认几何恒等（含 y 轴：显示 dy 与 GL 路径分开测试）", () => {
    expect(displayToSource(DEFAULT_GEOMETRY, 0.3, 0.7)).toEqual([0.3, 0.7])
  })

  it("四种旋转下显示四角往返源裁剪区四角", () => {
    // 显示归一化 (0,0)/(1,0)/(1,1)/(0,1) 必须映到源 crop 的四个角（集合比对，不绑定顺序）
    const corners = (g: GeometryState) =>
      [
        displayToSource(g, 0, 0),
        displayToSource(g, 1, 0),
        displayToSource(g, 1, 1),
        displayToSource(g, 0, 1),
      ].map(([x, y]) => `${x.toFixed(6)},${y.toFixed(6)}`).sort()
    const expected = [
      [CROP.x, CROP.y],
      [CROP.x + CROP.w, CROP.y],
      [CROP.x + CROP.w, CROP.y + CROP.h],
      [CROP.x, CROP.y + CROP.h],
    ].map(([x, y]) => `${x.toFixed(6)},${y.toFixed(6)}`).sort()
    for (const rotation of [0, 90, 180, 270] as const) {
      expect(corners({ rotation, crop: CROP })).toEqual(expected)
    }
  })

  it("无裁剪 90/270 的轴向映射（sx/sy 公式）", () => {
    // 90 CW 反演：sx=DY，sy=1-DX；正向 (sx,sy)→(1-sy,sx)
    expect(displayToSource({ rotation: 90, crop: null }, 0.25, 0.75)).toEqual([0.75, 0.75])
    expect(displayToSource({ rotation: 90, crop: null }, 0.25, 0.25)).toEqual([0.25, 0.75])
    // 270 CW 反演：sx=1-DY，sy=DX
    expect(displayToSource({ rotation: 270, crop: null }, 0.25, 0.75)).toEqual([0.25, 0.25])
  })
})

describe("uvTransform 系数表与 sourceUvGl 参考实现对拍", () => {
  it("默认几何返回恒等变换", () => {
    expect(uvTransform(DEFAULT_GEOMETRY)).toEqual(IDENTITY_UV_TRANSFORM)
    expect(IDENTITY_UV_TRANSFORM).toEqual({ m: [1, 0, 0, 1], o: [0, 0] })
    expect(sourceUvGl(DEFAULT_GEOMETRY, 0.3, 0.6)).toEqual([0.3, 0.6])
  })

  it("GL 网格点上系数表仿射与反演参考实现逐点相等（四旋转 × 有/无裁剪）", () => {
    const states: GeometryState[] = [
      DEFAULT_GEOMETRY,
      ...([0, 90, 180, 270] as const).map((rotation) => ({ rotation, crop: null })),
      ...([0, 90, 180, 270] as const).map((rotation) => ({ rotation, crop: { ...CROP } })),
    ]
    const grid = [0, 0.17, 0.5, 0.83, 1]
    for (const g of states) {
      const t = uvTransform(g)
      for (const gu of grid) {
        for (const gv of grid) {
          const viaTable: [number, number] = [
            t.m[0] * gu + t.m[1] * gv + t.o[0],
            t.m[2] * gu + t.m[3] * gv + t.o[1],
          ]
          const viaInverse = sourceUvGl(g, gu, gv)
          expect(viaTable[0]).toBeCloseTo(viaInverse[0], 10)
          expect(viaTable[1]).toBeCloseTo(viaInverse[1], 10)
        }
      }
    }
  })

  it("rotation=0 裁剪系数：su 取 x+w*gu，sv 取 (1-y-h)+h*gv", () => {
    const t = uvTransform({ rotation: 0, crop: CROP })
    expect(t.m).toEqual([0.5, 0, 0, 0.4])
    expect(t.o).toEqual([0.2, 1 - 0.1 - 0.4])
  })

  it("90 旋转无裁剪：su=1-gv、sv=gu（轴交换且方向反转）", () => {
    const t = uvTransform({ rotation: 90, crop: null })
    expect(t.m).toEqual([0, -1, 1, 0])
    expect(t.o).toEqual([1, 0])
    expect(sourceUvGl({ rotation: 90, crop: null }, 0, 0)).toEqual([1, 0])
    expect(sourceUvGl({ rotation: 90, crop: null }, 1, 1)).toEqual([0, 1])
  })
})

describe("toPreviewGeometry 预览态只保留旋转、取景恒为完整画面", () => {
  it("剥离 crop 但保留 rotation", () => {
    const g: GeometryState = {
      rotation: 90,
      crop: { x: 0.2, y: 0.1, w: 0.5, h: 0.4 },
    }
    expect(toPreviewGeometry(g)).toEqual({ rotation: 90, crop: null })
  })

  it("默认几何与纯旋转几何幂等", () => {
    expect(toPreviewGeometry(DEFAULT_GEOMETRY)).toEqual(DEFAULT_GEOMETRY)
    const rot: GeometryState = { rotation: 270, crop: null }
    expect(toPreviewGeometry(rot)).toEqual(rot)
  })

  it("预览几何的输出尺寸只随旋转轴交换，不被 crop 缩小", () => {
    const g: GeometryState = {
      rotation: 0,
      crop: { x: 0.2, y: 0.1, w: 0.5, h: 0.4 },
    }
    expect(outputPixelSize(toPreviewGeometry(g), 1000, 500)).toEqual({
      width: 1000, height: 500,
    })
    expect(outputPixelSize(toPreviewGeometry({ ...g, rotation: 90 }), 1000, 500)).toEqual({
      width: 500, height: 1000,
    })
  })
})

describe("outputPixelSize 裁剪后像素尺寸", () => {
  it("默认几何保持源像素尺寸", () => {
    expect(outputPixelSize(DEFAULT_GEOMETRY, 1000, 500)).toEqual({ width: 1000, height: 500 })
  })

  it("裁剪按比例取整、最小 1px", () => {
    expect(outputPixelSize({ rotation: 0, crop: CROP }, 1000, 500)).toEqual({
      width: 500, height: 200,
    })
  })

  it("90/270 交换输出宽高，0/180 不交换", () => {
    const g90: GeometryState = { rotation: 90, crop: CROP }
    expect(outputPixelSize(g90, 1000, 500)).toEqual({ width: 200, height: 500 })
    const g180: GeometryState = { rotation: 180, crop: CROP }
    expect(outputPixelSize(g180, 1000, 500)).toEqual({ width: 500, height: 200 })
    const g270: GeometryState = { rotation: 270, crop: null }
    expect(outputPixelSize(g270, 1000, 500)).toEqual({ width: 500, height: 1000 })
  })
})
