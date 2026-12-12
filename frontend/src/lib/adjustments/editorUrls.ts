/**
 * 编辑器/灯箱全尺寸图源的 URL 分流（Phase 1 端点契约的前端唯一来源）。
 *
 * RAW 的原字节浏览器无法解码，走后端 /render 全尺寸 JPEG；
 * 普通可显示格式直接取 /api/image/{id} 原字节；HEIC 等两者皆不支持。
 */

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
