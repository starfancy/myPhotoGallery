import { ADJUST_VERTEX_SHADER, buildAdjustFragmentShader } from "../lib/adjustments/shaderChunks"
import { ADJUSTMENT_FIELDS } from "../lib/adjustments/types"

describe("adjustment shader chunks", () => {
  const frag = buildAdjustFragmentShader()

  it("vertex shader matches the proven full-screen-triangle shader", () => {
    expect(ADJUST_VERTEX_SHADER).toContain("a_pos")
    expect(ADJUST_VERTEX_SHADER).toContain("v_uv = a_pos * 0.5 + 0.5")
    expect(ADJUST_VERTEX_SHADER).toMatch(/#version 300 es/)
  })

  it("declares explicit sampler precision (GLSL ES 3.00 requirement)", () => {
    expect(frag).toMatch(/precision\s+mediump\s+sampler2D;/)
    expect(frag).toMatch(/precision\s+mediump\s+sampler3D;/)
  })

  it("declares the fourteen-slot param uniform and every stage entry point", () => {
    expect(frag).toContain("uniform float u_params[14];")
    for (const stage of [
      "whiteBalance", "exposureStage", "toneZones",
      "contrastStage", "vibranceSaturation", "dither",
    ]) {
      expect(frag).toContain(stage)
    }
  })

  it("keeps the LUT sampling + mix contract identical to LutRenderer", () => {
    expect(frag).toContain("uniform sampler3D u_lut;")
    expect(frag).toContain("uniform float u_mix;")
    expect(frag).toMatch(/texture\(u_lut,\s*clamp\(.*?,\s*0\.0,\s*1\.0\)\)/s)
    expect(frag).toContain("mix(")
  })

  it("uses the same math constants as the TS reference implementation", () => {
    expect(frag).toContain("0.2126")
    expect(frag).toContain("0.7152")
    expect(frag).toContain("0.0722")
    expect(frag).toContain("0.15") // TEMP_GAIN / TINT_GAIN
    expect(frag).toContain("0.05") // TEMP_GREEN
    expect(frag).toContain("0.04") // TINT_CROSS
    expect(frag).toContain("0.35") // ZONE_STRENGTH
    expect(frag).toContain("0.25") // WHITE_BLACK_STRENGTH
    expect(frag).toContain("0.8")  // CONTRAST_GAIN
  })

  it("declares u_params with exactly as many slots as ADJUSTMENT_FIELDS", () => {
    const match = frag.match(/u_params\[(\d+)\]/)!
    expect(Number(match[1])).toBe(ADJUSTMENT_FIELDS.length)
  })

  it("dither is a deterministic coordinate hash bounded to +-0.5/255", () => {
    expect(frag).toMatch(/gl_FragCoord/)
    expect(frag).toContain("43758.5453")
    expect(frag).toMatch(/\(\s*h\s*-\s*0\.5\s*\)\s*\/\s*255\.0/)
  })

  it("builder output is stable content across calls", () => {
    expect(buildAdjustFragmentShader()).toBe(frag)
    expect(buildAdjustFragmentShader()).toBe(frag)
  })
})
