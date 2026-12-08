import { describe, expect, it } from "vitest"
import { galleryRoute, locationText, type CrossGalleryImage } from "../utils/crossGallery"

function img(over: Partial<CrossGalleryImage>): CrossGalleryImage {
  return {
    id: 1, filename: "a.jpg", width: 4, height: 3, sha1: "s",
    size_bytes: 1, taken_at: 1, mtime: 1, is_raw: false,
    gallery_id: 7, root_id: 9, gallery_name: "家庭", folder_path: "2024/旅行",
    ...over,
  }
}

describe("crossGallery", () => {
  it("locationText：子目录拼图库名，根目录只显图库名", () => {
    expect(locationText(img({}))).toBe("家庭/2024/旅行")
    expect(locationText(img({ folder_path: "" }))).toBe("家庭")
  })

  it("galleryRoute：子目录逐段编码，根目录无后缀", () => {
    expect(galleryRoute(img({}))).toBe("/galleries/7/r/9/2024/%E6%97%85%E8%A1%8C")
    expect(galleryRoute(img({ folder_path: "" }))).toBe("/galleries/7/r/9")
    expect(galleryRoute(img({ folder_path: "a b/c?d" })))
      .toBe("/galleries/7/r/9/a%20b/c%3Fd")
  })
})
