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

  it("declares the fifteen-slot param uniform and every stage entry point", () => {
    expect(frag).toContain("uniform float u_params[15];")
    for (const stage of [
      "whiteBalance", "exposureStage", "toneZones",
      "contrastStage", "vibranceSaturation",
      "dehazeStage", "curveStage", "clarityStage", "vignetteStage", "grainStage",
      "dither",
    ]) {
      expect(frag).toContain(stage)
    }
  })

  it("declares the 1D curve sampler on unit 2 and keeps LUT on unit 1", () => {
    expect(frag).toContain("uniform sampler2D u_curve;")
    expect(frag).toContain("uniform sampler3D u_lut;")
  })

  it("effect constants match the TS reference implementation", () => {
    // 绑定声明名的正则，避免 "0.5"/"0.25" 等子串被无关代码真空满足
    expect(frag).toMatch(/const float DEHAZE_CONTRAST = 0\.5;/)
    expect(frag).toMatch(/const float DEHAZE_SAT = 0\.4;/)
    expect(frag).toMatch(/const float DEHAZE_EV = 0\.12;/)
    expect(frag).toMatch(/const float VIGNETTE_MID_BASE = 0\.55;/)
    expect(frag).toMatch(/const float VIGNETTE_MID_SPAN = 0\.25;/)
    expect(frag).toMatch(/const float GRAIN_MAX = 0\.08;/)
    expect(frag).toMatch(/const float GRAIN_LUMA_SHADOW = 0\.5;/)
  })

  it("wires the new stages in spec order around the 3D LUT mix", () => {
    const dehaze = frag.indexOf("dehazeStage(c)")
    const curve = frag.indexOf("curveStage(c)")
    const clarity = frag.indexOf("clarityStage(v_uv, c)")
    const lutMix = frag.indexOf("mix(c, graded, u_mix)")
    const vignette = frag.indexOf("vignetteStage(v_uv, c)")
    const grain = frag.indexOf("grainStage(gl_FragCoord.xy, c)")
    expect(dehaze).toBeLessThan(curve)
    expect(curve).toBeLessThan(clarity)
    expect(clarity).toBeLessThan(lutMix)
    expect(lutMix).toBeLessThan(vignette)
    expect(vignette).toBeLessThan(grain)
  })

  it("wires clarity between curve and 3D LUT, gated by u_clarity_enabled", () => {
    expect(frag).toContain("uniform sampler2D u_clarity;")
    expect(frag).toContain("uniform float u_clarity_enabled;")
    expect(frag).toContain("const int P_CLARITY = 14;")
    expect(frag).toMatch(/const float CLARITY_GAIN = 0\.5;/)
    const curve = frag.indexOf("curveStage(c)")
    const clarity = frag.indexOf("clarityStage(v_uv, c)")
    const lutMix = frag.indexOf("mix(c, graded, u_mix)")
    expect(curve).toBeGreaterThan(-1)
    expect(curve).toBeLessThan(clarity)
    expect(clarity).toBeLessThan(lutMix)
    // 闸门必须出现在增量公式里：FBO 降级置 0 后整个阶段恒等
    expect(frag).toContain("* u_clarity_enabled")
  })

  it("curveStage samples master (.a) before per-channel (.r/.g/.b) with six lookups", () => {
    const masterR = frag.indexOf("texture(u_curve, vec2(c.r, 0.5)).a")
    const masterG = frag.indexOf("texture(u_curve, vec2(c.g, 0.5)).a")
    const masterB = frag.indexOf("texture(u_curve, vec2(c.b, 0.5)).a")
    const chanR = frag.indexOf("texture(u_curve, vec2(mr, 0.5)).r")
    const chanG = frag.indexOf("texture(u_curve, vec2(mg, 0.5)).g")
    const chanB = frag.indexOf("texture(u_curve, vec2(mb, 0.5)).b")
    expect(masterR).toBeGreaterThan(-1)
    expect(masterG).toBeGreaterThan(-1)
    expect(masterB).toBeGreaterThan(-1)
    expect(chanR).toBeGreaterThan(masterR)
    expect(chanG).toBeGreaterThan(masterG)
    expect(chanB).toBeGreaterThan(masterB)
    expect(frag.match(/texture\(u_curve/g)).toHaveLength(6)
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

  it("grainStage weights noise by luma while keeping the coordinate hash", () => {
    expect(frag).toContain("GRAIN_LUMA_SHADOW + (1.0 - GRAIN_LUMA_SHADOW) * lumaOf(c)")
    expect(frag).toMatch(/grainStage[\s\S]*?hash21\(fragCoord\)/)
  })

  it("builder output is stable content across calls", () => {
    expect(buildAdjustFragmentShader()).toBe(frag)
    expect(buildAdjustFragmentShader()).toBe(frag)
  })
})
