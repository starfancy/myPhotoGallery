/**
 * 调色集成管线的 GLSL 源码。
 *
 * 与 color.ts 的 TS 参考实现逐阶段同构，常量必须保持逐值一致。
 * uniform 布局见 types.ts：u_params[0..9] =
 * exposure, contrast, highlights, shadows, whites, blacks,
 * temperature, tint, vibrance, saturation；
 * u_params[10..13] = dehaze, vignetteAmount, vignetteMidpoint, grainAmount；
 * u_params[14] = clarity。
 * 采样器单元约定：unit0 = u_image，unit1 = u_lut（3D LUT），unit2 = u_curve（1D 曲线 LUT），
 * unit3 = u_clarity（预计算模糊亮度图）。
 * 几何 uniform（u_uv_m/u_uv_o）承载裁剪旋转仿射，默认几何为恒等，不占 u_params 槽位。
 * main 阶段链：sourceUv → 采样原图 → whiteBalance → exposure → toneZones → contrast →
 * vibranceSaturation → dehaze → curve → clarity（采 srcUv）→ 3D LUT mix →
 * vignette → grain → dither → clamp。
 * 后续 phase 在本文件追加 stage 并在 main 内接线，不改变已有下标。
 */

export const ADJUST_VERTEX_SHADER = `#version 300 es
in vec2 a_pos;
out vec2 v_uv;
void main() {
  gl_Position = vec4(a_pos, 0.0, 1.0);
  v_uv = a_pos * 0.5 + 0.5;
}`

const FRAGMENT_BODY = `#version 300 es
precision mediump float;
// GLSL ES 3.00：sampler 精度不继承 float 默认精度，必须单独声明
precision mediump sampler2D;
precision mediump sampler3D;

in vec2 v_uv;
uniform sampler2D u_image;
uniform sampler3D u_lut;
uniform sampler2D u_curve;
uniform sampler2D u_clarity;
uniform float u_mix;
uniform float u_clarity_enabled;
// Phase 5：裁剪/旋转 UV 仿射 srcUv = u_uv_m * v_uv + u_uv_o（默认几何为恒等）
uniform vec4 u_uv_m;
uniform vec2 u_uv_o;
uniform float u_params[15];
layout(location = 0) out vec4 fragColor;

// 下标与 types.ts ADJUSTMENT_FIELDS 一一对应（10..13 为 Phase 3，14 为 Phase 4 追加）
const int P_EXPOSURE = 0;
const int P_CONTRAST = 1;
const int P_HIGHLIGHTS = 2;
const int P_SHADOWS = 3;
const int P_WHITES = 4;
const int P_BLACKS = 5;
const int P_TEMPERATURE = 6;
const int P_TINT = 7;
const int P_VIBRANCE = 8;
const int P_SATURATION = 9;
const int P_DEHAZE = 10;
const int P_VIGNETTE_AMOUNT = 11;
const int P_VIGNETTE_MIDPOINT = 12;
const int P_GRAIN_AMOUNT = 13;
const int P_CLARITY = 14;

const vec3 LUMA_COEFF = vec3(0.2126, 0.7152, 0.0722);
const float TEMP_GAIN = 0.15;
const float TEMP_GREEN = 0.05;
const float TINT_GAIN = 0.15;
const float TINT_CROSS = 0.04;
const float ZONE_STRENGTH = 0.35;
const float WHITE_BLACK_STRENGTH = 0.25;
const float CONTRAST_GAIN = 0.8;
const float DEHAZE_CONTRAST = 0.5;
const float DEHAZE_SAT = 0.4;
const float DEHAZE_EV = 0.12;
const float VIGNETTE_MID_BASE = 0.55;
const float VIGNETTE_MID_SPAN = 0.25;
const float GRAIN_MAX = 0.08;
const float GRAIN_LUMA_SHADOW = 0.5;
const float CLARITY_GAIN = 0.5;

// 阶段 1：裁剪/旋转 UV 变换（在采样原图之前）。
// 系数由 geometry.ts uvTransform 生成；CLAMP_TO_EDGE 使裁剪边缘的微小越界安全。
vec2 sourceUv(vec2 uv) {
  return vec2(
    u_uv_m.x * uv.x + u_uv_m.y * uv.y + u_uv_o.x,
    u_uv_m.z * uv.x + u_uv_m.w * uv.y + u_uv_o.y
  );
}

float lumaOf(vec3 c) {
  return dot(c, LUMA_COEFF);
}

// 阶段 1：色温（负冷正暖）+ 色调（负绿正品）
vec3 whiteBalance(vec3 c) {
  float tk = u_params[P_TEMPERATURE] / 100.0;
  float qk = u_params[P_TINT] / 100.0;
  c.r *= 1.0 + TEMP_GAIN * tk + TINT_CROSS * qk;
  c.g *= 1.0 - TEMP_GREEN * abs(tk) - TINT_GAIN * qk;
  c.b *= 1.0 - TEMP_GAIN * tk + TINT_CROSS * qk;
  return c;
}

// 阶段 2：曝光，EV → 2 的幂增益
vec3 exposureStage(vec3 c) {
  return c * exp2(u_params[P_EXPOSURE]);
}

// 阶段 3：高光/阴影/白色/黑色，亮度蒙版加性调整
vec3 toneZones(vec3 c) {
  float l = lumaOf(c);
  float shadowMask = 1.0 - smoothstep(0.0, 0.5, l);
  float highlightMask = smoothstep(0.5, 1.0, l);
  float blackMask = 1.0 - smoothstep(0.0, 0.25, l);
  float whiteMask = smoothstep(0.75, 1.0, l);
  float delta =
      u_params[P_SHADOWS] / 100.0 * ZONE_STRENGTH * shadowMask
    + u_params[P_HIGHLIGHTS] / 100.0 * ZONE_STRENGTH * highlightMask
    + u_params[P_BLACKS] / 100.0 * WHITE_BLACK_STRENGTH * blackMask
    + u_params[P_WHITES] / 100.0 * WHITE_BLACK_STRENGTH * whiteMask;
  return c + vec3(delta);
}

// 阶段 4：对比度，绕 0.5 枢轴
vec3 contrastStage(vec3 c) {
  float k = 1.0 + CONTRAST_GAIN * (u_params[P_CONTRAST] / 100.0);
  return (c - 0.5) * k + 0.5;
}

// 阶段 5：自然饱和度（随彩度衰减）+ 饱和度（等比）
vec3 vibranceSaturation(vec3 c) {
  float l = lumaOf(c);
  float currentChroma = max(max(c.r, c.g), c.b) - min(min(c.r, c.g), c.b);
  float vibWeight = 1.0 - currentChroma;
  float vibFactor = 1.0 + (u_params[P_VIBRANCE] / 100.0) * vibWeight;
  c = vec3(l) + (c - vec3(l)) * vibFactor;

  float l2 = lumaOf(c);
  float satFactor = 1.0 + u_params[P_SATURATION] / 100.0;
  c = vec3(l2) + (c - vec3(l2)) * satFactor;
  return c;
}

// 阶段 8：去雾 = 微曝光 + 对比度 + 饱和度联合（零参数恒等）
vec3 dehazeStage(vec3 c) {
  float k = u_params[P_DEHAZE] / 100.0;
  c *= exp2(DEHAZE_EV * k);
  float ck = 1.0 + DEHAZE_CONTRAST * k;
  c = (c - 0.5) * ck + 0.5;
  float l = lumaOf(c);
  float sk = 1.0 + DEHAZE_SAT * k;
  c = vec3(l) + (c - vec3(l)) * sk;
  return c;
}

// 阶段 9：色调曲线两级采样——先主曲线(.a)后通道曲线(.r/.g/.b)；纹理 CLAMP_TO_EDGE，越界安全
vec3 curveStage(vec3 c) {
  float mr = texture(u_curve, vec2(c.r, 0.5)).a;
  float mg = texture(u_curve, vec2(c.g, 0.5)).a;
  float mb = texture(u_curve, vec2(c.b, 0.5)).a;
  return vec3(
    texture(u_curve, vec2(mr, 0.5)).r,
    texture(u_curve, vec2(mg, 0.5)).g,
    texture(u_curve, vec2(mb, 0.5)).b
  );
}

// 阶段 10：清晰度 = 局部对比增量（当前亮度 - 预计算模糊亮度），
// 模糊图为换图时 FBO 预计算的 512 长边亮度图（unit3，LINEAR 放大），
// 该纹理在源 UV 空间生成，裁剪/旋转后必须随 srcUv 采样而非输出 v_uv；
// u_clarity_enabled 是 FBO 降级闸门，置 0 时 delta 恒为 0，整个阶段恒等
vec3 clarityStage(vec2 srcUv, vec3 c) {
  float k = (u_params[P_CLARITY] / 100.0) * CLARITY_GAIN * u_clarity_enabled;
  float blurred = texture(u_clarity, srcUv).r;
  float delta = k * (lumaOf(c) - blurred);
  return c + vec3(delta);
}

// 阶段 12：晕影，径向蒙版乘性压暗/提亮
vec3 vignetteStage(vec2 uv, vec3 c) {
  float amount = u_params[P_VIGNETTE_AMOUNT] / 100.0;
  float mid = VIGNETTE_MID_BASE + (u_params[P_VIGNETTE_MIDPOINT] / 100.0) * VIGNETTE_MID_SPAN;
  float d = distance(uv, vec2(0.5));
  float mask = smoothstep(mid * 0.6, mid, d);
  float factor = 1.0 - amount * mask;
  return c * factor;
}

// 输出抖动：基于像素坐标的确定性 hash，缓解 8-bit 色带（无时间种子）
float hash21(vec2 p) {
  return fract(sin(dot(p, vec2(12.9898, 78.233))) * 43758.5453);
}

// 阶段 13：颗粒，坐标 hash 加性噪声随亮度加权（暗部半幅、亮部满幅），零量纲恒等，无时间种子
vec3 grainStage(vec2 fragCoord, vec3 c) {
  float amount = u_params[P_GRAIN_AMOUNT] / 100.0;
  float w = GRAIN_LUMA_SHADOW + (1.0 - GRAIN_LUMA_SHADOW) * lumaOf(c);
  float g = (hash21(fragCoord) - 0.5) * 2.0 * GRAIN_MAX * amount * w;
  return c + vec3(g);
}

vec3 dither(vec3 c) {
  float h = hash21(gl_FragCoord.xy);
  return c + (h - 0.5) / 255.0;
}

void main() {
  vec2 srcUv = sourceUv(v_uv);
  vec4 src = texture(u_image, srcUv);
  vec3 c = src.rgb;
  c = whiteBalance(c);
  c = exposureStage(c);
  c = toneZones(c);
  c = contrastStage(c);
  c = vibranceSaturation(c);
  c = dehazeStage(c);
  c = curveStage(c);
  c = clarityStage(srcUv, c);

  // 3D LUT 阶段与 LutRenderer 完全一致：钳制后采样，按 u_mix 混合
  vec3 graded = texture(u_lut, clamp(c, 0.0, 1.0)).rgb;
  c = mix(c, graded, u_mix);

  c = vignetteStage(v_uv, c);
  c = grainStage(gl_FragCoord.xy, c);
  c = clamp(dither(c), 0.0, 1.0);
  fragColor = vec4(c, 1.0);
}`

/** 组装完整 fragment shader；函数形式给后续 phase 预留扩展点。 */
export function buildAdjustFragmentShader(): string {
  return FRAGMENT_BODY
}

/**
 * 清晰度 FBO 辅助 pass 共用顶点着色器：gl_VertexID 生成全屏三角形。
 * 不声明任何 attribute——父类 LutRenderer 的 VBO/attrib 状态保持不动；
 * 主程序已 enable 的 attrib 0 在 aux draw 时仍被获取但未被使用（WebGL 合法）。
 */
export const AUX_VERTEX_SHADER = `#version 300 es
out vec2 v_uv;
void main() {
  vec2 pos = vec2(float((gl_VertexID << 1) & 2), float(gl_VertexID & 2));
  v_uv = pos * 0.5;
  gl_Position = vec4(pos * 2.0 - 1.0, 0.0, 1.0);
}`

/** Pass 1：采样原图输出 Rec.709 亮度，RGB 三通道复制同值，alpha 固定 1。 */
export const LUMA_FRAGMENT_SHADER = `#version 300 es
precision mediump float;
precision mediump sampler2D;
in vec2 v_uv;
uniform sampler2D u_image;
layout(location = 0) out vec4 fragColor;
const vec3 LUMA_COEFF = vec3(0.2126, 0.7152, 0.0722);
void main() {
  float l = dot(texture(u_image, v_uv).rgb, LUMA_COEFF);
  fragColor = vec4(l, l, l, 1.0);
}`

/**
 * Pass 2/3：可分离 9-tap 高斯（二项式第 8 行 /256）。
 * u_texelStep 传 (1/bw, 0) 为水平 pass、(0, 1/bh) 为垂直 pass；
 * KERNEL[0] 为中心权重，KERNEL[1..4] 为四对对称偏移权重，权重和为 1。
 */
export const BLUR_FRAGMENT_SHADER = `#version 300 es
precision mediump float;
precision mediump sampler2D;
in vec2 v_uv;
uniform sampler2D u_texture;
uniform vec2 u_texelStep;
layout(location = 0) out vec4 fragColor;
const float KERNEL[5] = float[](
  0.2734375, 0.21875, 0.109375, 0.03125, 0.00390625
);
void main() {
  float s = texture(u_texture, v_uv).r * KERNEL[0];
  for (int i = 1; i < 5; i++) {
    vec2 off = u_texelStep * float(i);
    s += texture(u_texture, v_uv + off).r * KERNEL[i];
    s += texture(u_texture, v_uv - off).r * KERNEL[i];
  }
  fragColor = vec4(s, s, s, 1.0);
}`
