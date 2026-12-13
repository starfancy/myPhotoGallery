/**
 * 调色渲染器：继承 LutRenderer 的全部 GL 生命周期与 LUT 能力，
 * fragment shader 接入 T1 调整、效果阶段、1D 曲线 LUT 与清晰度。
 *
 * 纹理单元：0=原图、1=3D LUT（父类管理）、2=1D 曲线（本类管理）、
 * 3=清晰度模糊亮度图（本类 FBO 预计算，长边 512）。
 * 零参数 + 恒等曲线 + 闸门关闭时新增阶段全部透传；loadLut/exportJpeg/
 * setViewport/readFrameRGBA 签名保持兼容；清晰度预计算走
 * 独立的 precomputeClarity，由视图仅在真正换图时调用（切档/导出复用同一 512 图）。
 * 几何（Phase 5）：setGeometry 驱动 u_uv_m/u_uv_o 与 canvas 输出尺寸，setImage 自动重放。
 */
import { LutRenderer } from "../lutRenderer"
import {
  type AdjustmentParams,
  DEFAULT_PARAMS,
  toUniformArray,
} from "./types"
import { CURVE_LUT_SIZE, identityCurveLut } from "./curve"
import {
  DEFAULT_GEOMETRY,
  isDefaultGeometry,
  outputPixelSize,
  toPreviewGeometry,
  uvTransform,
  type GeometryState,
} from "./geometry"
import {
  ADJUST_VERTEX_SHADER,
  AUX_VERTEX_SHADER,
  BLUR_FRAGMENT_SHADER,
  LUMA_FRAGMENT_SHADER,
  buildAdjustFragmentShader,
} from "./shaderChunks"

/** 清晰度模糊亮度图的长边尺寸（spec §6.3：低频操作，512 足够，全档复用同一张）。 */
export const CLARITY_MAP_LONG_EDGE = 512

type ClarityState = "idle" | "ready" | "failed"

interface AuxProgram {
  prog: WebGLProgram
  shaders: WebGLShader[]
}

export class AdjustRenderer extends LutRenderer {
  private uParams: WebGLUniformLocation | null
  private uCurve: WebGLUniformLocation | null
  private uClarity: WebGLUniformLocation | null
  private uClarityEnabled: WebGLUniformLocation | null
  private curveTex: WebGLTexture
  private params: Float32Array = toUniformArray(DEFAULT_PARAMS)
  // 最近一次 render 的 mix；readFrameRGBA 用它在同一同步任务内重渲一帧再读像素
  private lastMix = 0

  // ---- Phase 5：裁剪/旋转几何（独立于 u_params，走 u_uv_m/u_uv_o 两个 uniform）----
  private uUvM: WebGLUniformLocation | null
  private uUvO: WebGLUniformLocation | null
  /** 完整几何（含 crop），DOM 选区状态的唯一来源；预览帧只取其旋转、导出帧才应用 crop。 */
  private geometry: GeometryState = {
    rotation: DEFAULT_GEOMETRY.rotation,
    crop: DEFAULT_GEOMETRY.crop,
  }
  /** true=导出帧（完整几何、裁剪 backing）；false=预览帧（完整画面、仅旋转）。 */
  private exportFrame = false
  private sourceWidth = 0
  private sourceHeight = 0

  // ---- 清晰度 FBO 管线资源（首次 precomputeClarity 惰性创建，失败即释放并永久降级）----
  private clarityState: ClarityState = "idle"
  private clarityTex: WebGLTexture | null = null
  private scratchTex: WebGLTexture | null = null
  private fbo: WebGLFramebuffer | null = null
  private lumaProg: AuxProgram | null = null
  private blurProg: AuxProgram | null = null
  private uLumaImage: WebGLUniformLocation | null = null
  private uBlurTexture: WebGLUniformLocation | null = null
  private uTexelStep: WebGLUniformLocation | null = null

  constructor(canvas: HTMLCanvasElement) {
    super(canvas)
    this.uParams = this.gl.getUniformLocation(this.prog, "u_params")
    this.uCurve = this.gl.getUniformLocation(this.prog, "u_curve")
    this.uClarity = this.gl.getUniformLocation(this.prog, "u_clarity")
    this.uClarityEnabled = this.gl.getUniformLocation(this.prog, "u_clarity_enabled")
    this.curveTex = this.createCurveTexture()
    this.uploadCurve(identityCurveLut())
    this.gl.uniform1i(this.uCurve, 2)
    // unit3 采样器号固定；降级闸门默认关闭，FBO 预计算成功后才置 1
    this.gl.uniform1i(this.uClarity, 3)
    this.gl.uniform1f(this.uClarityEnabled, 0)
    this.uUvM = this.gl.getUniformLocation(this.prog, "u_uv_m")
    this.uUvO = this.gl.getUniformLocation(this.prog, "u_uv_o")
  }

  protected override vertexSource(): string {
    return ADJUST_VERTEX_SHADER
  }

  protected override fragmentSource(): string {
    return buildAdjustFragmentShader()
  }

  /**
   * 更新几何并进入预览帧：canvas 始终显示完整画面（只应用旋转、剥离 crop），
   * 裁剪框是 DOM 选区，crop 仅在 setExportGeometry 的导出帧生效。
   * crop 以旋转前源图归一化坐标表达；深拷贝切断与调用方数组的引用别名。
   */
  setGeometry(g: GeometryState): void {
    this.geometry = {
      rotation: g.rotation,
      crop: g.crop ? { ...g.crop } : null,
    }
    this.exportFrame = false
    this.applyCanvasGeometry()
  }

  /**
   * 应用帧：完整几何（含 crop），canvas backing 钉到裁剪后像素尺寸。
   * 用于「完成裁剪」后的预览呈现与导出；视图按编辑状态在 setGeometry/本方法间切换。
   */
  setExportGeometry(g: GeometryState): void {
    this.geometry = {
      rotation: g.rotation,
      crop: g.crop ? { ...g.crop } : null,
    }
    this.exportFrame = true
    this.applyCanvasGeometry()
  }

  /** 当前帧实际生效的几何：预览剥离 crop，导出保持完整。 */
  private activeGeometry(): GeometryState {
    return this.exportFrame ? this.geometry : toPreviewGeometry(this.geometry)
  }

  /**
   * 覆写父类 setImage：父类上传纹理并把 canvas 钉到源尺寸后，
   * 记录源像素尺寸并重放当前帧几何——切档/全尺寸导出恢复都经此路径，预览尺寸不丢失。
   */
  override setImage(img: HTMLImageElement): void {
    super.setImage(img)
    this.sourceWidth = img.naturalWidth || img.width
    this.sourceHeight = img.naturalHeight || img.height
    this.applyCanvasGeometry()
  }

  /** 按当前帧几何把 canvas backing 与 viewport 钉到对应像素尺寸；默认几何恢复源尺寸。 */
  private applyCanvasGeometry(): void {
    if (this.sourceWidth === 0 || this.sourceHeight === 0) return
    const g = this.activeGeometry()
    if (isDefaultGeometry(g)) {
      if (this.canvas.width !== this.sourceWidth || this.canvas.height !== this.sourceHeight) {
        this.canvas.width = this.sourceWidth
        this.canvas.height = this.sourceHeight
      }
      this.gl.viewport(0, 0, this.sourceWidth, this.sourceHeight)
      return
    }
    const { width, height } = outputPixelSize(g, this.sourceWidth, this.sourceHeight)
    if (this.canvas.width !== width || this.canvas.height !== height) {
      this.canvas.width = width
      this.canvas.height = height
    }
    this.gl.viewport(0, 0, width, height)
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

  /**
   * 换图时预计算清晰度模糊亮度图：源图 → 亮度下采样到长边 512（Pass 1）→
   * 水平 9-tap 高斯（Pass 2）→ 垂直 9-tap 高斯（Pass 3），最终结果留在 clarityTex。
   * 前置条件：调用方已先 setImage(img)（Pass 1 采样父类 unit0 原图纹理）。
   * 无抛出契约：任何 GL 失败只 warn 一次并永久降级，清晰度滑块变为 no-op，
   * 其余调整与 100% 切档/导出均不受影响。
   */
  precomputeClarity(img: HTMLImageElement): void {
    if (this.clarityState === "failed") return
    try {
      // 前置契约：Pass 1 采样父类 unit0 原图纹理；缺失时走下方 catch 降级通道，
      // 不能静默以 ready+黑图收尾（此时尚无半成品资源，teardown 的 null 守卫安全）
      if (!this.imgTex) throw new Error("precomputeClarity requires setImage(img) first")
      this.ensureClarityResources()
      const gl = this.gl
      const srcW = img.naturalWidth || img.width
      const srcH = img.naturalHeight || img.height
      const scale = CLARITY_MAP_LONG_EDGE / Math.max(srcW, srcH)
      const bw = Math.max(1, Math.round(srcW * scale))
      const bh = Math.max(1, Math.round(srcH * scale))
      this.allocateMapTextures(bw, bh)

      // Pass 1：unit0 原图 → 亮度下采样 → clarityTex
      gl.useProgram(this.lumaProg!.prog)
      this.attachAndCheck(this.clarityTex!, "luma target")
      gl.viewport(0, 0, bw, bh)
      gl.activeTexture(gl.TEXTURE0)
      gl.bindTexture(gl.TEXTURE_2D, this.imgTex)
      gl.uniform1i(this.uLumaImage, 0)
      gl.drawArrays(gl.TRIANGLES, 0, 3)

      // Pass 2：水平高斯 clarityTex → scratchTex
      gl.useProgram(this.blurProg!.prog)
      this.attachAndCheck(this.scratchTex!, "horizontal blur target")
      gl.viewport(0, 0, bw, bh)
      gl.activeTexture(gl.TEXTURE0)
      gl.bindTexture(gl.TEXTURE_2D, this.clarityTex)
      gl.uniform1i(this.uBlurTexture, 0)
      gl.uniform2f(this.uTexelStep, 1 / bw, 0)
      gl.drawArrays(gl.TRIANGLES, 0, 3)

      // Pass 3：垂直高斯 scratchTex → clarityTex（最终模糊图，主 shader unit3 采样）
      this.attachAndCheck(this.clarityTex!, "vertical blur target")
      gl.viewport(0, 0, bw, bh)
      gl.activeTexture(gl.TEXTURE0)
      gl.bindTexture(gl.TEXTURE_2D, this.scratchTex)
      gl.uniform2f(this.uTexelStep, 0, 1 / bh)
      gl.drawArrays(gl.TRIANGLES, 0, 3)

      this.clarityState = "ready"
    } catch (err) {
      this.clarityState = "failed"
      // 半成品资源立即释放，避免失败路径泄漏
      this.teardownClarity()
      console.warn("clarity precompute disabled:", err instanceof Error ? err.message : err)
    } finally {
      // 父类 render 不会重发 useProgram/framebuffer/viewport，这里无条件恢复主管线状态
      const gl = this.gl
      gl.bindFramebuffer(gl.FRAMEBUFFER, null)
      gl.useProgram(this.prog)
      gl.viewport(0, 0, this.canvas.width, this.canvas.height)
      // 辅助纹理在默认单元上 bindTexture 会顶替 unit2 的 curveTex 绑定，显式恢复
      gl.activeTexture(gl.TEXTURE2)
      gl.bindTexture(gl.TEXTURE_2D, this.curveTex)
    }
  }

  override render(mix: number): void {
    this.lastMix = mix
    const gl = this.gl
    gl.uniform1fv(this.uParams, this.params)
    const uv = uvTransform(this.activeGeometry())
    gl.uniform4f(this.uUvM, ...uv.m)
    gl.uniform2f(this.uUvO, ...uv.o)
    gl.activeTexture(gl.TEXTURE2)
    gl.bindTexture(gl.TEXTURE_2D, this.curveTex)
    gl.uniform1i(this.uCurve, 2)
    if (this.clarityState === "ready" && this.clarityTex) {
      gl.activeTexture(gl.TEXTURE3)
      gl.bindTexture(gl.TEXTURE_2D, this.clarityTex)
      gl.uniform1i(this.uClarity, 3)
      gl.uniform1f(this.uClarityEnabled, 1)
    } else {
      // idle/failed：闸门 0，shader 内清晰度增量恒为 0（unit3 不绑定）
      gl.uniform1f(this.uClarityEnabled, 0)
    }
    super.render(mix)
  }

  override dispose(): void {
    this.teardownClarity()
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

  /** 首次预计算时一次性创建两个辅助 program、FBO 与两张映射纹理。 */
  private ensureClarityResources(): void {
    if (this.lumaProg && this.blurProg && this.fbo && this.clarityTex && this.scratchTex) return
    const gl = this.gl
    this.lumaProg = this.compileAuxProgram(AUX_VERTEX_SHADER, LUMA_FRAGMENT_SHADER, "clarity-luma")
    this.blurProg = this.compileAuxProgram(AUX_VERTEX_SHADER, BLUR_FRAGMENT_SHADER, "clarity-blur")
    this.uLumaImage = gl.getUniformLocation(this.lumaProg.prog, "u_image")
    this.uBlurTexture = gl.getUniformLocation(this.blurProg.prog, "u_texture")
    this.uTexelStep = gl.getUniformLocation(this.blurProg.prog, "u_texelStep")
    this.fbo = gl.createFramebuffer()
    if (!this.fbo) throw new Error("createFramebuffer failed for clarity pass")
    this.clarityTex = this.createMapTexture()
    this.scratchTex = this.createMapTexture()
  }

  private compileAuxProgram(vsSrc: string, fsSrc: string, label: string): AuxProgram {
    const gl = this.gl
    const vs = gl.createShader(gl.VERTEX_SHADER)!
    gl.shaderSource(vs, vsSrc)
    gl.compileShader(vs)
    if (!gl.getShaderParameter(vs, gl.COMPILE_STATUS)) {
      const log = gl.getShaderInfoLog(vs) || "(no info log)"
      gl.deleteShader(vs)
      throw new Error(`Failed to compile ${label} vertex shader: ${log}`)
    }
    const fs = gl.createShader(gl.FRAGMENT_SHADER)!
    gl.shaderSource(fs, fsSrc)
    gl.compileShader(fs)
    if (!gl.getShaderParameter(fs, gl.COMPILE_STATUS)) {
      const log = gl.getShaderInfoLog(fs) || "(no info log)"
      gl.deleteShader(vs)
      gl.deleteShader(fs)
      throw new Error(`Failed to compile ${label} fragment shader: ${log}`)
    }
    const prog = gl.createProgram()!
    gl.attachShader(prog, vs)
    gl.attachShader(prog, fs)
    gl.linkProgram(prog)
    if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
      const log = gl.getProgramInfoLog(prog) || "(no info log)"
      gl.deleteProgram(prog)
      gl.deleteShader(vs)
      gl.deleteShader(fs)
      throw new Error(`Failed to link ${label} program: ${log}`)
    }
    return { prog, shaders: [vs, fs] }
  }

  private createMapTexture(): WebGLTexture {
    const gl = this.gl
    const tex = gl.createTexture()
    if (!tex) throw new Error("createTexture failed for clarity map")
    gl.bindTexture(gl.TEXTURE_2D, tex)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR)
    return tex
  }

  /** 每次预计算按当前源图宽高比重定义两张纹理存储（null 数据，尺寸变化也安全）。 */
  private allocateMapTextures(w: number, h: number): void {
    const gl = this.gl
    for (const tex of [this.clarityTex!, this.scratchTex!]) {
      gl.bindTexture(gl.TEXTURE_2D, tex)
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, w, h, 0, gl.RGBA, gl.UNSIGNED_BYTE, null)
    }
  }

  private attachAndCheck(tex: WebGLTexture, label: string): void {
    const gl = this.gl
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.fbo)
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0)
    if (gl.checkFramebufferStatus(gl.FRAMEBUFFER) !== gl.FRAMEBUFFER_COMPLETE) {
      throw new Error(`clarity FBO incomplete (${label})`)
    }
  }

  /** 释放全部清晰度辅助资源并复位引用（dispose 与降级路径共用，全 null 守卫）。 */
  private teardownClarity(): void {
    const gl = this.gl
    if (this.clarityTex) gl.deleteTexture(this.clarityTex)
    if (this.scratchTex) gl.deleteTexture(this.scratchTex)
    if (this.fbo) gl.deleteFramebuffer(this.fbo)
    for (const aux of [this.lumaProg, this.blurProg]) {
      if (!aux) continue
      gl.deleteProgram(aux.prog)
      for (const sh of aux.shaders) gl.deleteShader(sh)
    }
    this.clarityTex = null
    this.scratchTex = null
    this.fbo = null
    this.lumaProg = null
    this.blurProg = null
  }
}
