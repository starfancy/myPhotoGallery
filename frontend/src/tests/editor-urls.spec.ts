import {
  DISPLAYABLE_ORIGINAL_RE,
  fullSizeImageUrl,
  supportsFullSizeExport,
} from "../lib/adjustments/editorUrls"

describe("editor url helpers", () => {
  it("routes RAW to the render endpoint and other images to the original endpoint", () => {
    expect(fullSizeImageUrl(7, true)).toBe("/api/image/7/render")
    expect(fullSizeImageUrl(7, false)).toBe("/api/image/7")
  })

  it("export is supported for RAW regardless of extension", () => {
    expect(supportsFullSizeExport("DSC_0001.ORF", true)).toBe(true)
    expect(supportsFullSizeExport("dsc.cr2", true)).toBe(true)
  })

  it("export is supported for browser-displayable regular formats", () => {
    for (const name of ["a.jpg", "a.jpeg", "a.png", "a.webp", "a.gif", "A.JPG"]) {
      expect(supportsFullSizeExport(name, false)).toBe(true)
    }
  })

  it("export stays hidden for undisplayable non-RAW formats (HEIC etc.)", () => {
    expect(supportsFullSizeExport("a.heic", false)).toBe(false)
    expect(supportsFullSizeExport("a.heif", false)).toBe(false)
    expect(supportsFullSizeExport("a.avif", false)).toBe(false)
  })

  it("shares the exact displayable regex semantics with the lightbox", () => {
    expect(DISPLAYABLE_ORIGINAL_RE.test("x.jpg")).toBe(true)
    expect(DISPLAYABLE_ORIGINAL_RE.test("x.orf")).toBe(false)
  })
})
