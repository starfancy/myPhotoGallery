"""face_quality 几何门单测：合成关键点，不加载任何模型。"""

import math

import numpy as np
import pytest

from myphoto.services.face_quality import (
    FACE_MIN_AREA_RATIO,
    FACE_MIN_CONFIDENCE,
    compute_pose_metrics,
    decide_quality_status,
    evaluate_pose,
)

# 100x100 图上的标准正面脸：双眼水平、鼻在中轴、嘴在鼻下
FRONTAL_BOX = (30.0, 20.0, 70.0, 80.0)
FRONTAL_KPS = np.array([
    [40.0, 35.0],  # 左眼
    [55.0, 35.0],  # 右眼
    [47.5, 48.0],  # 鼻尖（双眼中点正下方）
    [42.0, 60.0],  # 左嘴角
    [53.0, 60.0],  # 右嘴角
])
IMG_SIZE = (100, 100)


def test_frontal_face_is_accepted_with_zero_yaw():
    m = compute_pose_metrics(FRONTAL_KPS, FRONTAL_BOX, IMG_SIZE)
    assert m.yaw == pytest.approx(0.0, abs=1e-9)
    assert m.vert_violations == 0
    assert m.roll_deg == pytest.approx(0.0, abs=1e-9)
    assert m.interoc_ratio == pytest.approx(15.0 / 40.0)
    res = evaluate_pose(m, max_yaw=0.4)
    assert res.accepted is True and res.reason is None


def test_profile_face_rejected_by_yaw():
    kps = FRONTAL_KPS.copy()
    kps[2, 0] = 55.0  # 鼻尖横向偏移 7.5px / 瞳距 15 = yaw 0.5
    m = compute_pose_metrics(kps, FRONTAL_BOX, IMG_SIZE)
    assert m.yaw == pytest.approx(0.5, abs=1e-9)
    res = evaluate_pose(m, max_yaw=0.4)
    assert res.accepted is False and res.reason == "profile_yaw"
    # 阈值边界：放宽到 0.5 本身不算超过
    assert evaluate_pose(m, max_yaw=0.5).accepted is True


def test_vertical_structure_violation_is_hard_reject():
    kps = FRONTAL_KPS.copy()
    kps[2, 1] = 30.0  # 鼻尖跑到双眼之上（背面/伪关键点典型形态）
    m = compute_pose_metrics(kps, FRONTAL_BOX, IMG_SIZE)
    assert m.vert_violations >= 1
    res = evaluate_pose(m, max_yaw=0.9)  # 即使 yaw 放很宽也必须拒绝
    assert res.accepted is False and res.reason == "vertical_structure"


def test_collapsed_eyes_return_finite_metrics_and_reject():
    kps = FRONTAL_KPS.copy()
    kps[1] = kps[0]  # 双眼重合，瞳距为 0
    m = compute_pose_metrics(kps, FRONTAL_BOX, IMG_SIZE)
    assert np.isfinite(m.yaw) and np.isfinite(m.interoc_ratio)
    assert m.interoc_ratio == 0.0
    res = evaluate_pose(m, max_yaw=0.4)
    assert res.accepted is False and res.reason == "degenerate_landmarks"


def test_metrics_are_scale_invariant():
    m1 = compute_pose_metrics(FRONTAL_KPS, FRONTAL_BOX, IMG_SIZE)
    m2 = compute_pose_metrics(
        FRONTAL_KPS * 2.0,
        tuple(v * 2.0 for v in FRONTAL_BOX),
        (200, 200),
    )
    for name in (
        "yaw", "nose_mouth_shift", "roll_deg", "vert_violations",
        "eye_asym", "mouth_asym", "interoc_ratio", "box_aspect",
    ):
        assert getattr(m1, name) == pytest.approx(getattr(m2, name), rel=1e-9)
    # 脸占比是面积量，两张图上应相同
    assert m1.face_area_ratio == pytest.approx(m2.face_area_ratio, rel=1e-9)


def test_roll_reflects_eye_line_angle():
    kps = FRONTAL_KPS.copy()
    kps[1, 1] = 50.0  # 右眼下沉 15px，瞳距 15 → 45 度
    m = compute_pose_metrics(kps, FRONTAL_BOX, IMG_SIZE)
    assert m.roll_deg == pytest.approx(45.0, abs=1e-6)


# FRONTAL_KPS 相对 FRONTAL_BOX 的归一化位置（左眼/右眼/鼻尖/左嘴角/右嘴角）
_KPS_REL = ((0.25, 0.25), (0.625, 0.25), (0.4375, 0.467), (0.30, 0.667), (0.575, 0.667))


def _frontal_metrics(area_ratio: float):
    """构造指定面积占比的正面脸：关键点随框等比缩放，interoc_ratio 保持健康。"""
    side = (area_ratio * IMG_SIZE[0] * IMG_SIZE[1]) ** 0.5
    x, y = 30.0, 20.0
    box = (x, y, x + side, y + side)
    kps = np.array([[x + rx * side, y + ry * side] for rx, ry in _KPS_REL])
    return compute_pose_metrics(kps, box, IMG_SIZE)


def test_tiny_lowconf_face_rejected_but_highconf_tiny_kept():
    tiny = _frontal_metrics(FACE_MIN_AREA_RATIO * 0.5)
    assert tiny.face_area_ratio < FACE_MIN_AREA_RATIO
    # 规则 B：小 AND 低置信，两者同时满足才拒
    status = decide_quality_status(
        tiny, FACE_MIN_CONFIDENCE - 0.01, None,
        max_yaw=0.40, clip_margin_min=-0.02,
    )
    assert status == "rejected:tiny_lowconf"
    status = decide_quality_status(
        tiny, FACE_MIN_CONFIDENCE, None,
        max_yaw=0.40, clip_margin_min=-0.02,
    )
    assert status == "ok"  # 小但高置信，保留


def test_lowconf_large_face_is_kept():
    large = _frontal_metrics(FACE_MIN_AREA_RATIO * 4)
    status = decide_quality_status(
        large, 0.51, None, max_yaw=0.40, clip_margin_min=-0.02,
    )
    assert status == "ok"  # 大脸低置信不触发规则 B


def test_decide_quality_status_semantic_gate_uses_margin():
    metrics = _frontal_metrics(0.01)
    assert decide_quality_status(
        metrics, 0.9, -0.05, max_yaw=0.40, clip_margin_min=-0.02,
    ) == "rejected:non_real_face"
    assert decide_quality_status(
        metrics, 0.9, 0.01, max_yaw=0.40, clip_margin_min=-0.02,
    ) == "ok"
    # margin=None（姿态/尺寸已拒或未跑语义门）不会落到 non_real_face
    assert decide_quality_status(
        metrics, 0.9, None, max_yaw=0.40, clip_margin_min=-0.02,
    ) == "ok"


def test_decide_quality_status_pose_reasons_take_precedence():
    kps = FRONTAL_KPS.copy()
    kps[2, 0] = 55.0  # yaw=0.5，超阈值
    metrics = compute_pose_metrics(kps, FRONTAL_BOX, IMG_SIZE)
    status = decide_quality_status(
        metrics, 0.9, 0.5, max_yaw=0.40, clip_margin_min=-0.02,
    )
    assert status == "rejected:profile_yaw"


def test_metrics_never_nan_on_random_landmarks():
    rng = np.random.default_rng(0)
    for _ in range(50):
        kps = rng.uniform(0, 100, size=(5, 2))
        m = compute_pose_metrics(
            kps,
            tuple(rng.uniform(10, 90, size=4)),
            IMG_SIZE,
        )
        assert all(math.isfinite(v) for v in (
            m.yaw, m.nose_mouth_shift, m.roll_deg, m.eye_asym,
            m.mouth_asym, m.interoc_ratio, m.face_area_ratio, m.box_aspect,
        ))
