"""人脸质量门：基于 SCRFD 5 关键点的纯几何判别（不加载模型、可单测）。

背景：SCRFD 对大侧脸、后脑勺也会出框，w600k_mbf 在这些姿态下的 embedding
近似噪声，贪心聚类时互相碰撞导致不同的人被并簇。本模块只做"这张脸是否
具备可辨认的正面结构"的几何判别；真人/雕像这类语义差异不在此处理（走
CLIP 语义门）。

所有尺度敏感量均按瞳距或人脸框归一化，与解码分辨率（DCT 半分辨率等）无关。

关键点顺序遵循 InsightFace 约定（被摄者自身方位）：
0 左眼、1 右眼、2 鼻尖、3 左嘴角、4 右嘴角。
"""

from __future__ import annotations

import math
from dataclasses import dataclass

import numpy as np

KP_LEFT_EYE = 0
KP_RIGHT_EYE = 1
KP_NOSE = 2
KP_MOUTH_LEFT = 3
KP_MOUTH_RIGHT = 4

# 瞳距退化到脸框宽度的该比例以下，说明关键点坍缩（背面/误检），度量本身
# 已不可信，直接判结构异常。正常人脸瞳距约为脸宽的 0.4~0.7。
_MIN_INTEROC_RATIO = 0.15
# 垂直结构允许的像素容差：图像坐标 y 向下，正常结构为 眼 < 鼻 < 嘴，
# 等号（关键点重合）也算异常，故容差只吸收亚像素级噪声。
_VERT_EPS = 1e-6

# 规则 B（探针 1,453 张过几何门的脸 + 肉眼复核定标，2026-12）：
# 超小且弱检测的脸（P804 灯笼/杂物垃圾簇的来源）。面积 < 0.0005（16MP
# 图上约 89px 边长、SCRFD 640 输入内约 12px）且 SCRFD 置信 < 0.65 时
# 拒绝；两个条件取 AND——高置信小脸保留（探针里是可辨认的人群真脸），
# 大脸低置信也保留。单维度面积门槛会误伤 23%~51% 的检测，AND 后仅 18.9%。
FACE_MIN_AREA_RATIO = 0.0005
FACE_MIN_CONFIDENCE = 0.65


@dataclass(frozen=True)
class FacePoseMetrics:
    """单张人脸的几何度量（全部尺度无关，除 *_ratio 外均按瞳距归一化）。"""

    yaw: float
    """鼻尖相对双眼中点的横向偏移 / 瞳距；正面≈0，侧脸绝对值增大，正负为方向。"""
    nose_mouth_shift: float
    """鼻尖相对双嘴中点的横向偏移 / 瞳距，与 yaw 交叉验证侧脸。"""
    roll_deg: float
    """双眼连线的翻滚角（度），正面≈0。"""
    vert_violations: int
    """垂直结构违反数（0~2）：眼应在鼻之上、鼻应在嘴之上。"""
    eye_asym: float
    """双眼相对过鼻中轴的横向不对称度 / 瞳距。"""
    mouth_asym: float
    """双嘴角相对过鼻中轴的横向不对称度 / 瞳距。"""
    interoc_ratio: float
    """瞳距 / 脸框宽度；过小 = 关键点坍缩。"""
    face_area_ratio: float
    """脸框面积 / 图像面积；远景小脸趋近 0。"""
    box_aspect: float
    """脸框宽 / 高。"""


@dataclass(frozen=True)
class PoseGateResult:
    accepted: bool
    reason: str | None
    """拒绝原因（accepted=True 时为 None），落库/日志用稳定英文码。"""
    metrics: FacePoseMetrics


def compute_pose_metrics(
    kps: np.ndarray,
    bbox: tuple[float, float, float, float],
    image_size: tuple[int, int],
) -> FacePoseMetrics:
    """从 5 个关键点与像素框计算几何度量。

    - ``kps``: shape (5, 2)，与 bbox 同一像素空间（生产中为解码图坐标）。
    - ``bbox``: (x1, y1, x2, y2) 像素坐标。
    - ``image_size``: (w, h)，仅用于脸占比。
    """
    kps = np.asarray(kps, dtype=np.float64).reshape(5, 2)
    left_eye, right_eye, nose, mouth_left, mouth_right = (
        kps[KP_LEFT_EYE], kps[KP_RIGHT_EYE], kps[KP_NOSE],
        kps[KP_MOUTH_LEFT], kps[KP_MOUTH_RIGHT],
    )
    eye_mid = (left_eye + right_eye) * 0.5
    mouth_mid = (mouth_left + mouth_right) * 0.5
    interoc = float(np.linalg.norm(right_eye - left_eye))

    x1, y1, x2, y2 = bbox
    box_w = max(x2 - x1, 1e-6)
    box_h = max(y2 - y1, 1e-6)
    img_w, img_h = image_size
    img_area = max(float(img_w) * float(img_h), 1e-6)

    if interoc <= 1e-6:
        # 双眼重合：所有归一化量无定义，给出确定性的退化值而不是 NaN，
        # 让门控凭 interoc_ratio 拒绝，CSV/日志仍可序列化。
        return FacePoseMetrics(
            yaw=0.0, nose_mouth_shift=0.0, roll_deg=0.0,
            vert_violations=_vertical_violations(eye_mid, nose, mouth_mid),
            eye_asym=0.0, mouth_asym=0.0,
            interoc_ratio=0.0,
            face_area_ratio=float(box_w * box_h) / img_area,
            box_aspect=float(box_w) / box_h,
        )

    yaw = float((nose[0] - eye_mid[0]) / interoc)
    nose_mouth_shift = float((nose[0] - mouth_mid[0]) / interoc)
    roll_deg = float(math.degrees(math.atan2(
        right_eye[1] - left_eye[1], right_eye[0] - left_eye[0],
    )))
    eye_asym = abs(
        (nose[0] - left_eye[0]) - (right_eye[0] - nose[0])
    ) / interoc
    mouth_asym = abs(
        (nose[0] - mouth_left[0]) - (mouth_right[0] - nose[0])
    ) / interoc

    return FacePoseMetrics(
        yaw=yaw,
        nose_mouth_shift=nose_mouth_shift,
        roll_deg=roll_deg,
        vert_violations=_vertical_violations(eye_mid, nose, mouth_mid),
        eye_asym=float(eye_asym),
        mouth_asym=float(mouth_asym),
        interoc_ratio=float(interoc / box_w),
        face_area_ratio=float(box_w * box_h) / img_area,
        box_aspect=float(box_w) / box_h,
    )


def _vertical_violations(
    eye_mid: np.ndarray, nose: np.ndarray, mouth_mid: np.ndarray,
) -> int:
    """图像坐标 y 向下：正常结构 eye_mid.y < nose.y < mouth_mid.y。"""
    violations = 0
    if not eye_mid[1] < nose[1] - _VERT_EPS:
        violations += 1
    if not nose[1] < mouth_mid[1] - _VERT_EPS:
        violations += 1
    return violations


def evaluate_pose(metrics: FacePoseMetrics, *, max_yaw: float) -> PoseGateResult:
    """按阈值判别人脸是否可用于识别。

    当前只有 yaw 一个可调阈值（中等严格度方向，最终值由全库探针确定）；
    垂直结构违反与关键点坍缩是硬错误，不提供放宽开关——它们出现时 embedding
    本身已无身份信息，放行只会污染聚类。
    """
    if metrics.interoc_ratio < _MIN_INTEROC_RATIO:
        return PoseGateResult(False, "degenerate_landmarks", metrics)
    if metrics.vert_violations > 0:
        return PoseGateResult(False, "vertical_structure", metrics)
    if abs(metrics.yaw) > max_yaw:
        return PoseGateResult(False, "profile_yaw", metrics)
    return PoseGateResult(True, None, metrics)


def decide_quality_status(
    metrics: FacePoseMetrics,
    confidence: float,
    clip_margin: float | None,
    *,
    max_yaw: float,
    clip_margin_min: float,
    min_area_ratio: float = FACE_MIN_AREA_RATIO,
    min_confidence: float = FACE_MIN_CONFIDENCE,
) -> str:
    """全门控统一判定，返回 ``"ok"`` 或 ``"rejected:<reason>"``。

    推理热路径（tagger）与存量行重判定（face-refresh --reapply-gates）
    必须共用本函数，禁止两边各写一套规则。判定顺序即拒绝原因优先级：
    硬结构错误 → 侧脸 → 超小弱检测（规则 B）→ 非真人语义门。
    ``clip_margin=None`` 表示未跑语义门（姿态/尺寸已拒），跳过最后一步。
    """
    pose = evaluate_pose(metrics, max_yaw=max_yaw)
    if not pose.accepted:
        return f"rejected:{pose.reason}"
    if metrics.face_area_ratio < min_area_ratio and confidence < min_confidence:
        return "rejected:tiny_lowconf"
    if clip_margin is not None and clip_margin < clip_margin_min:
        return "rejected:non_real_face"
    return "ok"
