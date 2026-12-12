import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { LutRenderer } from "../lib/lutRenderer"
import { AdjustRenderer } from "../lib/adjustments/adjustRenderer"
import { DEFAULT_PARAMS, toUniformArray } from "../lib/adjustments/types"

// 在 lut-renderer.spec 的 fake 基础上补 uniform1fv / getUniformLocation 序列
function makeFakeGl() {
  let uniformSeq = 0
  return {
    // WebGL2 纹理单元枚举（仅用于 fake 内区分 activeTexture 调用）
    TEXTURE0: 33984,
    TEXTURE1: 33985,
    TEXTURE2: 33986,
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
    expect(frag).toContain("u_params[14]")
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

  it("inherits exportJpeg/setViewport/setImage/loadLut without overriding them", () => {
    const { r } = makeRenderer()
    // dispose 已被本类有意覆写（释放 unit2 曲线纹理），不再与父类同引用
    expect(r.exportJpeg).toBe(LutRenderer.prototype.exportJpeg)
    expect(r.setViewport).toBe(LutRenderer.prototype.setViewport)
    expect(r.setImage).toBe(LutRenderer.prototype.setImage)
    expect(r.loadLut).toBe(LutRenderer.prototype.loadLut)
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
