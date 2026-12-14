/**
 * 编辑器/灯箱全尺寸图源的 URL 分流（Phase 1 端点契约的前端唯一来源）。
 *
 * RAW 的原字节浏览器无法解码，走后端 /render 全尺寸 JPEG；
 * 普通可显示格式直接取 /api/image/{id} 原字节；HEIC 等两者皆不支持。
 */
import { isDenoiseActive, type DenoiseState, type DenoiseStrategy } from "./denoise"

/** 浏览器可直接渲染的原图格式；与 ImageLightbox 的历史口径保持一致。 */
export const DISPLAYABLE_ORIGINAL_RE = /\.(jpe?g|png|webp|gif)$/i

export function fullSizeImageUrl(imageId: number, isRaw: boolean): string {
  return isRaw ? `/api/image/${imageId}/render` : `/api/image/${imageId}`
}

/**
 * 全尺寸导出按钮是否可用：
 * RAW 由后端渲染端点兜底；普通格式要求浏览器能解码原图；其余（HEIC/HEIF/AVIF）隐藏。
 */
export function supportsFullSizeExport(filename: string, isRaw: boolean): boolean {
  return isRaw || DISPLAYABLE_ORIGINAL_RE.test(filename)
}

/** 后端参数化降噪图源；size=1600 适屏、full 全尺寸。 */
export function denoiseImageUrl(
  imageId: number,
  strategy: DenoiseStrategy,
  strength: number,
  size: "1600" | "full",
): string {
  return `/api/image/${imageId}/denoise?strategy=${strategy}&strength=${strength}&size=${size}`
}

/**
 * 编辑器图源唯一收口：降噪激活时按档位取参数化降噪端点；否则 full 走全尺寸分流、
 * 1600 原样返回调用方给出的缩略图 URL（保证降噪关闭时与历史 URL 逐字相等）。
 */
export function editorSourceUrl(opts: {
  imageId: number
  isRaw: boolean
  denoise: DenoiseState | null
  size: "1600" | "full"
  /** 非降噪时适屏 fallback（/api/thumb/..?size=1600），由视图按 sha1 拼好传入 */
  thumb1600Url: string
}): string {
  if (isDenoiseActive(opts.denoise)) {
    return denoiseImageUrl(
      opts.imageId,
      opts.denoise!.strategy,
      opts.denoise!.strength,
      opts.size,
    )
  }
  if (opts.size === "full") return fullSizeImageUrl(opts.imageId, opts.isRaw)
  return opts.thumb1600Url
}
