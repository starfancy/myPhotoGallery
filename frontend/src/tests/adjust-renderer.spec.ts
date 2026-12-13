import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { LutRenderer } from "../lib/lutRenderer"
import { AdjustRenderer } from "../lib/adjustments/adjustRenderer"
import { DEFAULT_PARAMS, toUniformArray } from "../lib/adjustments/types"
import {
  DEFAULT_GEOMETRY,
  outputPixelSize,
  uvTransform,
  type GeometryState,
} from "../lib/adjustments/geometry"

// 在 lut-renderer.spec 的 fake 基础上补 uniform1fv / getUniformLocation 序列
function makeFakeGl() {
  let uniformSeq = 0
  return {
    // WebGL2 纹理单元枚举（仅用于 fake 内区分 activeTexture 调用）
    TEXTURE0: 33984,
    TEXTURE1: 33985,
    TEXTURE2: 33986,
    TEXTURE3: 33987,
    TEXTURE_2D: 3553,
    RGBA8: 32856,
    FRAMEBUFFER: 36160,
    COLOR_ATTACHMENT0: 36064,
    FRAMEBUFFER_COMPLETE: 36053,
    createShader: vi.fn(() => ({})),
    shaderSource: vi.fn(),
    compileShader: vi.fn(),
    getShaderParameter: vi.fn(() => true),
    getShaderInfoLog: vi.fn(() => ""),
    createProgram: vi.fn(() => ({})),
    attachShader: vi.fn(),
    linkProgram: vi.fn(),
    getProgramParameter: vi.fn(() => true),
    getProgramInfoLog: vi.fn(() => ""),
    useProgram: vi.fn(),
    pixelStorei: vi.fn(),
    deleteBuffer: vi.fn(),
    deleteShader: vi.fn(),
    deleteTexture: vi.fn(),
    deleteProgram: vi.fn(),
    createBuffer: vi.fn(() => ({})),
    bindBuffer: vi.fn(),
    bufferData: vi.fn(),
    enableVertexAttribArray: vi.fn(),
    vertexAttribPointer: vi.fn(),
    getAttribLocation: vi.fn(() => 0),
    // 每次查 uniform 返回可区分的占位对象；参数标注真实 WebGL 签名 (program, name)，
    // 否则零参实现会让 mock.calls 被推断为 [] 元组，无法下标取查询名
    getUniformLocation: vi.fn(
      (_program: WebGLProgram, _name: string) => ({ loc: uniformSeq++ }),
    ),
    activeTexture: vi.fn(),
    uniform1i: vi.fn(),
    uniform1f: vi.fn(),
    uniform1fv: vi.fn(),
    bindTexture: vi.fn(),
    texParameteri: vi.fn(),
    texImage2D: vi.fn(),
    texImage3D: vi.fn(),
    createTexture: vi.fn(() => ({})),
    viewport: vi.fn(),
    clearColor: vi.fn(),
    clear: vi.fn(),
    drawArrays: vi.fn(),
    uniform2f: vi.fn(),
    uniform4f: vi.fn(),
    createFramebuffer: vi.fn(() => ({})),
    bindFramebuffer: vi.fn(),
    framebufferTexture2D: vi.fn(),
    checkFramebufferStatus: vi.fn(function (this: unknown, _target: GLenum) {
      return 36053 // FRAMEBUFFER_COMPLETE，与上面枚举同值
    }),
    deleteFramebuffer: vi.fn(),
  }
}

describe("AdjustRenderer", () => {
  let canvas: HTMLCanvasElement
  let getContextSpy: { mockRestore: () => void }

  beforeEach(() => {
    canvas = document.createElement("canvas")
  })
  afterEach(() => {
    getContextSpy?.mockRestore()
  })

  function makeRenderer(): { gl: ReturnType<typeof makeFakeGl>; r: AdjustRenderer } {
    const gl = makeFakeGl()
    getContextSpy = vi.spyOn(canvas, "getContext").mockReturnValue(gl as any)
    const r = new AdjustRenderer(canvas)
    return { gl, r }
  }

  it("is a LutRenderer subclass and keeps the LUT shader contract", () => {
    const { r, gl } = makeRenderer()
    expect(r).toBeInstanceOf(LutRenderer)
    const fragCalls = gl.shaderSource.mock.calls.map((c) => c[1] as string)
    const frag = fragCalls.find((s) => s.includes("sampler3D"))!
    expect(frag).toMatch(/precision\s+mediump\s+sampler3D;/)
    expect(frag).toContain("u_params[15]")
  })

  it("queries the u_params uniform location by the exact shader name", () => {
    const { gl } = makeRenderer()
    const names = gl.getUniformLocation.mock.calls.map((c) => c[1])
    expect(names).toContain("u_params")
  })

  it("uploads default zero params on the first render without setAdjustments", () => {
    const { r, gl } = makeRenderer()
    r.setImage({ width: 4, height: 4 } as HTMLImageElement)
    r.render(0)
    expect(gl.uniform1fv).toHaveBeenCalledTimes(1)
    const [_loc, arr] = gl.uniform1fv.mock.calls[0]
    expect(Array.from(arr as Float32Array)).toEqual(Array.from(toUniformArray(DEFAULT_PARAMS)))
  })

  it("setAdjustments stores params and uploads them on every render", () => {
    const { r, gl } = makeRenderer()
    r.setImage({ width: 4, height: 4 } as HTMLImageElement)
    r.setAdjustments({ ...DEFAULT_PARAMS, exposure: 1.25, temperature: -40 })
    r.render(0.5)
    r.render(0.5)
    expect(gl.uniform1fv).toHaveBeenCalledTimes(2)
    const arr = gl.uniform1fv.mock.calls[1][1] as Float32Array
    expect(arr[0]).toBe(1.25)  // exposure
    expect(arr[6]).toBe(-40)   // temperature
  })

  it("still issues exactly one drawArrays per render and keeps LUT mix flow", () => {
    const { r, gl } = makeRenderer()
    r.setImage({ width: 4, height: 4 } as HTMLImageElement)
    r.loadLut("warm", { size: 2, data: new Uint8Array(2 ** 3 * 3) })
    r.render(0.7)
    expect(gl.drawArrays).toHaveBeenCalledTimes(1)
    expect(gl.texImage3D).toHaveBeenCalledTimes(1)
    // mix 仍经父类 uniform1f 通道
    const mixCalls = gl.uniform1f.mock.calls.map((c) => c[1])
    expect(mixCalls).toContain(0.7)
  })

  it("keeps exportJpeg/setViewport/loadLut inherited; setImage is overridden only for geometry replay", () => {
    const { r } = makeRenderer()
    // dispose 已被本类有意覆写（释放 unit2 曲线纹理），不再与父类同引用；
    // Phase 5 起 setImage 同样有意覆写（父类上传后重放裁剪 canvas 尺寸），
    // 其余生命周期方法仍与父类同引用
    expect(r.exportJpeg).toBe(LutRenderer.prototype.exportJpeg)
    expect(r.setViewport).toBe(LutRenderer.prototype.setViewport)
    expect(r.loadLut).toBe(LutRenderer.prototype.loadLut)
    expect(r.setImage).not.toBe(LutRenderer.prototype.setImage)
    expect(r.setGeometry).toBeTypeOf("function")
  })

  it("uploads an identity curve texture to unit 2 on construction", () => {
    const { gl } = makeRenderer()
    // 构造期绑定 unit2 并上传一次 256x1 RGBA
    const unit2Binds = gl.activeTexture.mock.calls.filter((c) => c[0] === gl.TEXTURE2)
    expect(unit2Binds.length).toBeGreaterThan(0)
    const imgCalls = gl.texImage2D.mock.calls.filter(
      (c) => c[3] === 256 && c[4] === 1,
    )
    expect(imgCalls.length).toBe(1)
  })

  it("setCurve re-uploads the 256x1 texture and rejects wrong-sized buffers", () => {
    const { r, gl } = makeRenderer()
    const before = gl.texImage2D.mock.calls.length
    r.setCurve(new Uint8ClampedArray(256 * 4))
    expect(gl.texImage2D.mock.calls.length).toBe(before + 1)
    expect(() => r.setCurve(new Uint8ClampedArray(8))).toThrow(/256/)
  })

  it("dispose releases the curve texture before running parent teardown", () => {
    const { r, gl } = makeRenderer()
    // 构造期 createTexture 仅因曲线纹理调用一次（父类图片/LUT 纹理均为惰性创建）
    const curveTex = gl.createTexture.mock.results[0].value
    r.dispose()
    expect(gl.deleteTexture).toHaveBeenCalledWith(curveTex)
    // 父类 teardown 仍然执行
    expect(gl.deleteProgram).toHaveBeenCalled()
    expect(gl.deleteBuffer).toHaveBeenCalled()
    // 曲线纹理必须先于父类 program 释放
    expect(gl.deleteTexture.mock.invocationCallOrder[0]).toBeLessThan(
      gl.deleteProgram.mock.invocationCallOrder[0],
    )
  })

  // ---- Phase 5：裁剪旋转 ----

  it("queries the geometry uniform locations and uploads identity on every render", () => {
    const { r, gl } = makeRenderer()
    const names = gl.getUniformLocation.mock.calls.map((c) => c[1])
    expect(names).toContain("u_uv_m")
    expect(names).toContain("u_uv_o")
    r.setImage({ width: 8, height: 8 } as HTMLImageElement)
    r.render(0)
    const mIdx = gl.getUniformLocation.mock.calls.findIndex((c) => c[1] === "u_uv_m")
    const oIdx = gl.getUniformLocation.mock.calls.findIndex((c) => c[1] === "u_uv_o")
    const mLoc = gl.getUniformLocation.mock.results[mIdx].value
    const oLoc = gl.getUniformLocation.mock.results[oIdx].value
    expect(gl.uniform4f).toHaveBeenCalledWith(mLoc, 1, 0, 0, 1)
    expect(gl.uniform2f).toHaveBeenCalledWith(oLoc, 0, 0)
  })

  it("setGeometry 预览态剥离 crop：uniform 只含旋转，canvas 保持完整画面尺寸", () => {
    const { r, gl } = makeRenderer()
    r.setImage({ width: 1000, height: 500 } as HTMLImageElement)
    const g: GeometryState = { rotation: 0, crop: { x: 0.2, y: 0.1, w: 0.5, h: 0.4 } }
    r.setGeometry(g)
    r.render(0)
    // 预览 uniform 是 toPreviewGeometry(g)（crop=null → 恒等），不是含 crop 的完整系数
    const t = uvTransform({ rotation: 0, crop: null })
    const mIdx = gl.getUniformLocation.mock.calls.findIndex((c) => c[1] === "u_uv_m")
    const oIdx = gl.getUniformLocation.mock.calls.findIndex((c) => c[1] === "u_uv_o")
    const mLoc = gl.getUniformLocation.mock.results[mIdx].value
    const oLoc = gl.getUniformLocation.mock.results[oIdx].value
    expect(gl.uniform4f).toHaveBeenLastCalledWith(mLoc, ...t.m)
    expect(gl.uniform2f).toHaveBeenLastCalledWith(oLoc, ...t.o)
    // 预览 backing 不被 crop 缩小
    expect(canvas.width).toBe(1000)
    expect(canvas.height).toBe(500)
  })

  it("setExportGeometry 导出态应用完整几何：uniform 含 crop，backing 钉到裁剪像素", () => {
    const { r, gl } = makeRenderer()
    r.setImage({ naturalWidth: 1000, naturalHeight: 500 } as HTMLImageElement)
    const g: GeometryState = { rotation: 0, crop: { x: 0.2, y: 0.1, w: 0.5, h: 0.4 } }
    r.setExportGeometry(g)
    r.render(0)
    const t = uvTransform(g)
    const mIdx = gl.getUniformLocation.mock.calls.findIndex((c) => c[1] === "u_uv_m")
    const oIdx = gl.getUniformLocation.mock.calls.findIndex((c) => c[1] === "u_uv_o")
    const mLoc = gl.getUniformLocation.mock.results[mIdx].value
    const oLoc = gl.getUniformLocation.mock.results[oIdx].value
    expect(gl.uniform4f).toHaveBeenLastCalledWith(mLoc, ...t.m)
    expect(gl.uniform2f).toHaveBeenLastCalledWith(oLoc, ...t.o)
    const expected = outputPixelSize(g, 1000, 500) // 500×200
    expect(canvas.width).toBe(expected.width)
    expect(canvas.height).toBe(expected.height)
    expect(gl.viewport.mock.calls.at(-1)).toEqual([0, 0, 500, 200])

    // 导出后回到 setGeometry 预览态：backing 恢复完整画面、uniform 回恒等
    r.setGeometry(g)
    expect(canvas.width).toBe(1000)
    expect(canvas.height).toBe(500)
    r.render(0)
    expect(gl.uniform4f).toHaveBeenLastCalledWith(mLoc, 1, 0, 0, 1)
  })

  it("预览态旋转仍轴交换 backing，crop 不参与预览尺寸", () => {
    const { r, gl } = makeRenderer()
    r.setImage({ naturalWidth: 1000, naturalHeight: 500 } as HTMLImageElement)
    r.setGeometry({ rotation: 90, crop: { x: 0.2, y: 0.1, w: 0.5, h: 0.4 } })
    // 90° 预览：完整画面轴交换 500×1000，而非裁剪后的 200×500
    expect(canvas.width).toBe(500)
    expect(canvas.height).toBe(1000)
    expect(gl.viewport.mock.calls.at(-1)).toEqual([0, 0, 500, 1000])

    r.setGeometry({ ...DEFAULT_GEOMETRY })
    expect(canvas.width).toBe(1000)
    expect(canvas.height).toBe(500)
    expect(gl.viewport.mock.calls.at(-1)).toEqual([0, 0, 1000, 500])
  })

  it("setImage replays the active frame so tier switches keep the preview/export mode", () => {
    const { r, gl } = makeRenderer()
    r.setImage({ naturalWidth: 1000, naturalHeight: 500 } as HTMLImageElement)
    // 预览态 270°：完整画面轴交换 500×1000
    r.setGeometry({ rotation: 270, crop: { x: 0.2, y: 0.1, w: 0.5, h: 0.4 } })
    // 模拟切档：重新 setImage 同源图，父类先把 canvas 重置为源尺寸，子类必须重放预览几何
    r.setImage({ naturalWidth: 1000, naturalHeight: 500 } as HTMLImageElement)
    expect(canvas.width).toBe(500)
    expect(canvas.height).toBe(1000)
    expect(gl.viewport.mock.calls.at(-1)).toEqual([0, 0, 500, 1000])
  })

  it("keeps source-sized canvas and identity uniforms when setGeometry is never called", () => {
    const { r, gl } = makeRenderer()
    r.setImage({ width: 1000, height: 500 } as HTMLImageElement)
    r.render(0)
    expect(canvas.width).toBe(1000)
    expect(canvas.height).toBe(500)
    const mIdx = gl.getUniformLocation.mock.calls.findIndex((c) => c[1] === "u_uv_m")
    const mLoc = gl.getUniformLocation.mock.results[mIdx].value
    expect(gl.uniform4f).toHaveBeenLastCalledWith(mLoc, 1, 0, 0, 1)
  })

  // ---- Phase 4：清晰度 FBO 预计算 ----

  it("constructor does not allocate FBO resources lazily and gates clarity off by default", () => {
    const { r, gl } = makeRenderer()
    expect(gl.createFramebuffer).not.toHaveBeenCalled()
    const idx = gl.getUniformLocation.mock.calls.findIndex((c) => c[1] === "u_clarity_enabled")
    const enabledLoc = gl.getUniformLocation.mock.results[idx].value
    expect(gl.uniform1f).toHaveBeenCalledWith(enabledLoc, 0)
    // unit3 采样器号在构造期绑定
    const sIdx = gl.getUniformLocation.mock.calls.findIndex((c) => c[1] === "u_clarity")
    const samplerLoc = gl.getUniformLocation.mock.results[sIdx].value
    expect(gl.uniform1i).toHaveBeenCalledWith(samplerLoc, 3)
  })

  it("precomputeClarity runs the fixed three-pass FBO sequence into a 512 long-edge map", () => {
    const { r, gl } = makeRenderer()
    r.setImage({ width: 1000, height: 500 } as HTMLImageElement)
    r.precomputeClarity({ naturalWidth: 1000, naturalHeight: 500 } as HTMLImageElement)

    // 惰性创建：1 FBO + 2 纹理 + 2 program（主 program 之外）
    expect(gl.createFramebuffer).toHaveBeenCalledTimes(1)
    expect(gl.framebufferTexture2D).toHaveBeenCalledTimes(3)
    expect(gl.checkFramebufferStatus).toHaveBeenCalledTimes(3)
    for (const call of gl.checkFramebufferStatus.mock.calls) {
      expect(call[0]).toBe(gl.FRAMEBUFFER)
    }
    // 三个 aux draw（luma / 水平 / 垂直），主 render 尚未发生
    expect(gl.drawArrays).toHaveBeenCalledTimes(3)

    // 两张 512×256 的 RGBA8 映射纹理（clarityTex + scratchTex），pixels=null
    const mapCalls = gl.texImage2D.mock.calls.filter((c) => c[3] === 512 && c[4] === 256)
    expect(mapCalls).toHaveLength(2)
    for (const c of mapCalls) {
      expect(c[2]).toBe(gl.RGBA8)
      // WebGL2 texImage2D(target, level, iformat, w, h, border, format, type, source)
      // 共 9 个形参，null 源数据在零基下标 8（brief 写 c[9] 是笔误，无合法 10 参形态能让 null 落在 9）
      expect(c[8]).toBeNull()
    }

    // 水平 pass (1/bw,0)、垂直 pass (0,1/bh)，防维度笔误（2 的幂分数可精确比较）
    expect(gl.uniform2f).toHaveBeenNthCalledWith(1, expect.anything(), 1 / 512, 0)
    expect(gl.uniform2f).toHaveBeenNthCalledWith(2, expect.anything(), 0, 1 / 256)
    expect(gl.uniform2f).toHaveBeenCalledTimes(2)

    // 收尾恢复默认帧缓冲（finally 后还有 unit2 恢复调用，用包含断言而非 at(-1)）、
    // 主 program 与 canvas 尺寸视口
    expect(gl.bindFramebuffer.mock.calls).toContainEqual([gl.FRAMEBUFFER, null])
    const mainProg = gl.createProgram.mock.results[0].value
    expect(gl.useProgram.mock.calls.at(-1)[0]).toBe(mainProg)
    expect(gl.viewport.mock.calls.at(-1)).toEqual([0, 0, 1000, 500])

    // finally 恢复 unit2 的 curveTex 绑定，消除辅助 pass 对曲线纹理单元的污染
    const curveTex = gl.createTexture.mock.results[0].value
    expect(gl.activeTexture.mock.calls.at(-1)[0]).toBe(gl.TEXTURE2)
    expect(gl.bindTexture.mock.calls.at(-1)).toEqual([gl.TEXTURE_2D, curveTex])
  })

  it("recomputes in place when a second image has different dimensions, keeping one FBO", () => {
    const { r, gl } = makeRenderer()
    r.setImage({ width: 1000, height: 500 } as HTMLImageElement)
    r.precomputeClarity({ naturalWidth: 1000, naturalHeight: 500 } as HTMLImageElement)
    r.setImage({ width: 3000, height: 4000 } as HTMLImageElement)
    r.precomputeClarity({ naturalWidth: 3000, naturalHeight: 4000 } as HTMLImageElement)

    // 第二次按竖图宽高比重定义两张 384×512 映射纹理
    const portraitMaps = gl.texImage2D.mock.calls.filter((c) => c[3] === 384 && c[4] === 512)
    expect(portraitMaps).toHaveLength(2)
    // 两遍预计算各 3 次 aux draw
    expect(gl.drawArrays).toHaveBeenCalledTimes(6)
    // 资源惰性创建只发生一次：1 FBO、3 program（主+luma+blur）
    expect(gl.createFramebuffer).toHaveBeenCalledTimes(1)
    expect(gl.createProgram).toHaveBeenCalledTimes(3)
    expect(gl.checkFramebufferStatus).toHaveBeenCalledTimes(6)

    // 状态保持 ready：render 仍开闸并绑 unit3
    const clarityTex = gl.framebufferTexture2D.mock.calls.at(-1)![3]
    r.render(0)
    expect(gl.bindTexture).toHaveBeenCalledWith(gl.TEXTURE_2D, clarityTex)
    const idx = gl.getUniformLocation.mock.calls.findIndex((c) => c[1] === "u_clarity_enabled")
    const enabledLoc = gl.getUniformLocation.mock.results[idx].value
    expect(gl.uniform1f).toHaveBeenCalledWith(enabledLoc, 1)
  })

  it("long edge is 512 for both landscape and portrait sources", () => {
    const { r: r1, gl: gl1 } = makeRenderer()
    r1.setImage({ width: 3000, height: 4000 } as HTMLImageElement)
    r1.precomputeClarity({ naturalWidth: 3000, naturalHeight: 4000 } as HTMLImageElement)
    const portrait = gl1.texImage2D.mock.calls.filter((c) => c[3] === 384 && c[4] === 512)
    expect(portrait).toHaveLength(2)

    const { r: r2, gl: gl2 } = makeRenderer()
    r2.setImage({ width: 100, height: 50 } as HTMLImageElement)
    r2.precomputeClarity({ naturalWidth: 100, naturalHeight: 50 } as HTMLImageElement)
    // 小图按比例放大到长边 512：scale=512/100=5.12 → 512×256
    const upscaled = gl2.texImage2D.mock.calls.filter((c) => c[3] === 512 && c[4] === 256)
    expect(upscaled).toHaveLength(2)
  })

  it("binds the clarity texture to unit 3 and opens the gate on render after precompute", () => {
    const { r, gl } = makeRenderer()
    r.setImage({ width: 8, height: 8 } as HTMLImageElement)
    r.precomputeClarity({ naturalWidth: 8, naturalHeight: 8 } as HTMLImageElement)
    // 纹理身份从 FBO 附件参数取（setImage 会惰性创建 imgTex，createTexture 序号不可靠）：
    // Pass 1 附件即 clarityTex
    const clarityTex = gl.framebufferTexture2D.mock.calls[0][3]
    r.render(0)
    const unit3 = gl.activeTexture.mock.calls.filter((c) => c[0] === gl.TEXTURE3)
    expect(unit3.length).toBeGreaterThan(0)
    expect(gl.bindTexture).toHaveBeenCalledWith(gl.TEXTURE_2D, clarityTex)
    const idx = gl.getUniformLocation.mock.calls.findIndex((c) => c[1] === "u_clarity_enabled")
    const enabledLoc = gl.getUniformLocation.mock.results[idx].value
    expect(gl.uniform1f).toHaveBeenCalledWith(enabledLoc, 1)
    // 主 render 仍只有一次 draw（aux 3 次之外）
    expect(gl.drawArrays).toHaveBeenCalledTimes(4)
  })

  it("degrades to no-op with a single console.warn when the FBO is incomplete", () => {
    const { r, gl } = makeRenderer()
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {})
    gl.checkFramebufferStatus.mockReturnValue(0) // 任何非 COMPLETE 值
    r.setImage({ width: 8, height: 8 } as HTMLImageElement)
    expect(() => r.precomputeClarity({ naturalWidth: 8, naturalHeight: 8 } as HTMLImageElement)).not.toThrow()
    expect(warn).toHaveBeenCalledTimes(1)

    // 闸门保持 0、unit3 永不绑定
    const idx = gl.getUniformLocation.mock.calls.findIndex((c) => c[1] === "u_clarity_enabled")
    const enabledLoc = gl.getUniformLocation.mock.results[idx].value
    r.render(0)
    const enabledValues = gl.uniform1f.mock.calls.filter((c) => c[0] === enabledLoc).map((c) => c[1])
    expect(enabledValues.every((v) => v === 0)).toBe(true)
    expect(gl.activeTexture.mock.calls.some((c) => c[0] === gl.TEXTURE3)).toBe(false)

    // 失败后永久短路：第二次调用不产生新的 FBO 检查
    const checks = gl.checkFramebufferStatus.mock.calls.length
    r.precomputeClarity({ naturalWidth: 8, naturalHeight: 8 } as HTMLImageElement)
    expect(gl.checkFramebufferStatus.mock.calls.length).toBe(checks)
    warn.mockRestore()
  })

  it("degrades when an aux shader fails to compile, without throwing", () => {
    const { r, gl } = makeRenderer()
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {})
    // 主程序构造期前两次 compile 检查为 true，第三次（luma aux vertex）起失败
    let n = 0
    gl.getShaderParameter.mockImplementation(() => ++n <= 2)
    r.setImage({ width: 8, height: 8 } as HTMLImageElement)
    expect(() => r.precomputeClarity({ naturalWidth: 8, naturalHeight: 8 } as HTMLImageElement)).not.toThrow()
    expect(warn).toHaveBeenCalledTimes(1)
    expect(gl.framebufferTexture2D).not.toHaveBeenCalled()
    warn.mockRestore()
  })

  it("degrades when precomputeClarity is called before setImage", () => {
    const { r, gl } = makeRenderer()
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {})
    expect(() => r.precomputeClarity({ naturalWidth: 8, naturalHeight: 8 } as HTMLImageElement)).not.toThrow()
    expect(warn).toHaveBeenCalledTimes(1)
    r.render(0)
    const idx = gl.getUniformLocation.mock.calls.findIndex((c) => c[1] === "u_clarity_enabled")
    const enabledLoc = gl.getUniformLocation.mock.results[idx].value
    const enabledValues = gl.uniform1f.mock.calls.filter((c) => c[0] === enabledLoc).map((c) => c[1])
    expect(enabledValues.every((v) => v === 0)).toBe(true)
    expect(gl.activeTexture.mock.calls.some((c) => c[0] === gl.TEXTURE3)).toBe(false)
    // 第二次调用永久短路，不重复 warn
    r.precomputeClarity({ naturalWidth: 8, naturalHeight: 8 } as HTMLImageElement)
    expect(warn).toHaveBeenCalledTimes(1)
    warn.mockRestore()
  })

  it("dispose deletes FBO, both map textures and both aux programs before parent teardown", () => {
    const { r, gl } = makeRenderer()
    r.setImage({ width: 8, height: 8 } as HTMLImageElement)
    r.precomputeClarity({ naturalWidth: 8, naturalHeight: 8 } as HTMLImageElement)
    const fbo = gl.createFramebuffer.mock.results[0].value
    // 纹理身份从 FBO 附件参数取（Pass1/3 附 clarityTex，Pass2 附 scratchTex），
    // 不依赖 createTexture 序号——setImage 的 imgTex 也占一个创建序号
    const attachments = gl.framebufferTexture2D.mock.calls.map((c) => c[3])
    const clarityTex = attachments[0]
    const scratchTex = attachments[1]
    // createProgram 序号稳定：构造期主 program 在前，辅助 program 惰性创建在后
    const lumaProg = gl.createProgram.mock.results[1].value
    const blurProg = gl.createProgram.mock.results[2].value

    r.dispose()
    expect(gl.deleteFramebuffer).toHaveBeenCalledWith(fbo)
    expect(gl.deleteTexture).toHaveBeenCalledWith(clarityTex)
    expect(gl.deleteTexture).toHaveBeenCalledWith(scratchTex)
    expect(gl.deleteProgram).toHaveBeenCalledWith(lumaProg)
    expect(gl.deleteProgram).toHaveBeenCalledWith(blurProg)
    // 主 program（父类 teardown）仍释放，且晚于辅助纹理
    const mainProg = gl.createProgram.mock.results[0].value
    expect(gl.deleteProgram).toHaveBeenCalledWith(mainProg)
    expect(gl.deleteBuffer).toHaveBeenCalled()
    expect(gl.deleteTexture.mock.invocationCallOrder[0]).toBeLessThan(
      gl.deleteProgram.mock.invocationCallOrder.at(-1)!,
    )
    // 主程序 2 shader + 两个 aux program 各 2 shader = 6
    expect(gl.deleteShader).toHaveBeenCalledTimes(6)
  })

  it("dispose after degradation does not throw and still runs parent teardown", () => {
    const { r, gl } = makeRenderer()
    vi.spyOn(console, "warn").mockImplementation(() => {})
    gl.checkFramebufferStatus.mockReturnValue(0)
    r.setImage({ width: 8, height: 8 } as HTMLImageElement)
    r.precomputeClarity({ naturalWidth: 8, naturalHeight: 8 } as HTMLImageElement)
    expect(() => r.dispose()).not.toThrow()
    expect(gl.deleteProgram).toHaveBeenCalled() // 主 program 父类 teardown 照常
  })
})

describe("LutRenderer refactor regression", () => {
  let canvas: HTMLCanvasElement
  let getContextSpy: { mockRestore: () => void }
  beforeEach(() => {
    canvas = document.createElement("canvas")
  })
  afterEach(() => {
    getContextSpy?.mockRestore()
  })

  it("base LutRenderer still compiles its original fragment shader", () => {
    const gl = makeFakeGl()
    getContextSpy = vi.spyOn(canvas, "getContext").mockReturnValue(gl as any)
    new LutRenderer(canvas)
    const frag = gl.shaderSource.mock.calls
      .map((c) => c[1] as string)
      .find((s) => s.includes("sampler3D"))!
    // 旧 shader 没有 u_params，证明基类路径未被调整 shader 污染
    expect(frag).not.toContain("u_params")
    expect(frag).toContain("u_mix")
  })
})
