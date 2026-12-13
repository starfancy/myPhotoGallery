import {
  ADJUST_VERTEX_SHADER,
  AUX_VERTEX_SHADER,
  BLUR_FRAGMENT_SHADER,
  LUMA_FRAGMENT_SHADER,
  buildAdjustFragmentShader,
} from "../lib/adjustments/shaderChunks"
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
      "sourceUv", "dither",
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
    const clarity = frag.indexOf("clarityStage(srcUv, c)")
    const lutMix = frag.indexOf("mix(c, graded, u_mix)")
    const vignette = frag.indexOf("vignetteStage(v_uv, c)")
    const grain = frag.indexOf("grainStage(gl_FragCoord.xy, c)")
    expect(dehaze).toBeLessThan(curve)
    expect(curve).toBeLessThan(clarity)
    expect(clarity).toBeLessThan(lutMix)
    expect(lutMix).toBeLessThan(vignette)
    expect(vignette).toBeLessThan(grain)
  })

  it("declares the crop/rotation UV affine uniforms and samples the source at transformed uv", () => {
    expect(frag).toContain("uniform vec4 u_uv_m;")
    expect(frag).toContain("uniform vec2 u_uv_o;")
    expect(frag).toMatch(/vec2 sourceUv\(vec2 uv\)/)
    // 仿射公式：su = m.x*u + m.y*v + o.x；sv = m.z*u + m.w*v + o.y
    expect(frag).toContain("u_uv_m.x * uv.x + u_uv_m.y * uv.y + u_uv_o.x")
    expect(frag).toContain("u_uv_m.z * uv.x + u_uv_m.w * uv.y + u_uv_o.y")
    // main 内先变换再采样，禁止再直接采 v_uv
    expect(frag).toContain("vec2 srcUv = sourceUv(v_uv);")
    expect(frag).toContain("texture(u_image, srcUv)")
    expect(frag).not.toContain("texture(u_image, v_uv)")
  })

  it("clarity samples its source-space blur map at srcUv while vignette stays in output uv", () => {
    // 模糊亮度图由 luma pass 在源 UV 空间生成，裁剪/旋转后必须随 srcUv 采样
    expect(frag).toContain("clarityStage(srcUv, c)")
    expect(frag).not.toContain("clarityStage(v_uv, c)")
    // 晕影圆心锚定裁剪后画面中心（输出空间），保持 v_uv
    expect(frag).toContain("vignetteStage(v_uv, c)")
    const sample = frag.indexOf("texture(u_image, srcUv)")
    const wb = frag.indexOf("whiteBalance(c)")
    expect(sample).toBeGreaterThan(-1)
    expect(sample).toBeLessThan(wb)
  })

  it("wires clarity between curve and 3D LUT, gated by u_clarity_enabled", () => {
    expect(frag).toContain("uniform sampler2D u_clarity;")
    expect(frag).toContain("uniform float u_clarity_enabled;")
    expect(frag).toContain("const int P_CLARITY = 14;")
    expect(frag).toMatch(/const float CLARITY_GAIN = 0\.5;/)
    const curve = frag.indexOf("curveStage(c)")
    const clarity = frag.indexOf("clarityStage(srcUv, c)")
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

  it("aux vertex shader uses gl_VertexID fullscreen triangle with no attributes", () => {
    expect(AUX_VERTEX_SHADER).toMatch(/#version 300 es/)
    expect(AUX_VERTEX_SHADER).toContain("gl_VertexID")
    // 不得声明 attribute：父类 VBO/attrib 状态保持不动，aux draw 不依赖任何缓冲
    expect(AUX_VERTEX_SHADER).not.toMatch(/\bin\s+[A-Za-z0-9_]+\s+[A-Za-z0-9_]+;/)
    expect(AUX_VERTEX_SHADER).toContain("v_uv")
  })

  it("luma pass samples u_image and replicates Rec.709 luma into RGBA", () => {
    expect(LUMA_FRAGMENT_SHADER).toMatch(/precision\s+mediump\s+sampler2D;/)
    expect(LUMA_FRAGMENT_SHADER).toContain("uniform sampler2D u_image;")
    expect(LUMA_FRAGMENT_SHADER).toContain("0.2126")
    expect(LUMA_FRAGMENT_SHADER).toContain("0.7152")
    expect(LUMA_FRAGMENT_SHADER).toContain("0.0722")
    expect(LUMA_FRAGMENT_SHADER).toContain("fragColor = vec4(l, l, l, 1.0)")
  })

  it("blur pass is a separable 9-tap binomial Gaussian driven by u_texelStep", () => {
    expect(BLUR_FRAGMENT_SHADER).toContain("uniform sampler2D u_texture;")
    expect(BLUR_FRAGMENT_SHADER).toContain("uniform vec2 u_texelStep;")
    // 二项式第 8 行 /256 的半核 5 权重（中心 + 4 对，合计 1.0）
    expect(BLUR_FRAGMENT_SHADER).toContain("0.2734375")
    expect(BLUR_FRAGMENT_SHADER).toContain("0.21875")
    expect(BLUR_FRAGMENT_SHADER).toContain("0.109375")
    expect(BLUR_FRAGMENT_SHADER).toContain("0.03125")
    expect(BLUR_FRAGMENT_SHADER).toContain("0.00390625")
    // 对称双向采样 + 1..4 偏移循环 = 1 + 4*2 = 9 tap
    expect(BLUR_FRAGMENT_SHADER).toContain("for (int i = 1; i < 5; i++)")
    expect(BLUR_FRAGMENT_SHADER).toContain("v_uv + off")
    expect(BLUR_FRAGMENT_SHADER).toContain("v_uv - off")
  })
})
