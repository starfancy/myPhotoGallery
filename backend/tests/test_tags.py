"""tags upgrade Phase 1 单测：tagger 聚合纯函数、打标作业、聚类、CLI、scanner 挂钩。

真实模型不参与这些测试（单测秒级）；用 fake tagger / 合成向量覆盖逻辑分支。
"""

import asyncio
import contextlib
import json
import time
from dataclasses import dataclass
from pathlib import Path

import numpy as np
import pytest
from click.testing import CliRunner
from PIL import Image as PILImage
from sqlalchemy import func, select, update

from myphoto.cli import cli
from myphoto.core.db import create_all, make_engine, make_sessionmaker
from myphoto.core.models import (
    AuditLog,
    FaceCluster,
    FaceEmbedding,
    Folder,
    Gallery,
    GalleryRoot,
    Image,
    ImageEmbedding,
)
from myphoto.services.scanner import Scanner
from myphoto.services.tagger import (
    HIERARCHY,
    SCENE_ABSTAIN_MIN_SCORE,
    TAG_MODEL_VERSION,
    TagResult,
    bbox_is_normalized,
    classify_scene,
    decide_scene,
    denormalize_bbox,
    flatten_prompts,
    normalize_bbox,
    should_abstain_scene,
)


# ---------- helpers ----------


def _unit_vec(dim: int, first: int) -> np.ndarray:
    v = np.zeros(dim, dtype=np.float32)
    v[first % dim] = 1.0
    return v


@dataclass
class FakeTagResult:
    scene_major: str = "自然风光"
    scene_minor: str = "山景"
    scene_conf: float = 0.87
    person_count: int = 0
    image_embedding: np.ndarray | None = None
    faces: list = None


class FakeTagger:
    """不加载任何模型的假打标器；tag() 返回固定结果（可逐文件定制）。"""

    def __init__(self, result: FakeTagResult | None = None, fail: bool = False):
        self._result = result or FakeTagResult(image_embedding=_unit_vec(512, 1))
        self.fail = fail
        self.calls: list[str] = []

    def tag(self, image: PILImage.Image) -> TagResult:
        self.calls.append(str(image.size))
        if self.fail:
            raise RuntimeError("fake boom")
        from myphoto.services.tagger import FaceResult

        faces = []
        for i in range(self._result.person_count):
            faces.append(FaceResult(
                # v3 管线：bbox 为 [0,1] 归一化分数（相对送入打标器的转正图）
                bbox=(0.1 * i, 0.1 * i, 0.1 * i + 0.5, 0.1 * i + 0.5),
                confidence=0.9,
                embedding=_unit_vec(512, i + 1),
            ))
        return TagResult(
            scene_major=self._result.scene_major,
            scene_minor=self._result.scene_minor,
            scene_conf=self._result.scene_conf,
            person_count=self._result.person_count,
            image_embedding=self._result.image_embedding,
            faces=faces,
        )

    def classify_embedding(self, emb):
        return self._result.scene_major, self._result.scene_minor, self._result.scene_conf


def _jpg(path: Path, w: int = 40, h: int = 30) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    PILImage.new("RGB", (w, h), (10, 20, 30)).save(path, "JPEG")


def test_decode_and_tag_routes_by_extension(tmp_path, monkeypatch):
    """普通图与 RAW 走统一解码入口，is_raw 由扩展名判定。"""
    from myphoto.services.tagging_jobs import _decode_and_tag

    calls: list[tuple[str, bool]] = []

    def fake_load(path, is_raw, target_shortest_edge=None):
        calls.append((Path(path).name, is_raw))
        return PILImage.new("RGB", (32, 24))

    monkeypatch.setattr("myphoto.services.tagging_jobs.load_pil_image", fake_load)
    raw = tmp_path / "shot.ORF"
    jpg = tmp_path / "shot.jpg"
    raw.write_bytes(b"x")
    _jpg(jpg)

    _decode_and_tag(FakeTagger(), raw)
    _decode_and_tag(FakeTagger(), jpg)
    assert calls == [("shot.ORF", True), ("shot.jpg", False)]


@pytest.fixture
async def env(tmp_path):
    engine = await make_engine("sqlite+aiosqlite:///:memory:")
    await create_all(engine)
    sm = await make_sessionmaker(engine)
    root_dir = tmp_path / "photos"
    root_dir.mkdir()
    async with sm() as session:
        gallery = Gallery(name="G", created_at=int(time.time()))
        session.add(gallery)
        await session.flush()
        gallery_id = gallery.id
        root = GalleryRoot(
            gallery_id=gallery_id,
            label="R",
            absolute_path=str(root_dir.resolve()),
            enabled=1,
        )
        session.add(root)
        await session.commit()
        await session.refresh(root)
        root_id = root.id
    yield root_dir, sm, root_id, gallery_id
    await engine.dispose()


async def _add_image(sm, root_id: int, rel_path: str, sha1: str = "abc123",
                     tag_error: str | None = None) -> int:
    async with sm() as s:
        folder_path = rel_path.rsplit("/", 1)[0] if "/" in rel_path else ""
        folder = (await s.execute(
            select(Folder).where(Folder.root_id == root_id, Folder.relative_path == folder_path)
        )).scalar_one_or_none()
        if folder is None:
            folder = Folder(root_id=root_id, relative_path=folder_path, name=folder_path.rsplit("/", 1)[-1] if folder_path else "")
            s.add(folder)
            await s.flush()
        img = Image(
            root_id=root_id, folder_id=folder.id, relative_path=rel_path,
            filename=rel_path.rsplit("/", 1)[-1], ext="jpg", size_bytes=100,
            sha1=sha1, mtime=1000, indexed_at=int(time.time()), tag_error=tag_error,
        )
        s.add(img)
        await s.commit()
        await s.refresh(img)
        return img.id


# ---------- classify_scene（纯函数，不碰模型） ----------


def test_classify_scene_picks_top_major_and_minor_inside_it():
    prompts = flatten_prompts()
    sims = np.zeros(len(prompts))
    # 把"山景"下第一个 prompt 打到最高
    mountain_idx = prompts.index(("自然风光", "山景", HIERARCHY["自然风光"]["山景"][0]))
    sims[mountain_idx] = 1.0
    major, minor, conf = classify_scene(sims)
    assert major == "自然风光"
    assert minor == "山景"
    assert conf == pytest.approx(1.0)


def test_classify_scene_minor_max_within_major_ignores_other_majors():
    prompts = flatten_prompts()
    sims = np.zeros(len(prompts))
    # "湖泊" prompt 打 0.9；"海滩海岸" 两个 prompt 分别 0.7 / 0.8（组内 max=0.8）
    lake = prompts.index(("自然风光", "湖泊", HIERARCHY["自然风光"]["湖泊"][0]))
    beach0 = prompts.index(("自然风光", "海滩海岸", HIERARCHY["自然风光"]["海滩海岸"][0]))
    beach1 = prompts.index(("自然风光", "海滩海岸", HIERARCHY["自然风光"]["海滩海岸"][1]))
    sims[lake] = 0.9
    sims[beach0] = 0.7
    sims[beach1] = 0.8
    major, minor, conf = classify_scene(sims)
    # 一级得分：自然风光 = max(0.9, 0.8) = 0.9；其它一级都是 0 → 自然风光胜出
    assert major == "自然风光"
    # top1 一级内：湖泊 0.9 > 海滩 0.8
    assert minor == "湖泊"
    assert conf == pytest.approx(0.9)


# ---------- 月亮类目（2026-11 实拍月亮样品在闭集体系里被误标为雪景/甜点） ----------

MOON_PROMPTS = [
    "a photo of the moon",
    "a photo of a full moon",
    "a photo of a crescent moon",
    "a photo of the moon in the night sky",
]


def test_hierarchy_includes_moon_category_under_natural_scenery():
    # 探针实测：CLIP 对三张月亮样品的 moon prompt 得分（0.30~0.34）远超
    # 体系内最高 prompt（0.22~0.24），缺的是分类体系里的桶，不是模型能力
    assert "月亮" in HIERARCHY["自然风光"]
    assert HIERARCHY["自然风光"]["月亮"] == MOON_PROMPTS


def test_classify_scene_routes_moon_similarities_to_moon_category():
    # 复现月亮样品的分数形态：体系内 prompt 全在 0.22 噪声带，moon prompt 0.31 领跑
    prompts = flatten_prompts()
    sims = np.full(len(prompts), 0.22, dtype=np.float64)
    moon_idx = prompts.index(("自然风光", "月亮", MOON_PROMPTS[0]))
    sims[moon_idx] = 0.31
    major, minor, conf = classify_scene(sims)
    assert major == "自然风光"
    assert minor == "月亮"
    assert conf == pytest.approx(0.31)


# ---------- v6 闭集弃权（低置信度场景标签落 NULL） ----------


def test_should_abstain_scene_uses_strict_less_than_threshold():
    assert should_abstain_scene(SCENE_ABSTAIN_MIN_SCORE - 1e-9) is True
    # 恰为阈值不弃权：边界稳定，避免浮点抖动导致标签闪烁
    assert should_abstain_scene(SCENE_ABSTAIN_MIN_SCORE) is False
    assert should_abstain_scene(0.31) is False


def test_decide_scene_abstains_on_flat_noise_floor():
    # 闭集外内容的典型形态：所有 prompt 都在 0.22 噪声带
    prompts = flatten_prompts()
    sims = np.full(len(prompts), 0.22, dtype=np.float64)
    d = decide_scene(sims)
    assert d.abstained is True
    assert d.major is None
    assert d.minor is None
    # scene_conf 仍记录 top1 得分，供阈值回调与诊断
    assert d.score == pytest.approx(0.22)


def test_decide_scene_keeps_strong_label_and_matches_legacy_classify():
    prompts = flatten_prompts()
    rng = np.random.default_rng(7)
    # 整体抬到阈值之上的随机分，非弃权路径必须与 classify_scene 逐位一致
    sims = 0.25 + rng.random(len(prompts)) * 0.05
    d = decide_scene(sims)
    assert d.abstained is False
    major, minor, conf = classify_scene(sims)
    assert (d.major, d.minor, d.score) == (major, minor, conf)


def test_decide_scene_moon_shape_not_abstained():
    # 月亮样品 0.31 领跑：有明确语义，不能被弃权误伤
    prompts = flatten_prompts()
    sims = np.full(len(prompts), 0.22, dtype=np.float64)
    moon_idx = prompts.index(("自然风光", "月亮", MOON_PROMPTS[0]))
    sims[moon_idx] = 0.31
    d = decide_scene(sims)
    assert d.abstained is False
    assert d.major == "自然风光"
    assert d.minor == "月亮"


def test_decide_scene_lens_like_person_top1_still_abstains():
    # 复现 IMGP8995 实测分数形态：人物 prompt 0.2232 领跑、饮品 0.2154 紧随，
    # 全闭集无镜头/产品桶——top1 是「人物」也必须弃权
    prompts = flatten_prompts()
    sims = np.full(len(prompts), 0.20, dtype=np.float64)
    person_idx = prompts.index(
        ("人物", "单人肖像", "a photo of a person looking at camera")
    )
    coffee_idx = prompts.index(("食物", "饮品", "a photo of a cup of coffee"))
    sims[person_idx] = 0.2232
    sims[coffee_idx] = 0.2154
    d = decide_scene(sims)
    assert d.abstained is True
    assert d.major is None
    assert d.score == pytest.approx(0.2232)


# ---------- bbox 归一化/还原纯函数（与解码分辨率无关） ----------


def test_normalize_bbox_divides_by_width_and_height():
    # 非方形图：x 除宽、y 除高
    assert normalize_bbox((10, 20, 110, 220), (100, 200)) == (
        pytest.approx(0.1), pytest.approx(0.1),
        pytest.approx(1.1), pytest.approx(1.1),
    )


def test_normalized_bbox_roundtrips_through_odd_dct_half_size():
    # 奇数边 JPEG 的 DCT 草稿不是精确 /2（3201x2403 → 1601x1202）；
    # 归一化分数必须能映射回 EXIF 转正后的全分辨率原图，不能假设固定 2x 倍数。
    decoded = (1601, 1202)
    original = (3201, 2403)
    assert (original[0] / decoded[0], original[1] / decoded[1]) != (2.0, 2.0)

    box = (160.0, 120.0, 320.0, 240.0)  # SCRFD 在解码图坐标系的检出框
    frac = normalize_bbox(box, decoded)
    back = denormalize_bbox(frac, original, normalized=True)
    sx, sy = original[0] / decoded[0], original[1] / decoded[1]
    assert back == pytest.approx((160 * sx, 120 * sy, 320 * sx, 240 * sy))
    # 整张解码图 → 分数恰为 [0,0,1,1]，还原即整张原图
    assert normalize_bbox((0, 0, decoded[0], decoded[1]), decoded) == (0.0, 0.0, 1.0, 1.0)
    assert denormalize_bbox((0, 0, 1, 1), original, True) == (
        0.0, 0.0, float(original[0]), float(original[1]),
    )


def test_bbox_is_normalized_discriminates_by_image_tag_stamp():
    # face 行自带的 FACE_MODEL_VERSION 不随几何改动变化，只能用图片戳判别
    assert bbox_is_normalized(TAG_MODEL_VERSION) is True
    assert bbox_is_normalized("clip-v2-yolo11n-insightface") is False
    assert bbox_is_normalized(None) is False


def test_normalized_bbox_allow_set_must_cover_current_stamp():
    # bump TAG_MODEL_VERSION 却忘记把新戳加进 NORMALIZED_BBOX_TAGS 时，
    # 此守卫必须响亮失败——不能像精确相等那样静默退回 legacy 像素解释。
    from myphoto.services.tagger import NORMALIZED_BBOX_TAGS

    assert TAG_MODEL_VERSION in NORMALIZED_BBOX_TAGS
    assert bbox_is_normalized("clip-v3-predownscale") is True
    # 显式 allow-set，无 wildcard/前缀匹配：未知戳（含未来戳）一律按 legacy 像素解释
    assert bbox_is_normalized("clip-v4-example") is False


def test_denormalize_bbox_legacy_pixels_pass_through():
    # legacy 行：image_size 不参与，像素框原样（统一转 float）返回
    assert denormalize_bbox((10, 10, 50, 50), (200, 100), normalized=False) == (
        10.0, 10.0, 50.0, 50.0,
    )
    assert denormalize_bbox((10, 10, 50, 50), (9999, 8888), normalized=False) == (
        10.0, 10.0, 50.0, 50.0,
    )


def test_denormalize_bbox_scales_normalized_fractions():
    # [0,0.5,0,0.5] 在 2000x1000 上 → 左侧上半块像素框
    assert denormalize_bbox((0, 0.5, 0, 0.5), (2000, 1000), normalized=True) == (
        0.0, 500.0, 0.0, 500.0,
    )


# ---------- tag_images ----------


async def test_tag_images_writes_tags_and_embeddings(env):
    from myphoto.services.tagging_jobs import tag_images

    root_dir, sm, root_id, _gallery_id = env
    _jpg(root_dir / "a.jpg")
    _jpg(root_dir / "b.jpg")
    id_a = await _add_image(sm, root_id, "a.jpg")
    id_b = await _add_image(sm, root_id, "b.jpg")

    stats = await tag_images(sm, FakeTagger())
    assert stats.total == 2
    assert stats.tagged == 2
    assert stats.failed == 0

    async with sm() as s:
        for img_id in (id_a, id_b):
            img = await s.get(Image, img_id)
            assert img.scene_major == "自然风光"
            assert img.scene_minor == "山景"
            assert img.tagged_sha1 == img.sha1
            assert img.tagged_at is not None
            assert img.tag_error is None
            emb = await s.get(ImageEmbedding, img_id)
            assert emb is not None
            assert emb.model_version == TAG_MODEL_VERSION


async def test_tag_images_skips_history_failed_until_force(env):
    from myphoto.services.tagging_jobs import tag_images

    root_dir, sm, root_id, _gallery_id = env
    _jpg(root_dir / "a.jpg")
    await _add_image(sm, root_id, "a.jpg", tag_error="corrupt")

    # 默认模式：历史失败的图被跳过（§8.4 防死循环）
    stats = await tag_images(sm, FakeTagger())
    assert stats.total == 0
    assert stats.tagged == 0

    # force：范围内全量重打
    stats = await tag_images(sm, FakeTagger(), force=True)
    assert stats.total == 1
    assert stats.tagged == 1
    async with sm() as s:
        img = (await s.execute(select(Image))).scalar_one()
        assert img.tag_error is None


async def test_tag_images_retry_failed_only_picks_error_rows(env):
    from myphoto.services.tagging_jobs import tag_images

    root_dir, sm, root_id, _gallery_id = env
    _jpg(root_dir / "ok.jpg")
    _jpg(root_dir / "broken.jpg")
    _jpg(root_dir / "fresh.jpg")
    await _add_image(sm, root_id, "ok.jpg", sha1="s1")  # 已成功（默认跑一次）
    await tag_images(sm, FakeTagger())
    await _add_image(sm, root_id, "broken.jpg", sha1="s2", tag_error="RAW decode failed")
    fresh_id = await _add_image(sm, root_id, "fresh.jpg", sha1="s3")  # 从未打标

    stats = await tag_images(sm, FakeTagger(), retry_failed=True)
    assert stats.total == 1 and stats.tagged == 1

    async with sm() as s:
        broken = (await s.execute(select(Image).where(Image.filename == "broken.jpg"))).scalar_one()
        fresh = await s.get(Image, fresh_id)
        assert broken.tag_error is None and broken.tagged_at is not None
        assert fresh.tagged_at is None  # 未打标的不在 retry-failed 范围


async def test_tag_images_hash_changed_retags_but_unchanged_skips(env):
    from myphoto.services.tagging_jobs import tag_images

    root_dir, sm, root_id, _gallery_id = env
    _jpg(root_dir / "a.jpg")
    img_id = await _add_image(sm, root_id, "a.jpg", sha1="oldsha")

    # 第一次打标：tagged_sha1 = oldsha
    await tag_images(sm, FakeTagger())
    async with sm() as s:
        img = await s.get(Image, img_id)
        assert img.tagged_sha1 == "oldsha"

    # sha1 变了 → 待打标（§8.1 hash 联动）
    async with sm() as s:
        await s.execute(update(Image).where(Image.id == img_id).values(sha1="newsha"))
        await s.commit()
    stats = await tag_images(sm, FakeTagger())
    assert stats.total == 1
    async with sm() as s:
        img = await s.get(Image, img_id)
        assert img.tagged_sha1 == "newsha"

    # 再跑一次：已打标且 sha1 一致 → 0 待处理
    stats = await tag_images(sm, FakeTagger())
    assert stats.total == 0


async def test_tag_images_single_failure_does_not_abort(env):
    from myphoto.services.tagging_jobs import tag_images

    root_dir, sm, root_id, _gallery_id = env
    _jpg(root_dir / "good.jpg")
    _jpg(root_dir / "bad.jpg")
    id_good = await _add_image(sm, root_id, "good.jpg")
    await _add_image(sm, root_id, "bad.jpg")

    # tag() 对所有图都抛 → 两张都记 tag_error，不炸
    stats = await tag_images(sm, FakeTagger(fail=True))
    assert stats.failed == 2
    assert stats.tagged == 0
    async with sm() as s:
        rows = (await s.execute(select(Image))).scalars().all()
        assert all(r.tag_error == "fake boom" for r in rows)
        assert all(r.tagged_at is None for r in rows)


# ---------- relabel（v6 弃权 + 版本戳） ----------


class _RelabelFake:
    """只实现 relabel 所需 classify_embedding 的最小假打标器。"""

    def __init__(self, decision):
        self._decision = decision

    def classify_embedding(self, emb):
        return self._decision


async def _add_image_with_embedding(sm, root_id, rel_path, old_stamp="clip-v5-mpo-halfres"):
    from myphoto.services.tagging_jobs import _emb_to_bytes

    img_id = await _add_image(sm, root_id, rel_path)
    async with sm() as s:
        img = await s.get(Image, img_id)
        img.scene_major = "人物"
        img.scene_minor = "单人肖像"
        img.scene_conf = 0.2232
        img.tag_model_version = old_stamp
        img.tagged_at = 1000
        s.add(ImageEmbedding(
            image_id=img_id,
            embedding=_emb_to_bytes(_unit_vec(512, 3)),
            model_version=old_stamp,
            created_at=1000,
        ))
        await s.commit()
    return img_id


async def test_relabel_writes_null_when_scene_abstained_and_bumps_stamp(env):
    from myphoto.services.tagging_jobs import relabel

    _root_dir, sm, root_id, _gallery_id = env
    img_id = await _add_image_with_embedding(sm, root_id, "lens.jpg")

    updated = await relabel(sm, _RelabelFake((None, None, 0.2232)))
    assert updated == 1

    async with sm() as s:
        img = await s.get(Image, img_id)
        assert img.scene_major is None
        assert img.scene_minor is None
        assert img.scene_conf == pytest.approx(0.2232)  # 诊断分保留
        assert img.tag_model_version == TAG_MODEL_VERSION
        # embedding 行不被重算，保留原戳（向量本身未变）
        emb = await s.get(ImageEmbedding, img_id)
        assert emb.model_version == "clip-v5-mpo-halfres"


async def test_relabel_keeps_label_but_still_bumps_stamp(env):
    from myphoto.services.tagging_jobs import relabel

    _root_dir, sm, root_id, _gallery_id = env
    img_id = await _add_image_with_embedding(sm, root_id, "moon.jpg")

    await relabel(sm, _RelabelFake(("自然风光", "月亮", 0.31)))

    async with sm() as s:
        img = await s.get(Image, img_id)
        assert (img.scene_major, img.scene_minor) == ("自然风光", "月亮")
        assert img.tag_model_version == TAG_MODEL_VERSION


# ---------- cluster_faces ----------


async def _insert_face(sm, image_id: int, vec: np.ndarray, cluster_id: str | None = None):
    from myphoto.services.tagging_jobs import _emb_to_bytes

    async with sm() as s:
        s.add(FaceEmbedding(
            image_id=image_id, face_index=0,
            embedding=_emb_to_bytes(vec), confidence=0.9,
            cluster_id=cluster_id, model_version="v1", created_at=int(time.time()),
        ))
        await s.commit()


async def test_cluster_faces_reuses_existing_cluster_id(env):
    from myphoto.services.tagging_jobs import cluster_faces

    _root_dir, sm, root_id, _gallery_id = env
    img1 = await _add_image(sm, root_id, "a.jpg")

    # 已分配：P001 簇里有 vecA；P002 里有 vecB
    vecA = _unit_vec(512, 0)
    vecB = _unit_vec(512, 10)
    await _insert_face(sm, img1, vecA, cluster_id="P001")
    await _insert_face(sm, img1, vecB, cluster_id="P002")
    async with sm() as s:
        s.add(FaceCluster(cluster_id="P001", created_at=1, updated_at=1))
        s.add(FaceCluster(cluster_id="P002", created_at=1, updated_at=1))
        await s.commit()

    # 未分配：vecA' ≈ vecA（cosine=1）应归入 P001；vecStranger 应开新簇
    vecA2 = vecA.copy()
    vecA2[0] = 0.99
    vecA2[1] = 0.1
    vecA2 /= np.linalg.norm(vecA2)
    await _insert_face(sm, img1, vecA2)            # 与 P001 同源
    await _insert_face(sm, img1, _unit_vec(512, 200))  # 陌生人

    stats = await cluster_faces(sm)
    assert stats.assigned == 2
    assert stats.new_clusters == 1  # 陌生人开了新簇，P001/P002 复用

    async with sm() as s:
        rows = (await s.execute(
            select(FaceEmbedding).where(FaceEmbedding.cluster_id.is_(None))
        )).all()
        assert rows == []
        clusters = (await s.execute(select(FaceCluster))).scalars().all()
        ids = {c.cluster_id for c in clusters}
        assert "P001" in ids and "P002" in ids
        new = ids - {"P001", "P002"}
        assert len(new) == 1
        new_id = new.pop()
        assert new_id.startswith("P")
        # 新编号必须 > 现有最大（P002 → P003）
        assert new_id == "P003"


async def test_cluster_faces_large_batch_uses_preallocated_matrix_and_bulk_update(env):
    """超过 _WRITE_BATCH 的脸量：预分配矩阵 + 多批 executemany 全量正确落库。"""
    from myphoto.services.tagging_jobs import _WRITE_BATCH, cluster_faces

    _root_dir, sm, root_id, _gallery_id = env
    img_id = await _add_image(sm, root_id, "a.jpg")

    n_groups, per_group = 3, 40
    total = n_groups * per_group
    assert total > _WRITE_BATCH  # 确实跨多批 executemany
    for g in range(n_groups):
        base = _unit_vec(512, g * 10)  # 组间正交（cosine=0），组内同向量（cosine=1）
        for _ in range(per_group):
            await _insert_face(sm, img_id, base)

    stats = await cluster_faces(sm)
    assert stats.assigned == total
    assert stats.new_clusters == n_groups  # 每组第一张开新簇，其余归并

    async with sm() as s:
        nulls = (await s.execute(
            select(FaceEmbedding).where(FaceEmbedding.cluster_id.is_(None))
        )).all()
        assert nulls == []  # 批量 UPDATE 无遗漏
        cluster_ids = set((await s.execute(
            select(FaceEmbedding.cluster_id).distinct()
        )).scalars().all())
        assert cluster_ids == {"P001", "P002", "P003"}
        for cid in cluster_ids:
            cnt = (await s.execute(
                select(func.count())
                .select_from(FaceEmbedding)
                .where(FaceEmbedding.cluster_id == cid)
            )).scalar_one()
            assert cnt == per_group
        clusters = (await s.execute(select(FaceCluster))).scalars().all()
        assert {c.cluster_id for c in clusters} == cluster_ids


async def test_cluster_faces_no_unassigned_is_noop_with_progress(env):
    """没有 cluster_id IS NULL 的脸时直接返回零值统计，不触发进度回调。"""
    from myphoto.services.tagging_jobs import cluster_faces

    _root_dir, sm, root_id, _gallery_id = env
    img_id = await _add_image(sm, root_id, "a.jpg")
    await _insert_face(sm, img_id, _unit_vec(512, 0), cluster_id="P001")

    calls = []
    stats = await cluster_faces(sm, progress_cb=lambda *a: calls.append(a))
    assert stats.assigned == 0 and stats.new_clusters == 0
    assert calls == []


# ---------- 人脸质量门：rejected 行不参与聚类，refresh 只换 face 行 ----------


async def _insert_face_with_status(sm, image_id: int, vec: np.ndarray, status: str):
    from myphoto.services.tagging_jobs import _emb_to_bytes

    async with sm() as s:
        s.add(FaceEmbedding(
            image_id=image_id, face_index=0,
            embedding=_emb_to_bytes(vec), confidence=0.8,
            cluster_id=None, quality_status=status,
            model_version="w600k-mbf-v2-pose-gate", created_at=int(time.time()),
        ))
        await s.commit()


async def test_cluster_faces_skips_rejected_faces(env):
    """rejected 人脸即使 cluster_id 为 NULL 也不参与增量聚类。"""
    from myphoto.services.tagging_jobs import cluster_faces

    _root_dir, sm, root_id, _gallery_id = env
    img = await _add_image(sm, root_id, "a.jpg")
    await _insert_face(sm, img, _unit_vec(512, 0), cluster_id="P001")
    async with sm() as s:
        s.add(FaceCluster(cluster_id="P001", created_at=1, updated_at=1))
        await s.commit()
    await _insert_face_with_status(sm, img, _unit_vec(512, 99), "rejected:profile_yaw")

    stats = await cluster_faces(sm)
    assert stats.assigned == 0 and stats.new_clusters == 0
    async with sm() as s:
        rejected = (await s.execute(
            select(FaceEmbedding).where(FaceEmbedding.quality_status != "ok")
        )).scalar_one()
        assert rejected.cluster_id is None


async def test_reset_and_recluster_rebuilds_from_ok_faces_only(env):
    """全量重建清空簇表后，只拿 ok 人脸重聚；rejected 行保持 NULL。"""
    from myphoto.services.tagging_jobs import reset_and_recluster

    _root_dir, sm, root_id, _gallery_id = env
    img1 = await _add_image(sm, root_id, "a.jpg")
    img2 = await _add_image(sm, root_id, "b.jpg")
    same_vec = _unit_vec(512, 7)
    await _insert_face(sm, img1, same_vec, cluster_id="P001")
    await _insert_face(sm, img2, same_vec, cluster_id="P001")
    await _insert_face_with_status(sm, img1, _unit_vec(512, 88), "rejected:non_real_face")
    async with sm() as s:
        s.add(FaceCluster(cluster_id="P001", created_at=1, updated_at=1))
        await s.commit()

    stats = await reset_and_recluster(sm)
    assert stats.deleted_clusters == 1
    assert stats.reset_faces == 2  # rejected 不计入
    assert stats.new_clusters == 1
    async with sm() as s:
        rejected = (await s.execute(
            select(FaceEmbedding).where(FaceEmbedding.quality_status != "ok")
        )).scalar_one()
        assert rejected.cluster_id is None
        ok_rows = (await s.execute(
            select(FaceEmbedding).where(FaceEmbedding.quality_status == "ok")
        )).scalars().all()
        assert {r.cluster_id for r in ok_rows} == {"P001"}


async def test_refresh_faces_dry_run_does_not_touch_db(env):
    from myphoto.services.tagging_jobs import refresh_faces

    root_dir, sm, root_id, _gallery_id = env
    img = await _add_image(sm, root_id, "a.jpg")
    _jpg(root_dir / "a.jpg")
    await _insert_face(sm, img, _unit_vec(512, 3))  # legacy v1 行

    stats = await refresh_faces(sm, FakeTagger(FakeTagResult(person_count=1)), apply=False)
    assert stats.applied is False
    assert stats.total == 1 and stats.faces_after == 1
    async with sm() as s:
        row = (await s.execute(select(FaceEmbedding))).scalar_one()
        assert row.model_version == "v1"  # 未被替换
        assert (await s.execute(select(func.count()).select_from(ImageEmbedding))).scalar_one() == 0


async def test_refresh_faces_apply_replaces_face_rows_and_tallies_rejected(env):
    from myphoto.services.tagger import FACE_MODEL_VERSION, FaceResult
    from myphoto.services.tagging_jobs import refresh_faces

    root_dir, sm, root_id, _gallery_id = env
    img = await _add_image(sm, root_id, "a.jpg")
    _jpg(root_dir / "a.jpg")
    await _insert_face(sm, img, _unit_vec(512, 3))

    class RejectTagger(FakeTagger):
        def tag(self, image):
            return TagResult(
                scene_major=None, scene_minor=None, scene_conf=0.5,
                person_count=2, image_embedding=_unit_vec(512, 1),
                faces=[
                    FaceResult((0.1, 0.1, 0.6, 0.6), 0.9, _unit_vec(512, 1)),
                    FaceResult(
                        (0.2, 0.2, 0.7, 0.7), 0.6,
                        np.zeros(512, dtype=np.float32),
                        quality_status="rejected:vertical_structure",
                    ),
                ],
            )

    stats = await refresh_faces(sm, RejectTagger(), apply=True)
    assert stats.applied is True
    assert stats.faces_before == 1 and stats.faces_after == 2
    assert stats.status_counts["ok"] == 1
    assert stats.status_counts["rejected:vertical_structure"] == 1
    assert stats.rejected == 1
    async with sm() as s:
        rows = (await s.execute(select(FaceEmbedding))).scalars().all()
        assert len(rows) == 2
        assert all(r.model_version == FACE_MODEL_VERSION for r in rows)
        rejected = next(r for r in rows if r.quality_status != "ok")
        assert rejected.cluster_id is None
        # 只换 face 行：图像向量与场景标签不该被 refresh 触碰
        assert (await s.execute(
            select(func.count()).select_from(ImageEmbedding)
        )).scalar_one() == 0


# ---------- reapply_quality_gates（免模型存量重判定） ----------

_KPS_REL = ((0.25, 0.25), (0.625, 0.25), (0.4375, 0.467), (0.30, 0.667), (0.575, 0.667))


def _norm_face_geom(area_ratio: float):
    """归一化空间的正面脸 (bbox, landmarks JSON)，与 face_quality 测试同构。"""
    side = area_ratio ** 0.5
    x, y = 0.3, 0.2
    bbox = [x, y, x + side, y + side]
    kps = [[x + rx * side, y + ry * side] for rx, ry in _KPS_REL]
    return json.dumps(bbox), json.dumps(kps)


async def _insert_gate_row(sm, image_id: int, *, area: float, conf: float,
                           status: str, margin, cluster_id=None, landmarks=True):
    from myphoto.services.tagging_jobs import _emb_to_bytes

    bbox, kps = _norm_face_geom(area)
    async with sm() as s:
        s.add(FaceEmbedding(
            image_id=image_id, face_index=0,
            bbox=bbox, embedding=_emb_to_bytes(_unit_vec(512, 2)),
            confidence=conf, cluster_id=cluster_id,
            landmarks=kps if landmarks else None,
            clip_margin=margin, quality_status=status,
            model_version="w600k-mbf-v2-pose-gate", created_at=int(time.time()),
        ))
        await s.commit()


async def test_reapply_gates_dry_run_does_not_write(env):
    from myphoto.services.tagging_jobs import reapply_quality_gates

    _root_dir, sm, root_id, _gid = env
    img = await _add_image(sm, root_id, "a.jpg")
    await _insert_gate_row(
        sm, img, area=0.0002, conf=0.55, status="ok", margin=0.05,
        cluster_id="P001",
    )
    stats = await reapply_quality_gates(sm, apply=False)
    assert stats.newly_rejected == 1
    async with sm() as s:
        row = (await s.execute(select(FaceEmbedding))).scalar_one()
        assert row.quality_status == "ok" and row.cluster_id == "P001"  # 未写库


async def test_reapply_gates_apply_rejects_tiny_lowconf_and_detaches_cluster(env):
    from myphoto.services.tagging_jobs import reapply_quality_gates

    _root_dir, sm, root_id, _gid = env
    img = await _add_image(sm, root_id, "a.jpg")
    # 小且低置信 → 新规则拒绝；小但高置信 → 保留；大脸低置信 → 保留
    await _insert_gate_row(sm, img, area=0.0002, conf=0.55, status="ok",
                           margin=0.05, cluster_id="P001")
    await _insert_gate_row(sm, img, area=0.0002, conf=0.80, status="ok", margin=0.05)
    await _insert_gate_row(sm, img, area=0.01, conf=0.55, status="ok", margin=0.05)

    stats = await reapply_quality_gates(sm, apply=True)
    assert stats.newly_rejected == 1 and stats.newly_accepted == 0
    assert stats.transitions[("ok", "rejected:tiny_lowconf")] == 1
    async with sm() as s:
        rows = (await s.execute(
            select(FaceEmbedding).order_by(FaceEmbedding.id)
        )).scalars().all()
    # 插入顺序：小+低置信、小+高置信、大+低置信
    tiny_lowconf, tiny_highconf, large_lowconf = rows
    assert tiny_lowconf.quality_status == "rejected:tiny_lowconf"
    assert tiny_lowconf.cluster_id is None
    assert tiny_highconf.quality_status == "ok"
    assert large_lowconf.quality_status == "ok"


async def test_reapply_gates_skips_legacy_rows_without_landmarks(env):
    from myphoto.services.tagging_jobs import reapply_quality_gates

    _root_dir, sm, root_id, _gid = env
    img = await _add_image(sm, root_id, "a.jpg")
    await _insert_gate_row(sm, img, area=0.0002, conf=0.55, status="ok",
                           margin=None, landmarks=False)
    stats = await reapply_quality_gates(sm, apply=True)
    assert stats.skipped_legacy == 1 and stats.newly_rejected == 0
    async with sm() as s:
        row = (await s.execute(select(FaceEmbedding))).scalar_one()
        assert row.quality_status == "ok"


async def test_reapply_gates_keeps_existing_rejections_stable(env):
    from myphoto.services.tagging_jobs import reapply_quality_gates

    _root_dir, sm, root_id, _gid = env
    img = await _add_image(sm, root_id, "a.jpg")
    # 已被语义门拒绝的行（margin 为负），重判结论必须逐位一致
    await _insert_gate_row(sm, img, area=0.01, conf=0.9,
                           status="rejected:non_real_face", margin=-0.05)
    stats = await reapply_quality_gates(sm, apply=True)
    assert stats.newly_rejected == 0
    # transitions 记录全量矩阵（含未变化行），但不应出现任何状态迁移
    assert all(old == new for old, new in stats.transitions)
    async with sm() as s:
        row = (await s.execute(select(FaceEmbedding))).scalar_one()
        assert row.quality_status == "rejected:non_real_face"


# ---------- find_merge_candidates / merge_clusters ----------

async def test_find_merge_candidates_detects_high_centroid_pair(env):
    from myphoto.services.tagging_jobs import find_merge_candidates

    _root_dir, sm, root_id, _gid = env
    img1 = await _add_image(sm, root_id, "a.jpg")
    img2 = await _add_image(sm, root_id, "b.jpg")
    img3 = await _add_image(sm, root_id, "c.jpg")
    base = _unit_vec(512, 0)
    # P001 与 P002 用几乎相同的向量（质心 sim≈1），P003 正交
    await _insert_face(sm, img1, base, cluster_id="P001")
    await _insert_face(sm, img2, base * 0.99 + _unit_vec(512, 1) * 0.14, cluster_id="P002")
    await _insert_face(sm, img3, _unit_vec(512, 9), cluster_id="P003")
    async with sm() as s:
        now = int(time.time())
        for cid in ("P001", "P002", "P003"):
            s.add(FaceCluster(cluster_id=cid, created_at=now, updated_at=now))
        await s.commit()

    candidates = await find_merge_candidates(sm, threshold=0.75)
    pairs = {(c.cluster_a, c.cluster_b) for c in candidates}
    assert ("P001", "P002") in pairs
    assert all("P003" not in (c.cluster_a, c.cluster_b) for c in candidates)
    assert candidates[0].centroid_similarity >= 0.75


async def test_merge_clusters_moves_faces_deletes_source_and_picks_sample(env):
    from myphoto.services.tagging_jobs import merge_clusters

    _root_dir, sm, root_id, _gid = env
    img1 = await _add_image(sm, root_id, "a.jpg")
    img2 = await _add_image(sm, root_id, "b.jpg")
    await _insert_face(sm, img1, _unit_vec(512, 0), cluster_id="P001")
    await _insert_face(sm, img2, _unit_vec(512, 1), cluster_id="P002")
    async with sm() as s:
        now = int(time.time())
        s.add(FaceCluster(cluster_id="P001", display_name=None,
                          sample_face_id=None, created_at=now, updated_at=now))
        s.add(FaceCluster(cluster_id="P002", display_name="张三",
                          sample_face_id=None, created_at=now, updated_at=now))
        await s.commit()

    stats = await merge_clusters(sm, "P002", "P001")
    assert stats.moved_faces == 1 and stats.carried_name == "张三"
    async with sm() as s:
        assert await s.get(FaceCluster, "P002") is None
        target = await s.get(FaceCluster, "P001")
        assert target.display_name == "张三"
        assert target.sample_face_id is not None
        leftover = (await s.execute(
            select(func.count())
            .select_from(FaceEmbedding)
            .where(FaceEmbedding.cluster_id == "P002")
        )).scalar_one()
        assert leftover == 0
        in_target = (await s.execute(
            select(func.count())
            .select_from(FaceEmbedding)
            .where(FaceEmbedding.cluster_id == "P001")
        )).scalar_one()
        assert in_target == 2


async def test_merge_clusters_rejects_same_id_and_missing_cluster(env):
    from myphoto.services.tagging_jobs import merge_clusters

    _root_dir, sm, root_id, _gid = env
    with pytest.raises(ValueError):
        await merge_clusters(sm, "P001", "P001")
    with pytest.raises(ValueError):
        await merge_clusters(sm, "P998", "P999")


# ---------- find_low_cohesion_clusters / dissolve_cluster ----------

async def test_low_cohesion_audit_detects_chain_cluster_not_tight_one(env):
    from myphoto.services.tagging_jobs import find_low_cohesion_clusters

    _root_dir, sm, root_id, _gid = env
    now = int(time.time())
    async with sm() as s:
        for cid in ("P001", "P002", "P003"):
            s.add(FaceCluster(cluster_id=cid, created_at=now, updated_at=now))
        await s.commit()

    # P001：5 张几乎相同的脸（高内聚）；P002：5 张正交单位向量（噪声链）
    tight = [_unit_vec(512, 0)] * 5
    noisy = [_unit_vec(512, k) for k in range(10, 15)]
    for k, vec in enumerate(tight):
        img = await _add_image(sm, root_id, f"tight{k}.jpg")
        await _insert_face(sm, img, vec, cluster_id="P001")
    for k, vec in enumerate(noisy):
        img = await _add_image(sm, root_id, f"noisy{k}.jpg")
        await _insert_face(sm, img, vec, cluster_id="P002")

    reports = await find_low_cohesion_clusters(sm, threshold=0.2, min_size=5)
    bad_ids = {r.cluster_id for r in reports}
    assert "P002" in bad_ids
    assert "P001" not in bad_ids
    assert all(r.pair_gt05 < 0.2 for r in reports)


async def test_low_cohesion_audit_skips_small_clusters(env):
    from myphoto.services.tagging_jobs import find_low_cohesion_clusters

    _root_dir, sm, root_id, _gid = env
    now = int(time.time())
    async with sm() as s:
        s.add(FaceCluster(cluster_id="P001", created_at=now, updated_at=now))
        await s.commit()
    for k in range(3):  # 低于 min_size=5
        img = await _add_image(sm, root_id, f"x{k}.jpg")
        await _insert_face(sm, img, _unit_vec(512, 100 + k), cluster_id="P001")
    assert await find_low_cohesion_clusters(sm, min_size=5) == []


async def test_dissolve_cluster_marks_faces_and_removes_cluster(env):
    from myphoto.services.tagging_jobs import dissolve_cluster

    _root_dir, sm, root_id, _gid = env
    img1 = await _add_image(sm, root_id, "a.jpg")
    img2 = await _add_image(sm, root_id, "b.jpg")
    await _insert_face(sm, img1, _unit_vec(512, 0), cluster_id="P001")
    await _insert_face(sm, img2, _unit_vec(512, 1), cluster_id="P001")
    async with sm() as s:
        s.add(FaceCluster(cluster_id="P001", created_at=int(time.time()),
                          updated_at=int(time.time())))
        await s.commit()

    stats = await dissolve_cluster(sm, "P001")
    assert stats.dissolved_faces == 2
    async with sm() as s:
        assert await s.get(FaceCluster, "P001") is None
        rows = (await s.execute(select(FaceEmbedding))).scalars().all()
        assert all(r.quality_status == "rejected:low_cohesion" for r in rows)
        assert all(r.cluster_id is None for r in rows)


async def test_dissolve_missing_cluster_raises(env):
    from myphoto.services.tagging_jobs import dissolve_cluster

    _root_dir, sm, _root_id, _gid = env
    with pytest.raises(ValueError):
        await dissolve_cluster(sm, "P999")


# ---------- prune_orphan_clusters ----------


async def test_prune_removes_unnamed_orphans_but_keeps_used_and_named(env):
    from myphoto.services.tagging_jobs import prune_orphan_clusters

    _root_dir, sm, root_id, _gid = env
    img = await _add_image(sm, root_id, "a.jpg")
    now = int(time.time())
    async with sm() as s:
        # P001 有 face 指向（正常簇）；P002 孤儿未命名；P003 孤儿但已命名
        s.add(FaceCluster(cluster_id="P001", created_at=now, updated_at=now))
        s.add(FaceCluster(cluster_id="P002", created_at=now, updated_at=now))
        s.add(FaceCluster(cluster_id="P003", display_name="张三",
                          created_at=now, updated_at=now))
        await s.commit()
    await _insert_face(sm, img, _unit_vec(512, 0), cluster_id="P001")

    # 默认：只删未命名孤儿 P002，保留 P001（在用）和 P003（命名）
    removed = await prune_orphan_clusters(sm)
    assert removed == ["P002"]
    async with sm() as s:
        ids = set((await s.execute(select(FaceCluster.cluster_id))).scalars().all())
    assert ids == {"P001", "P003"}

    # include_named：连命名孤儿 P003 也删，在用的 P001 仍保留
    removed = await prune_orphan_clusters(sm, include_named=True)
    assert removed == ["P003"]
    async with sm() as s:
        ids = set((await s.execute(select(FaceCluster.cluster_id))).scalars().all())
    assert ids == {"P001"}


# ---------- tag_status ----------


async def test_tag_status_counts(env):
    from myphoto.services.tagging_jobs import tag_images, tag_status

    root_dir, sm, root_id, _gallery_id = env
    _jpg(root_dir / "a.jpg")
    _jpg(root_dir / "b.jpg")
    await _add_image(sm, root_id, "a.jpg")
    await _add_image(sm, root_id, "b.jpg", tag_error="corrupt")

    rows = await tag_status(sm)
    assert len(rows) == 1
    assert rows[0]["total"] == 2
    assert rows[0]["tagged"] == 0
    assert rows[0]["failed"] == 1
    assert rows[0]["pending"] == 1  # 减 tagged 与 failed

    stats = await tag_images(sm, FakeTagger(), force=True)
    assert stats.tagged == 2  # force：两张都重打（含历史失败那张）
    rows = await tag_status(sm)
    assert rows[0]["tagged"] == 2
    assert rows[0]["failed"] == 0  # force 重打后 tag_error 清空


# ---------- scanner 挂钩 ----------


async def test_scanner_hook_tags_changed_images_not_unchanged(env):
    from myphoto.services.tagging_jobs import tag_images

    root_dir, sm, root_id, _gallery_id = env
    _jpg(root_dir / "a.jpg")

    tagger = FakeTagger()
    scanner = Scanner(sm, tagger=tagger)
    await scanner.scan_root_now(root_id)
    assert len(tagger.calls) == 1  # 只有 a.jpg 被打标

    async with sm() as s:
        img = (await s.execute(select(Image))).scalar_one()
        assert img.scene_major == "自然风光"
        assert img.tagged_sha1 == img.sha1

    # 第二次扫描：mtime+size 未变 → unchanged 分支，不重跑 tagger
    tagger.calls.clear()
    await scanner.scan_root_now(root_id)
    assert tagger.calls == []


async def test_scanner_hook_tag_failure_does_not_break_scan(env):
    root_dir, sm, root_id, _gallery_id = env
    _jpg(root_dir / "a.jpg")

    scanner = Scanner(sm, tagger=FakeTagger(fail=True))
    await scanner.scan_root_now(root_id)  # 不炸

    async with sm() as s:
        img = (await s.execute(select(Image))).scalar_one()
        assert img.tag_error == "fake boom"
        assert img.scene_major is None  # 标签没落上
        # 但图片本身入库正常
        assert img.filename == "a.jpg"


# ---------- 扫描收尾自动聚类 ----------


def _face_tagger() -> FakeTagger:
    return FakeTagger(FakeTagResult(person_count=1, image_embedding=_unit_vec(512, 1)))


async def test_scanner_scan_tail_auto_clusters_new_faces(env):
    root_dir, sm, root_id, _gallery_id = env
    _jpg(root_dir / "a.jpg")

    scanner = Scanner(sm, tagger=_face_tagger())
    await scanner.scan_root_now(root_id)

    async with sm() as s:
        face = (await s.execute(select(FaceEmbedding))).scalar_one()
        assert face.cluster_id == "P001"
        cluster = await s.get(FaceCluster, "P001")
        assert cluster is not None
        assert cluster.sample_face_id == face.id
        actions = (await s.execute(select(AuditLog.action))).scalars().all()
    assert "tag_cluster_auto" in actions

    # 第二轮扫描文件未变：没有待分配脸，聚类是空操作（不新增簇、不再写审计）
    await scanner.scan_root_now(root_id)
    async with sm() as s:
        clusters = (await s.execute(select(FaceCluster))).scalars().all()
        auto_audits = (await s.execute(
            select(AuditLog).where(AuditLog.action == "tag_cluster_auto")
        )).scalars().all()
    assert len(clusters) == 1
    assert len(auto_audits) == 1


async def test_scanner_auto_cluster_can_be_disabled(env):
    root_dir, sm, root_id, _gallery_id = env
    _jpg(root_dir / "a.jpg")

    scanner = Scanner(sm, tagger=_face_tagger(), auto_cluster=False)
    await scanner.scan_root_now(root_id)

    async with sm() as s:
        face = (await s.execute(select(FaceEmbedding))).scalar_one()
        assert face.cluster_id is None
        assert (await s.execute(select(FaceCluster))).scalars().all() == []


async def test_scanner_auto_cluster_failure_does_not_fail_scan(env, monkeypatch):
    root_dir, sm, root_id, _gallery_id = env
    _jpg(root_dir / "a.jpg")

    async def boom(*_args, **_kwargs):
        raise RuntimeError("cluster boom")

    monkeypatch.setattr("myphoto.services.tagging_jobs.cluster_faces", boom)
    scanner = Scanner(sm, tagger=_face_tagger())
    await scanner.scan_root_now(root_id)

    status = scanner.get_status(root_id)
    assert status["status"] == "idle"
    assert status["last_scan_error"] is None
    assert status["last_scan_at"] is not None

    async with sm() as s:
        img = (await s.execute(select(Image))).scalar_one()
        assert img.scene_major == "自然风光"  # 打标结果照常入库
        face = (await s.execute(select(FaceEmbedding))).scalar_one()
        assert face.cluster_id is None  # 聚类失败：脸留待下次补跑
        actions = (await s.execute(select(AuditLog.action))).scalars().all()
    assert "tag_cluster_error" in actions


# ---------- CLI ----------


def test_cli_tag_status_outputs_gallery_row(tmp_path):
    photos = tmp_path / "photos"
    _jpg(photos / "a.jpg")
    cfg = tmp_path / "config.toml"
    runner = CliRunner()
    assert runner.invoke(cli, ["--config", str(cfg), "add-gallery", "Home"]).exit_code == 0
    assert runner.invoke(cli, [
        "--config", str(cfg), "add-root", "Home", "R", str(photos.resolve()),
    ]).exit_code == 0
    assert runner.invoke(cli, ["--config", str(cfg), "rescan"]).exit_code == 0

    r = runner.invoke(cli, ["--config", str(cfg), "tag", "status"])
    assert r.exit_code == 0, r.output
    assert "Home" in r.output
    assert "total" in r.output
    # tmp config 的 models_dir 不存在 → models ready: NO
    assert "models ready" in r.output


def test_cli_tag_run_friendly_error_when_models_missing(tmp_path):
    photos = tmp_path / "photos"
    _jpg(photos / "a.jpg")
    cfg = tmp_path / "config.toml"
    runner = CliRunner()
    runner.invoke(cli, ["--config", str(cfg), "add-gallery", "Home"])
    runner.invoke(cli, ["--config", str(cfg), "add-root", "Home", "R", str(photos.resolve())])
    runner.invoke(cli, ["--config", str(cfg), "rescan"])

    r = runner.invoke(cli, ["--config", str(cfg), "tag", "run"])
    assert r.exit_code != 0
    assert "tagger 不可用" in r.output


def test_cli_tag_status_reports_backend_line(tmp_path):
    photos = tmp_path / "photos"
    _jpg(photos / "a.jpg")
    cfg = tmp_path / "config.toml"
    runner = CliRunner()
    runner.invoke(cli, ["--config", str(cfg), "add-gallery", "Home"])
    runner.invoke(cli, ["--config", str(cfg), "add-root", "Home", "R", str(photos.resolve())])
    runner.invoke(cli, ["--config", str(cfg), "rescan"])

    r = runner.invoke(cli, ["--config", str(cfg), "tag", "status"])
    assert r.exit_code == 0, r.output
    assert "inference backend" in r.output


def test_cli_tag_run_force_and_retry_failed_are_mutually_exclusive(tmp_path):
    photos = tmp_path / "photos"
    _jpg(photos / "a.jpg")
    cfg = tmp_path / "config.toml"
    runner = CliRunner()
    runner.invoke(cli, ["--config", str(cfg), "add-gallery", "Home"])
    runner.invoke(cli, ["--config", str(cfg), "add-root", "Home", "R", str(photos.resolve())])

    r = runner.invoke(cli, ["--config", str(cfg), "tag", "run", "--force", "--retry-failed"])
    assert r.exit_code != 0
    assert "retry-failed" in r.output or "互斥" in r.output


def test_cli_tag_run_zero_result_hints_retry_failed(tmp_path, monkeypatch):
    photos = tmp_path / "photos"
    _jpg(photos / "a.jpg")
    cfg = tmp_path / "config.toml"
    runner = CliRunner()
    runner.invoke(cli, ["--config", str(cfg), "add-gallery", "Home"])
    runner.invoke(cli, ["--config", str(cfg), "add-root", "Home", "R", str(photos.resolve())])
    runner.invoke(cli, ["--config", str(cfg), "rescan"])
    # 无模型文件的 tmp 环境：注入 FakeTagger 让命令走到主循环
    import myphoto.cli as cli_mod
    monkeypatch.setattr(cli_mod, "_build_tagger", lambda cfg_, cp: (FakeTagger(), None))
    # 手工把唯一图片置为历史失败
    import sqlite3
    con = sqlite3.connect(tmp_path / "app.db")
    con.execute("UPDATE images SET tag_error = 'RAW decode failed'")
    con.commit()
    con.close()

    r = runner.invoke(cli, ["--config", str(cfg), "tag", "run"])
    assert r.exit_code == 0, r.output
    assert "scanned=0" in r.output
    assert "retry-failed" in r.output


def test_cli_tag_run_reports_skip_when_no_faces_to_cluster(tmp_path, monkeypatch):
    # FakeTagger 不产出人脸：聚类阶段是空操作，CLI 必须明确说"跳过"而不是
    # 让用户误以为每次 run 都在全量重聚人脸。
    photos = tmp_path / "photos"
    _jpg(photos / "a.jpg")
    cfg = tmp_path / "config.toml"
    runner = CliRunner()
    runner.invoke(cli, ["--config", str(cfg), "add-gallery", "Home"])
    runner.invoke(cli, ["--config", str(cfg), "add-root", "Home", "R", str(photos.resolve())])
    runner.invoke(cli, ["--config", str(cfg), "rescan"])
    import myphoto.cli as cli_mod
    monkeypatch.setattr(cli_mod, "_build_tagger", lambda cfg_, cp: (FakeTagger(), None))

    r = runner.invoke(cli, ["--config", str(cfg), "tag", "run"])
    assert r.exit_code == 0, r.output
    assert "无待分配人脸" in r.output


def test_cli_tag_run_explicit_cuda_unavailable_has_hint(tmp_path, monkeypatch):
    photos = tmp_path / "photos"
    _jpg(photos / "a.jpg")
    cfg = tmp_path / "config.toml"
    cfg.write_text(
        '[app]\njwt_secret="secret-value-of-sufficient-length-xxxxx"\n'
        '[tagging]\ndevice = "cuda"\n',
        encoding="utf-8",
    )
    import onnxruntime as ort
    monkeypatch.setattr(ort, "get_available_providers", lambda: ["CPUExecutionProvider"])

    runner = CliRunner()
    runner.invoke(cli, ["--config", str(cfg), "add-gallery", "Home"])
    runner.invoke(cli, ["--config", str(cfg), "add-root", "Home", "R", str(photos.resolve())])
    runner.invoke(cli, ["--config", str(cfg), "rescan"])
    r = runner.invoke(cli, ["--config", str(cfg), "tag", "run"])
    assert r.exit_code != 0
    assert "CUDAExecutionProvider" in r.output
    assert "onnxruntime-gpu" in r.output


def test_decode_and_tag_passes_dct_floor(monkeypatch, tmp_path):
    from myphoto.services import tagging_jobs as jobs

    captured = {}

    class FakeTagger:
        def tag(self, im):
            captured["image_size"] = im.size
            return "TAGGED"

    def fake_load(path, is_raw, target_shortest_edge=None):
        captured["floor"] = target_shortest_edge
        return contextlib.nullcontext(PILImage.new("RGB", (10, 10)))

    monkeypatch.setattr(jobs, "load_pil_image", fake_load)
    p = tmp_path / "x.jpg"
    p.write_bytes(b"x")

    assert jobs._decode_and_tag(FakeTagger(), p) == "TAGGED"
    assert captured["floor"] == 1600
    assert captured["image_size"] == (10, 10)
