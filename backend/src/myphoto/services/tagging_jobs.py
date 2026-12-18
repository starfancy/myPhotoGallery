"""打标作业：DB 读写层（与 tagger.py 引擎层分离，方便单测 fake tagger）。

设计文档：docs/tags-upgrade-design.md §3、§8。
- 增量打标串行单张处理，单张失败写 tag_error 不中断（§8.4）
- 已失败图片默认跳过（--force 重试，避免 corrupt 图死循环）
- 人脸聚类增量：与已分配人脸 cosine > 0.5 归入已有簇，否则新建 Pxxx（§8.3）
"""

from __future__ import annotations

import asyncio
import json
import logging
import time
from dataclasses import dataclass, field
from pathlib import Path

import numpy as np
from sqlalchemy import bindparam, case, delete, func, or_, select, update

from myphoto.core.models import (
    FaceCluster,
    FaceEmbedding,
    Gallery,
    GalleryRoot,
    Image,
    ImageEmbedding,
)
from myphoto.imaging.formats import classify
from myphoto.imaging.decode import load_pil_image
from myphoto.imaging.preprocess import TAG_DECODE_FLOOR
from myphoto.services.tagger import FACE_MODEL_VERSION, TAG_MODEL_VERSION, TagResult

log = logging.getLogger("myphoto.tagging_jobs")

# §8.3：新脸与已有簇相似度 > 0.5 归入已有簇（簇构建阶段的阈值更宽松 0.45
# 留在原型；生产只做增量，用 0.5 保守合并）。
CLUSTER_ASSIGN_THRESHOLD = 0.5
_WRITE_BATCH = 50  # 每 N 张提交一次，与 scanner 短事务原则一致


def _report_interval(total: int) -> int:
    """进度回调间隔：约总量 5%，夹在 [10,100]。

    大库（万张）每 100 张一行不刷屏；小库（几十张）间隔 10，配合
    _should_report 的首条/末条规则，3 张这种批量也能看到中间反馈。
    """
    if total <= 1:
        return 1
    return min(100, max(10, total // 20))


def _should_report(done: int, total: int) -> bool:
    """首条（done=1）、末条（done=total）立即报；中间按自适应间隔。"""
    return done == 1 or done == total or done % _report_interval(total) == 0


@dataclass
class TagRunStats:
    total: int = 0
    tagged: int = 0
    failed: int = 0
    skipped_missing: int = 0
    # 人脸质量门剔除总数（侧脸/背面/非真人），跨图片累计
    faces_rejected: int = 0


@dataclass
class ClusterStats:
    assigned: int = 0
    new_clusters: int = 0
    # reset_and_recluster 的全量重建记账（普通增量聚类保持 0）
    reset_faces: int = 0
    deleted_clusters: int = 0


@dataclass
class ReapplyStats:
    """face-refresh --reapply-gates 的状态迁移记账。"""

    applied: bool = False
    skipped_legacy: int = 0
    newly_rejected: int = 0
    newly_accepted: int = 0
    # (old_status, new_status) → 行数
    transitions: dict[tuple[str, str], int] = field(default_factory=dict)


@dataclass
class FaceRefreshStats:
    """face-refresh 作业记账。dry-run 与 apply 唯一区别是是否落库。"""

    total: int = 0
    missing: int = 0
    failed: int = 0
    faces_before: int = 0
    faces_after: int = 0
    # quality_status → 人脸条数（ok / rejected:profile_yaw / ...）
    status_counts: dict[str, int] = field(default_factory=dict)
    applied: bool = False

    @property
    def rejected(self) -> int:
        return sum(n for s, n in self.status_counts.items() if s != "ok")


def _emb_to_bytes(emb: np.ndarray) -> bytes:
    return np.asarray(emb, dtype=np.float32).reshape(-1).tobytes()


def _bytes_to_emb(raw: bytes) -> np.ndarray:
    return np.frombuffer(raw, dtype=np.float32)


def _folder_like(folder: str) -> str:
    """文件夹前缀转义为 LIKE 模式（%/_ 转义防误命中）。"""
    prefix = folder.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_")
    return f"{prefix}/%"


def _pending_query(
    gallery_id: int | None,
    folder: str | None,
    force: bool,
    retry_failed: bool = False,
):
    """构造待打标查询（不执行；调用方在自己的 session 里跑，保证对象绑定）。

    默认模式：``tagged_at IS NULL OR tagged_sha1 != sha1``，且跳过历史失败
    （tag_error IS NOT NULL，§8.4 防 corrupt 图死循环）。
    retry_failed 模式：只选历史失败项（tag_error IS NOT NULL）。
    force 模式：范围内全部重打（调用方需保证不与 retry_failed 同用）。
    """
    q = select(Image).join(GalleryRoot, Image.root_id == GalleryRoot.id)
    if gallery_id is not None:
        q = q.where(GalleryRoot.gallery_id == gallery_id)
    if folder:
        q = q.where(Image.relative_path.like(_folder_like(folder), escape="\\"))
    if retry_failed:
        q = q.where(Image.tag_error.is_not(None))
    elif not force:
        q = q.where(
            or_(Image.tagged_at.is_(None), Image.tagged_sha1 != Image.sha1),
            Image.tag_error.is_(None),
        )
    return q


async def count_failed(
    sm,
    gallery_id: int | None = None,
    folder: str | None = None,
) -> int:
    """统计范围内历史失败（tag_error 非空）图片数，供零结果提示。"""
    q = (
        select(func.count())
        .select_from(Image)
        .join(GalleryRoot, Image.root_id == GalleryRoot.id)
    )
    if gallery_id is not None:
        q = q.where(GalleryRoot.gallery_id == gallery_id)
    if folder:
        q = q.where(Image.relative_path.like(_folder_like(folder), escape="\\"))
    q = q.where(Image.tag_error.is_not(None))
    async with sm() as s:
        return int((await s.execute(q)).scalar_one())


def _decode_and_tag(tagger, path: Path) -> TagResult:
    # 统一解码：RAW（.orf 等）走 rawpy，普通图 PIL+EXIF 转正，与缩略图同入口。
    # 大图 JPEG 在解码阶段即 DCT 1/2 降采样（最短边地板 1600px），
    # 后续 letterbox / BGR 转换全部在小图上进行。
    with load_pil_image(
        path,
        is_raw=classify(path.name) == "raw",
        target_shortest_edge=TAG_DECODE_FLOOR,
    ) as im:
        return tagger.tag(im)


async def tag_images(
    sm,
    tagger,
    *,
    gallery_id: int | None = None,
    folder: str | None = None,
    force: bool = False,
    retry_failed: bool = False,
    progress_cb=None,
) -> TagRunStats:
    """逐张打标主循环。tagger 为 None 时抛 RuntimeError（调用方应先检查）。

    整个循环用同一个 session（每 _WRITE_BATCH 张提交一次）——ORM 对象必须
    绑定在写 session 上，否则 detached 修改不会落库。长任务持有一个
    WAL 连接，对读无影响。
    """
    if tagger is None:
        raise RuntimeError("tagger 不可用（模型未就位）")

    now = int(time.time())
    stats = TagRunStats()
    dirty = 0

    async with sm() as s:
        images = (
            await s.execute(_pending_query(gallery_id, folder, force, retry_failed))
        ).scalars().all()
        stats.total = len(images)
        roots = {
            r.id: r.absolute_path
            for r in (await s.execute(select(GalleryRoot))).scalars().all()
        }

        for idx, image in enumerate(images):
            abs_root = roots.get(image.root_id)
            path = Path(abs_root) / image.relative_path if abs_root else None
            if path is None or not path.exists():
                image.tag_error = "file missing"[:500]
                stats.skipped_missing += 1
            else:
                try:
                    result = await asyncio.to_thread(_decode_and_tag, tagger, path)
                except Exception as exc:
                    log.warning("tag failed for %s: %s", path, exc)
                    image.tag_error = str(exc)[:500]
                    stats.failed += 1
                else:
                    image.scene_major = result.scene_major
                    image.scene_minor = result.scene_minor
                    image.scene_conf = result.scene_conf
                    image.person_count = result.person_count
                    image.tagged_at = now
                    image.tag_model_version = TAG_MODEL_VERSION
                    image.tagged_sha1 = image.sha1
                    image.tag_error = None
                    await _persist_embeddings(s, image.id, result, now)
                    stats.tagged += 1
                    stats.faces_rejected += sum(
                        1 for f in result.faces if not f.accepted
                    )

            dirty += 1
            if dirty >= _WRITE_BATCH:
                await s.commit()
                dirty = 0
            if progress_cb is not None and _should_report(idx + 1, stats.total):
                await progress_cb(idx + 1, stats.total, image.relative_path)
        await s.commit()

    return stats


async def _persist_embeddings(s, image_id: int, result: TagResult, now: int) -> None:
    """upsert image_embeddings；face_embeddings 先清后插（force 重打场景）。"""
    existing = await s.get(ImageEmbedding, image_id)
    if existing is None:
        s.add(ImageEmbedding(
            image_id=image_id,
            embedding=_emb_to_bytes(result.image_embedding),
            model_version=TAG_MODEL_VERSION,
            created_at=now,
        ))
    else:
        existing.embedding = _emb_to_bytes(result.image_embedding)
        existing.model_version = TAG_MODEL_VERSION

    await _persist_faces_only(s, image_id, result, now)


async def _persist_faces_only(s, image_id: int, result: TagResult, now: int) -> None:
    """只替换 face_embeddings 行（face-refresh 用，不碰图像向量与场景标签）。"""
    await s.execute(
        delete(FaceEmbedding).where(FaceEmbedding.image_id == image_id)
    )
    for face_index, face in enumerate(result.faces):
        s.add(FaceEmbedding(
            image_id=image_id,
            face_index=face_index,
            bbox=str(list(face.bbox)),
            embedding=_emb_to_bytes(face.embedding),
            confidence=face.confidence,
            cluster_id=None,
            landmarks=(
                json.dumps(list(face.landmarks))
                if face.landmarks is not None else None
            ),
            clip_margin=face.clip_margin,
            # 新管线产出的行必带状态；默认值 "ok" 仅为兼容 legacy 迁移行
            quality_status=face.quality_status,
            model_version=FACE_MODEL_VERSION,
            created_at=now,
        ))


async def count_unassigned_faces(sm) -> int:
    """统计待聚类的合格人脸数（cluster_id IS NULL 且 quality_status='ok'）。

    扫描收尾用它决定是否值得跑一次增量聚类；同一个条件也覆盖历史遗留的
    未聚人脸（旧版本只打标不聚类），下次扫描会自动补上。
    """
    async with sm() as s:
        return int((await s.execute(
            select(func.count())
            .select_from(FaceEmbedding)
            .where(FaceEmbedding.cluster_id.is_(None))
            .where(FaceEmbedding.quality_status == "ok")
        )).scalar_one() or 0)


async def cluster_faces(sm, progress_cb=None) -> ClusterStats:
    """增量人脸聚类：只处理 cluster_id IS NULL 的人脸。

    - 与任一已分配人脸 cosine > 0.5 → 归入该人脸的簇（不建新 ID，§8.3）
    - 否则新建簇 Pxxx（编号取现有最大 +1）
    """
    stats = ClusterStats()
    now = int(time.time())

    async with sm() as s:
        # 质量门剔除行（quality_status != 'ok'）永不参与聚类，cluster_id 恒 NULL。
        assigned_rows = (await s.execute(
            select(FaceEmbedding.id, FaceEmbedding.cluster_id, FaceEmbedding.embedding)
            .where(FaceEmbedding.cluster_id.is_not(None))
            .where(FaceEmbedding.quality_status == "ok")
        )).all()
        unassigned = (await s.execute(
            select(FaceEmbedding)
            .where(FaceEmbedding.cluster_id.is_(None))
            .where(FaceEmbedding.quality_status == "ok")
            .order_by(FaceEmbedding.id)
        )).scalars().all()
        if not unassigned:
            return stats

        max_n = 0
        existing_clusters = (await s.execute(select(FaceCluster))).scalars().all()
        for c in existing_clusters:
            if c.cluster_id.startswith("P"):
                try:
                    max_n = max(max_n, int(c.cluster_id[1:]))
                except ValueError:
                    pass
        for _rid, cid, _emb in assigned_rows:
            if cid.startswith("P"):
                try:
                    max_n = max(max_n, int(cid[1:]))
                except ValueError:
                    pass

        # 已分配矩阵：按最终容量（种子 + 全部待分配）一次性预分配，循环里只
        # 做视图切片与原地写入。旧实现每轮 np.stack 全量拷贝，N 张未分配脸
        # 是 O(N²) 次拷贝（实测 8000 脸贪心循环 ~47s），预分配后只剩 O(N)
        # 次矩阵乘；贪心选择的判定顺序与结果与旧实现完全一致。
        seed_embs: list[np.ndarray] = [
            _bytes_to_emb(raw) for _rid, _cid, raw in assigned_rows
        ]
        assigned_cluster_ids: list[str] = [cid for _rid, cid, _raw in assigned_rows]
        n_seed = len(seed_embs)
        emb_dim = _bytes_to_emb(unassigned[0].embedding).shape[0]
        matrix = np.empty((n_seed + len(unassigned), emb_dim), dtype=np.float32)
        for i, e in enumerate(seed_embs):
            matrix[i] = e

        to_update: list[tuple[str, int]] = []  # (cluster_id, face_id)
        new_clusters: dict[str, list[int]] = {}

        for idx, face in enumerate(unassigned):
            emb = _bytes_to_emb(face.embedding)
            chosen: str | None = None
            active = matrix[: n_seed + idx]
            if active.shape[0]:
                sims = active @ emb
                best = int(sims.argmax())
                if sims[best] > CLUSTER_ASSIGN_THRESHOLD:
                    chosen = assigned_cluster_ids[best]
            if chosen is None:
                max_n += 1
                chosen = f"P{max_n:03d}"
                new_clusters.setdefault(chosen, []).append(face.id)
                stats.new_clusters += 1
            to_update.append((chosen, face.id))
            matrix[n_seed + idx] = emb
            assigned_cluster_ids.append(chosen)
            stats.assigned += 1
            if progress_cb is not None and _should_report(idx + 1, len(unassigned)):
                await progress_cb(idx + 1, len(unassigned), chosen)

        # 批量 UPDATE：逐条 aiosqlite 往返在万行规模要数秒（实测 7000 行
        # 2.4s），Core executemany 分批把 N 次往返压成 N/_WRITE_BATCH 次
        # （同量 0.03s）。bindparam 名避开列名 id（SQLAlchemy 保留名）。
        face_tbl = FaceEmbedding.__table__
        bulk_update = (
            update(face_tbl)
            .where(face_tbl.c.id == bindparam("b_face_id"))
            .values(cluster_id=bindparam("cluster_id"))
        )
        for i in range(0, len(to_update), _WRITE_BATCH):
            chunk = [
                {"b_face_id": face_id, "cluster_id": cluster_id}
                for cluster_id, face_id in to_update[i:i + _WRITE_BATCH]
            ]
            await s.execute(bulk_update, chunk)
        for cluster_id, face_ids in new_clusters.items():
            s.add(FaceCluster(
                cluster_id=cluster_id,
                display_name=None,
                sample_face_id=face_ids[0],
                created_at=now,
                updated_at=now,
            ))
        await s.commit()

    return stats


async def refresh_faces(
    sm,
    tagger,
    *,
    gallery_id: int | None = None,
    folder: str | None = None,
    apply: bool = False,
    limit: int | None = None,
    progress_cb=None,
) -> FaceRefreshStats:
    """对现有人脸图片重跑带质量门的人脸管线（v2）。

    只替换 face_embeddings：CLIP 图像向量、场景标签、tagged_at 全部不动。
    dry-run（apply=False）照样跑完整推理以给出逐状态统计，但绝不写库；
    apply=True 时分批提交。被拒人脸行仍落库（quality_status=rejected:*），
    cluster_id 恒 NULL，由后续 reset_and_recluster / cluster_faces 忽略。
    """
    if tagger is None:
        raise RuntimeError("tagger 不可用（模型未就位）")
    stats = FaceRefreshStats(applied=apply)
    now = int(time.time())
    dirty = 0

    async with sm() as s:
        q = (
            select(Image)
            .join(FaceEmbedding, FaceEmbedding.image_id == Image.id)
            .join(GalleryRoot, Image.root_id == GalleryRoot.id)
            .distinct()
        )
        if gallery_id is not None:
            q = q.where(GalleryRoot.gallery_id == gallery_id)
        if folder:
            q = q.where(Image.relative_path.like(_folder_like(folder), escape="\\"))
        images = (await s.execute(q)).scalars().all()
        if limit is not None:
            images = images[:limit]
        stats.total = len(images)
        stats.faces_before = int((await s.execute(
            select(func.count()).select_from(FaceEmbedding)
        )).scalar_one())
        roots = {
            r.id: r.absolute_path
            for r in (await s.execute(select(GalleryRoot))).scalars().all()
        }

        for idx, image in enumerate(images):
            abs_root = roots.get(image.root_id)
            path = Path(abs_root) / image.relative_path if abs_root else None
            if path is None or not path.exists():
                stats.missing += 1
                continue
            try:
                result = await asyncio.to_thread(_decode_and_tag, tagger, path)
            except Exception as exc:
                log.warning("face refresh failed for %s: %s", path, exc)
                stats.failed += 1
                continue
            stats.faces_after += len(result.faces)
            for f in result.faces:
                stats.status_counts[f.quality_status] = (
                    stats.status_counts.get(f.quality_status, 0) + 1
                )
            if apply:
                await _persist_faces_only(s, image.id, result, now)
                dirty += 1
                if dirty >= _WRITE_BATCH:
                    await s.commit()
                    dirty = 0
            if progress_cb is not None and _should_report(idx + 1, stats.total):
                await progress_cb(idx + 1, stats.total, image.relative_path)
        if apply:
            await s.commit()
    return stats


async def reapply_quality_gates(
    sm,
    *,
    apply: bool = False,
    progress_cb=None,
) -> "ReapplyStats":
    """用当前质量门规则对已存 v2 人脸行重判状态（不加载任何模型）。

    依赖 v2 行已落库的 landmarks/bbox/confidence/clip_margin：几何度量在
    归一化坐标空间重算（尺度无关，与推理期逐位等价），语义结论直接复用
    clip_margin。用于新增门控规则（如规则 B 超小弱检测）后免重跑全库推理。
    legacy 行（无 landmarks）跳过并计数，那些需要 face-refresh 重打。
    """
    from myphoto.services.face_quality import compute_pose_metrics, decide_quality_status
    from myphoto.services.tagger import FACE_CLIP_MARGIN_MIN, FACE_POSE_MAX_YAW

    stats = ReapplyStats(applied=apply)
    async with sm() as s:
        rows = (await s.execute(
            select(FaceEmbedding).order_by(FaceEmbedding.id)
        )).scalars().all()
        updates: list[tuple[int, str]] = []  # (face_id, new_status)
        for idx, face in enumerate(rows):
            if not face.landmarks or not face.bbox:
                stats.skipped_legacy += 1
                continue
            bbox = json.loads(face.bbox)
            kps = np.asarray(json.loads(face.landmarks), dtype=np.float64).reshape(5, 2)
            # 归一化空间：image_size=(1,1)，bbox 本身即 [0,1] 分数
            metrics = compute_pose_metrics(
                kps, tuple(float(v) for v in bbox), (1, 1),
            )
            new_status = decide_quality_status(
                metrics,
                float(face.confidence),
                face.clip_margin,
                max_yaw=FACE_POSE_MAX_YAW,
                clip_margin_min=FACE_CLIP_MARGIN_MIN,
            )
            key = (face.quality_status, new_status)
            stats.transitions[key] = stats.transitions.get(key, 0) + 1
            # 只对当前 ok 行加严：本路径是"新增门控规则后的存量迁移"，历史
            # 拒绝行基于推理期完整像素数据判定，归一化重算只是等价近似，其
            # 边界翻转（浮点误差）不应把旧拒绝行放回聚类，拒绝原因互转也无
            # 实际意义，一律保留原结论。
            if face.quality_status == "ok" and new_status != "ok":
                updates.append((face.id, new_status))
                stats.newly_rejected += 1
            if progress_cb is not None and _should_report(idx + 1, len(rows)):
                await progress_cb(idx + 1, len(rows), None)

        if apply:
            face_tbl = FaceEmbedding.__table__
            bulk_status = (
                update(face_tbl)
                .where(face_tbl.c.id == bindparam("b_face_id"))
                .values(quality_status=bindparam("new_status"))
            )
            for i in range(0, len(updates), _WRITE_BATCH):
                chunk = [
                    {"b_face_id": fid, "new_status": status}
                    for fid, status in updates[i:i + _WRITE_BATCH]
                ]
                await s.execute(bulk_status, chunk)
            # 新拒行必须脱离任何簇（变 ok 的行保持 NULL，等聚类重新分配）
            rejected_ids = [fid for fid, st in updates if st != "ok"]
            for i in range(0, len(rejected_ids), 900):
                await s.execute(
                    update(face_tbl)
                    .where(face_tbl.c.id.in_(rejected_ids[i:i + 900]))
                    .values(cluster_id=None)
                )
            await s.commit()
    return stats


@dataclass
class MergeStats:
    source_id: str
    target_id: str
    moved_faces: int = 0
    carried_name: str | None = None
    new_sample_face_id: int | None = None


@dataclass
class MergeCandidate:
    cluster_a: str
    cluster_b: str
    centroid_similarity: float
    size_a: int
    size_b: int


async def find_merge_candidates(
    sm,
    *,
    threshold: float = 0.75,
    limit: int = 50,
) -> list[MergeCandidate]:
    """按簇质心 cosine 找疑似同一人的分裂簇（只读，不自动合并）。

    全库校准（2026-12，4635 簇）：最近邻质心 sim 中位数 0.378、P99=0.634，
    超过 0.75 的簇对仅 5 个，阈值取 0.75 是高精度区间。设计文档 §8.3 规定
    合并不自动执行，本函数只产出候选，由人工在 CLI/UI 确认。
    """
    async with sm() as s:
        rows = (await s.execute(
            select(FaceEmbedding.cluster_id, FaceEmbedding.embedding)
            .where(FaceEmbedding.quality_status == "ok")
            .where(FaceEmbedding.cluster_id.is_not(None))
        )).all()
    groups: dict[str, list[np.ndarray]] = {}
    for cid, raw in rows:
        groups.setdefault(cid, []).append(_bytes_to_emb(raw))
    cids = sorted(groups, key=lambda c: int(c[1:]) if c[1:].isdigit() else 0)
    if len(cids) < 2:
        return []
    centroids = np.stack([
        v / np.linalg.norm(v)
        for v in (np.sum(np.stack(groups[c]), axis=0) for c in cids)
    ])
    sim = centroids @ centroids.T
    np.fill_diagonal(sim, -1.0)
    pairs: list[MergeCandidate] = []
    seen: set[tuple[str, str]] = set()
    for i, j in np.argwhere(sim >= threshold):
        i, j = int(i), int(j)
        key = (min(i, j), max(i, j))
        if key in seen:
            continue
        seen.add(key)
        pairs.append(MergeCandidate(
            cids[key[0]], cids[key[1]], float(sim[i, j]),
            len(groups[cids[key[0]]]), len(groups[cids[key[1]]]),
        ))
    pairs.sort(key=lambda c: c.centroid_similarity, reverse=True)
    return pairs[:limit]


@dataclass
class CohesionReport:
    cluster_id: str
    size: int
    pair_gt05: float
    pair_median: float
    low_conf_ratio: float


async def find_low_cohesion_clusters(
    sm,
    *,
    threshold: float = 0.2,
    min_size: int = 5,
) -> list[CohesionReport]:
    """找出链式聚合形成的低内聚垃圾簇（只读）。

    指标 pair_gt05 = 簇内成员对 cosine>0.5（聚类阈值）的比例。正常真人簇
    该值接近 1；垃圾簇由噪声 embedding 经偶然碰撞串成单条连通链，典型值
    <0.15。全库校准（2026-12）：<0.2 与下一档 0.27 间有自然断层，仅 4 簇
    222 张脸（占 ok 脸 1.9%）。单脸/小簇没有内聚统计意义，min_size 以下跳过。
    """
    async with sm() as s:
        rows = (await s.execute(
            select(FaceEmbedding.cluster_id, FaceEmbedding.embedding, FaceEmbedding.confidence)
            .where(FaceEmbedding.quality_status == "ok")
            .where(FaceEmbedding.cluster_id.is_not(None))
        )).all()
    groups: dict[str, list[tuple[np.ndarray, float]]] = {}
    for cid, raw, conf in rows:
        groups.setdefault(cid, []).append((_bytes_to_emb(raw), conf))

    reports: list[CohesionReport] = []
    for cid, items in groups.items():
        n = len(items)
        if n < min_size:
            continue
        mat = np.stack([it[0] for it in items])
        sims = mat @ mat.T
        iu = np.triu_indices(n, 1)
        pair = sims[iu]
        pair_gt05 = float((pair > CLUSTER_ASSIGN_THRESHOLD).mean())
        if pair_gt05 < threshold:
            reports.append(CohesionReport(
                cluster_id=cid, size=n, pair_gt05=pair_gt05,
                pair_median=float(np.median(pair)),
                low_conf_ratio=float(np.mean([it[1] < 0.6 for it in items])),
            ))
    reports.sort(key=lambda r: r.pair_gt05)
    return reports


@dataclass
class DissolveStats:
    cluster_id: str
    dissolved_faces: int


async def dissolve_cluster(sm, cluster_id: str) -> DissolveStats:
    """解散低内聚簇：成员标记 rejected:low_cohesion、脱离簇、删除簇行。

    显式人工操作（与 merge 同级）。这些脸的 embedding 经簇级统计证明无法
    稳定归属任何身份；标记后永不参与聚类（cluster_faces 只认 ok），但
    原始检测与向量留库可审计，未来调阈可用 reapply-gates 恢复。
    """
    stats = DissolveStats(cluster_id=cluster_id, dissolved_faces=0)
    async with sm() as s:
        cluster = await s.get(FaceCluster, cluster_id)
        if cluster is None:
            raise ValueError(f"簇不存在：{cluster_id}")
        members = (await s.execute(
            select(FaceEmbedding)
            .where(FaceEmbedding.cluster_id == cluster_id)
            .where(FaceEmbedding.quality_status == "ok")
        )).scalars().all()
        if not members:
            raise ValueError(f"簇 {cluster_id} 没有合格人脸，无法解散")
        for face in members:
            face.quality_status = "rejected:low_cohesion"
            face.cluster_id = None
        stats.dissolved_faces = len(members)
        await s.delete(cluster)
        await s.commit()
    return stats


async def merge_clusters(sm, source_id: str, target_id: str) -> MergeStats:
    """把 source 簇的全部合格人脸并入 target，删除 source 簇行。

    显式人工操作（设计 §8.3：禁止自动合并）。target 的簇 ID 保留；若 target
    未命名而 source 有命名，名字随人脸带过去；合并后重选代表脸（最高置信）。
    """
    if source_id == target_id:
        raise ValueError("源簇与目标簇不能相同")
    stats = MergeStats(source_id=source_id, target_id=target_id)
    now = int(time.time())
    async with sm() as s:
        source = await s.get(FaceCluster, source_id)
        target = await s.get(FaceCluster, target_id)
        if source is None or target is None:
            raise ValueError(
                f"簇不存在：source={source_id}({source is not None}) "
                f"target={target_id}({target is not None})"
            )
        moved = int((await s.execute(
            select(func.count())
            .select_from(FaceEmbedding)
            .where(FaceEmbedding.cluster_id == source_id)
            .where(FaceEmbedding.quality_status == "ok")
        )).scalar_one())
        if moved == 0:
            raise ValueError(f"源簇 {source_id} 没有合格人脸，无法合并")

        if not target.display_name and source.display_name:
            target.display_name = source.display_name
            stats.carried_name = source.display_name
        target.updated_at = now

        await s.execute(
            update(FaceEmbedding)
            .where(FaceEmbedding.cluster_id == source_id)
            .values(cluster_id=target_id)
        )
        # 合并后代表脸：目标簇内置信度最高的合格脸（确定性，避免悬空 sample id）
        best = (await s.execute(
            select(FaceEmbedding.id)
            .where(FaceEmbedding.cluster_id == target_id)
            .where(FaceEmbedding.quality_status == "ok")
            .order_by(FaceEmbedding.confidence.desc(), FaceEmbedding.id.asc())
            .limit(1)
        )).scalar_one()
        target.sample_face_id = best
        stats.new_sample_face_id = best
        await s.delete(source)
        await s.commit()
    stats.moved_faces = moved
    return stats


async def reset_and_recluster(sm, progress_cb=None) -> ClusterStats:
    """全量重建人物簇：清空全部簇分配与簇表后，对合格人脸重新聚类。

    破坏性操作——调用方必须先完成数据库备份并取得用户确认。质量门剔除行
    （quality_status != 'ok'）不参与，cluster_id 保持 NULL。
    """
    async with sm() as s:
        reset_faces = int((await s.execute(
            select(func.count())
            .select_from(FaceEmbedding)
            .where(FaceEmbedding.quality_status == "ok")
        )).scalar_one())
        deleted_clusters = int((await s.execute(
            select(func.count()).select_from(FaceCluster)
        )).scalar_one())
        await s.execute(update(FaceEmbedding).values(cluster_id=None))
        await s.execute(delete(FaceCluster))
        await s.commit()

    stats = await cluster_faces(sm, progress_cb=progress_cb)
    stats.reset_faces = reset_faces
    stats.deleted_clusters = deleted_clusters
    return stats


async def relabel(sm, tagger, progress_cb=None) -> int:
    """基于已有 image_embeddings 重算场景标签（不跑视觉模型）。"""
    if tagger is None:
        raise RuntimeError("tagger 不可用（模型未就位）")
    updated = 0
    async with sm() as s:
        rows = (await s.execute(
            select(ImageEmbedding.image_id, ImageEmbedding.embedding, Image)
            .join(Image, Image.id == ImageEmbedding.image_id)
        )).all()
        for idx, (image_id, raw, image) in enumerate(rows):
            try:
                major, minor, conf = tagger.classify_embedding(_bytes_to_emb(raw))
            except Exception as exc:
                log.warning("relabel failed for image %s: %s", image_id, exc)
                continue
            image.scene_major = major
            image.scene_minor = minor
            image.scene_conf = conf
            # 标签策略随版本戳演进（如 v6 闭集弃权）：relabel 产出的行盖当前戳，
            # 与 tag run 新打行保持同一语义版本；embedding 本身不重算，不动其行。
            image.tag_model_version = TAG_MODEL_VERSION
            updated += 1
            if progress_cb is not None and _should_report(idx + 1, len(rows)):
                await progress_cb(idx + 1, len(rows), None)
        await s.commit()
    return updated


async def prune_orphan_clusters(sm, *, include_named: bool = False) -> list[str]:
    """删除无任何 face_embedding 指向的孤儿簇（force 重打后的残留）。

    默认保留已命名的孤儿簇（命名是用户显式劳动，删除前需 --include-named
    显式确认）。返回被删除的 cluster_id 列表。
    """
    async with sm() as s:
        used_ids = set((await s.execute(
            select(FaceEmbedding.cluster_id)
            .where(FaceEmbedding.cluster_id.is_not(None))
            .distinct()
        )).scalars().all())
        clusters = (await s.execute(select(FaceCluster))).scalars().all()
        orphans = [
            c for c in clusters
            if c.cluster_id not in used_ids
            and (include_named or c.display_name is None)
        ]
        removed = [c.cluster_id for c in orphans]
        for c in orphans:
            await s.delete(c)
        await s.commit()
        return removed


async def tag_status(sm) -> list[dict]:
    """每图库打标状态：total / tagged / failed / pending。"""
    tagged_cnt = func.sum(case((Image.tagged_at.is_not(None), 1), else_=0))
    failed_cnt = func.sum(case((Image.tag_error.is_not(None), 1), else_=0))
    async with sm() as s:
        rows = (await s.execute(
            select(
                Gallery.name,
                func.count(Image.id),
                tagged_cnt,
                failed_cnt,
            )
            .join(GalleryRoot, Image.root_id == GalleryRoot.id)
            .join(Gallery, Gallery.id == GalleryRoot.gallery_id)
            .group_by(Gallery.name)
        )).all()
    return [
        {
            "gallery": name,
            "total": int(total),
            "tagged": int(tagged or 0),
            "failed": int(failed or 0),
            "pending": int(total or 0) - int(tagged or 0) - int(failed or 0),
        }
        for name, total, tagged, failed in rows
    ]
