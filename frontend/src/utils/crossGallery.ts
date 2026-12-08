import type { ImageRow } from "../stores/browse"
import { encodePathSegments } from "./path"

/** 跨图库图片行：人物页与时间线共用的扩展字段。 */
export interface CrossGalleryImage extends ImageRow {
  gallery_id: number
  root_id: number
  gallery_name: string
  /** relative_path 去掉文件名后的 posix 目录；root 根目录为 "" */
  folder_path: string
}

/** 网格角标/灯箱位置文本：根目录图片只显图库名。 */
export function locationText(it: ImageRow): string {
  const c = it as CrossGalleryImage
  return c.folder_path ? `${c.gallery_name}/${c.folder_path}` : c.gallery_name
}

/** 「在所在文件夹中查看」的普通浏览页路由。 */
export function galleryRoute(it: ImageRow): string {
  const c = it as CrossGalleryImage
  const suffix = encodePathSegments(c.folder_path)
  return suffix
    ? `/galleries/${c.gallery_id}/r/${c.root_id}/${suffix}`
    : `/galleries/${c.gallery_id}/r/${c.root_id}`
}
