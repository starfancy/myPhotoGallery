/**
 * 调色渲染器：继承 LutRenderer 的全部 GL 生命周期与 LUT 能力，
 * fragment shader 接入 T1 调整、效果阶段与 1D 曲线 LUT。
 *
 * 纹理单元：0=原图、1=3D LUT（父类管理）、2=1D 曲线（本类管理）。
 * 零参数 + 恒等曲线时新增阶段全部透传；setImage/loadLut/exportJpeg/
 * dispose/setViewport/readFrameRGBA 签名保持兼容。
 */
import { LutRenderer } from "../lutRenderer"
import {
  type AdjustmentParams,
  DEFAULT_PARAMS,
  toUniformArray,
} from "./types"
import { CURVE_LUT_SIZE, identityCurveLut } from "./curve"
import { ADJUST_VERTEX_SHADER, buildAdjustFragmentShader } from "./shaderChunks"

export class AdjustRenderer extends LutRenderer {
  private uParams: WebGLUniformLocation | null
  private uCurve: WebGLUniformLocation | null
  private curveTex: WebGLTexture
  private params: Float32Array = toUniformArray(DEFAULT_PARAMS)
  // 最近一次 render 的 mix；readFrameRGBA 用它在同一同步任务内重渲一帧再读像素
  private lastMix = 0

  constructor(canvas: HTMLCanvasElement) {
    super(canvas)
    this.uParams = this.gl.getUniformLocation(this.prog, "u_params")
    this.uCurve = this.gl.getUniformLocation(this.prog, "u_curve")
    this.curveTex = this.createCurveTexture()
    this.uploadCurve(identityCurveLut())
    this.gl.uniform1i(this.uCurve, 2)
  }

  protected override vertexSource(): string {
    return ADJUST_VERTEX_SHADER
  }

  protected override fragmentSource(): string {
    return buildAdjustFragmentShader()
  }

  /** 更新调色参数；仅记录，在下次 render 时随帧上传（拖滑块不重编译 shader）。 */
  setAdjustments(p: AdjustmentParams): void {
    this.params = toUniformArray(p)
  }

  /** 上传主色调曲线（256x1 RGBA8）；每帧只绑定纹理，不重复 texImage。 */
  setCurve(lut: Uint8ClampedArray): void {
    if (lut.length !== CURVE_LUT_SIZE * 4) {
      throw new Error(
        `curve LUT must be 256x1 RGBA (${CURVE_LUT_SIZE * 4} bytes), got ${lut.length}`,
      )
    }
    this.uploadCurve(lut)
  }

  override render(mix: number): void {
    this.lastMix = mix
    const gl = this.gl
    gl.uniform1fv(this.uParams, this.params)
    gl.activeTexture(gl.TEXTURE2)
    gl.bindTexture(gl.TEXTURE_2D, this.curveTex)
    gl.uniform1i(this.uCurve, 2)
    super.render(mix)
  }

  override dispose(): void {
    this.gl.deleteTexture(this.curveTex)
    super.dispose()
  }

  /**
   * 读取当前画面的 RGBA 缓冲（供实时直方图）。
   * 未开 preserveDrawingBuffer，合成后缓冲内容不保证存在，
   * 因此先用最后一次 mix 重渲一帧，再在同一同步任务内 readPixels。
   * WebGL 行序自下而上，直方图分桶/均值对行序不敏感，无需翻转。
   */
  readFrameRGBA(): Uint8ClampedArray {
    this.render(this.lastMix)
    const w = this.canvas.width
    const h = this.canvas.height
    const pixels = new Uint8Array(w * h * 4)
    this.gl.readPixels(0, 0, w, h, this.gl.RGBA, this.gl.UNSIGNED_BYTE, pixels)
    return new Uint8ClampedArray(pixels.buffer)
  }

  private createCurveTexture(): WebGLTexture {
    const gl = this.gl
    const tex = gl.createTexture()
    if (!tex) throw new Error("createTexture failed for curve LUT")
    gl.activeTexture(gl.TEXTURE2)
    gl.bindTexture(gl.TEXTURE_2D, tex)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR)
    return tex
  }

  private uploadCurve(lut: Uint8ClampedArray): void {
    const gl = this.gl
    gl.activeTexture(gl.TEXTURE2)
    gl.bindTexture(gl.TEXTURE_2D, this.curveTex)
    gl.texImage2D(
      gl.TEXTURE_2D, 0, gl.RGBA8,
      CURVE_LUT_SIZE, 1, 0,
      gl.RGBA, gl.UNSIGNED_BYTE, lut,
    )
  }
}
