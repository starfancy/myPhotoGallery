/**
 * 调色渲染器：继承 LutRenderer 的全部 GL 生命周期与 LUT 能力，
 * 仅替换 fragment shader 并增加 u_params uniform 通道。
 *
 * 零参数（DEFAULT_PARAMS）时调整段恒等；与父类的唯一输出差异是末级坐标抖动（dither），LUT mix 通路完全一致。
 * setImage/loadLut/render/exportJpeg/dispose/setViewport 签名全部继承不变。
 */
import { LutRenderer } from "../lutRenderer"
import {
  type AdjustmentParams,
  DEFAULT_PARAMS,
  toUniformArray,
} from "./types"
import { ADJUST_VERTEX_SHADER, buildAdjustFragmentShader } from "./shaderChunks"

export class AdjustRenderer extends LutRenderer {
  private uParams: WebGLUniformLocation | null
  private params: Float32Array = toUniformArray(DEFAULT_PARAMS)

  constructor(canvas: HTMLCanvasElement) {
    super(canvas)
    this.uParams = this.gl.getUniformLocation(this.prog, "u_params")
    // 不显式上传零数组：GL 规范下 float uniform 初值即 0，恰好就是恒等调整；
    // 首次 render() 会随帧上传 this.params（默认零数组）。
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

  override render(mix: number): void {
    this.gl.uniform1fv(this.uParams, this.params)
    super.render(mix)
  }
}
