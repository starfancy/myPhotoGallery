import { mount } from "@vue/test-utils"
import { describe, expect, it } from "vitest"
import PhotoCell from "../components/PhotoCell.vue"

function mountCell(props: Record<string, unknown> = {}) {
  return mount(PhotoCell, {
    props: { id: 1, sha1: "abc123", filename: "a.jpg", ...props },
  })
}

describe("PhotoCell thumbnail srcset/sizes", () => {
  it("offers 200/400/600 width candidates in srcset", () => {
    const srcset = mountCell().get("img").attributes("srcset")
    expect(srcset).toContain("/api/thumb/abc123?size=200 200w")
    expect(srcset).toContain("/api/thumb/abc123?size=400 400w")
    expect(srcset).toContain("/api/thumb/abc123?size=600 600w")
  })

  it("keeps the static fallback sizes string when no slot width is provided", () => {
    const sizes = mountCell().get("img").attributes("sizes")
    expect(sizes).toBe("(max-width: 640px) 200px, 400px")
  })

  it("ignores a non-positive slot width and uses the fallback", () => {
    const sizes = mountCell({ slotWidth: 0 }).get("img").attributes("sizes")
    expect(sizes).toBe("(max-width: 640px) 200px, 400px")
  })

  it("emits a pixel-accurate sizes slot (rounded up) when slotWidth is provided", () => {
    const sizes = mountCell({ slotWidth: 409.33 }).get("img").attributes("sizes")
    expect(sizes).toBe("410px")
  })
})
