from __future__ import annotations

from sqlalchemy import Float, ForeignKey, Index, Integer, LargeBinary, String, UniqueConstraint
from sqlalchemy.orm import DeclarativeBase, Mapped, mapped_column


class Base(DeclarativeBase):
    pass


class User(Base):
    __tablename__ = "users"
    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    username: Mapped[str] = mapped_column(String, unique=True, nullable=False)
    password_hash: Mapped[str] = mapped_column(String, nullable=False)
    role: Mapped[str] = mapped_column(String, nullable=False)  # admin|viewer
    access_scope: Mapped[str] = mapped_column(String, nullable=False, default="lan_only")
    enabled: Mapped[int] = mapped_column(Integer, nullable=False, default=1)
    created_at: Mapped[int] = mapped_column(Integer, nullable=False)
    last_login_at: Mapped[int | None] = mapped_column(Integer, nullable=True)


class Gallery(Base):
    __tablename__ = "galleries"
    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    name: Mapped[str] = mapped_column(String, unique=True, nullable=False)
    description: Mapped[str | None] = mapped_column(String, nullable=True)
    created_at: Mapped[int] = mapped_column(Integer, nullable=False)


class GalleryRoot(Base):
    __tablename__ = "gallery_roots"
    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    gallery_id: Mapped[int] = mapped_column(ForeignKey("galleries.id", ondelete="CASCADE"), nullable=False)
    label: Mapped[str] = mapped_column(String, nullable=False)
    absolute_path: Mapped[str] = mapped_column(String, nullable=False)
    enabled: Mapped[int] = mapped_column(Integer, nullable=False, default=1)
    last_scan_at: Mapped[int | None] = mapped_column(Integer, nullable=True)
    last_scan_status: Mapped[str | None] = mapped_column(String, nullable=True)
    last_scan_error: Mapped[str | None] = mapped_column(String, nullable=True)
    __table_args__ = (
        UniqueConstraint("gallery_id", "absolute_path", name="uq_root_path_per_gallery"),
    )


class Folder(Base):
    __tablename__ = "folders"
    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    root_id: Mapped[int] = mapped_column(ForeignKey("gallery_roots.id", ondelete="CASCADE"), nullable=False)
    relative_path: Mapped[str] = mapped_column(String, nullable=False)  # "" for root itself
    parent_id: Mapped[int | None] = mapped_column(ForeignKey("folders.id", ondelete="CASCADE"), nullable=True)
    name: Mapped[str] = mapped_column(String, nullable=False, default="")
    image_count: Mapped[int] = mapped_column(Integer, nullable=False, default=0)
    descendant_count: Mapped[int] = mapped_column(Integer, nullable=False, default=0)
    __table_args__ = (
        UniqueConstraint("root_id", "relative_path", name="uq_folder_path_per_root"),
        Index("ix_folder_root_parent", "root_id", "parent_id"),
    )


class Image(Base):
    __tablename__ = "images"
    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    root_id: Mapped[int] = mapped_column(ForeignKey("gallery_roots.id", ondelete="CASCADE"), nullable=False)
    folder_id: Mapped[int] = mapped_column(ForeignKey("folders.id", ondelete="CASCADE"), nullable=False)
    relative_path: Mapped[str] = mapped_column(String, nullable=False)
    filename: Mapped[str] = mapped_column(String, nullable=False)
    ext: Mapped[str] = mapped_column(String, nullable=False)
    size_bytes: Mapped[int] = mapped_column(Integer, nullable=False)
    width: Mapped[int | None] = mapped_column(Integer, nullable=True)
    height: Mapped[int | None] = mapped_column(Integer, nullable=True)
    sha1: Mapped[str] = mapped_column(String, nullable=False)
    mtime: Mapped[int] = mapped_column(Integer, nullable=False)
    taken_at: Mapped[int | None] = mapped_column(Integer, nullable=True)
    is_raw: Mapped[int] = mapped_column(Integer, nullable=False, default=0)
    indexed_at: Mapped[int] = mapped_column(Integer, nullable=False)
    exif_json: Mapped[str | None] = mapped_column(String, nullable=True)
    # --- 智能标签（tags upgrade Phase 1，全部可空：NULL = 未打标）---
    scene_major: Mapped[str | None] = mapped_column(String, nullable=True)   # 一级分类，如 "自然风光"
    scene_minor: Mapped[str | None] = mapped_column(String, nullable=True)    # 二级分类，如 "海滩海岸"
    scene_conf: Mapped[float | None] = mapped_column(Float, nullable=True)     # 二级得分（cosine）
    person_count: Mapped[int | None] = mapped_column(Integer, nullable=True)  # YOLO 检测到的人数
    tagged_at: Mapped[int | None] = mapped_column(Integer, nullable=True)       # 打标时间戳；NULL = 未打标
    tag_model_version: Mapped[str | None] = mapped_column(String, nullable=True)
    tagged_sha1: Mapped[str | None] = mapped_column(String, nullable=True)     # 打标时的 sha1；不一致强制重打
    tag_error: Mapped[str | None] = mapped_column(String, nullable=True)      # NULL = 成功；非空 = 失败原因
    __table_args__ = (
        UniqueConstraint("root_id", "relative_path", name="uq_image_path_per_root"),
        Index("ix_image_folder_filename", "folder_id", "filename"),
        Index("ix_image_folder_taken", "folder_id", "taken_at"),
        Index("ix_image_taken_at", "taken_at"),
        Index("ix_image_sha1", "sha1"),
    )


class ImageEmbedding(Base):
    """CLIP 图像向量（调提示词时不用重跑视觉模型，relabel 直接重算）。"""

    __tablename__ = "image_embeddings"
    image_id: Mapped[int] = mapped_column(
        ForeignKey("images.id", ondelete="CASCADE"), primary_key=True,
    )
    embedding: Mapped[bytes] = mapped_column(LargeBinary, nullable=False)  # 512 维 float32，约 2KB
    model_version: Mapped[str] = mapped_column(String, nullable=False)
    created_at: Mapped[int] = mapped_column(Integer, nullable=False)


class FaceEmbedding(Base):
    """人脸向量（聚类增量需要）。cluster_id NULL = 尚未分配簇。"""

    __tablename__ = "face_embeddings"
    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    image_id: Mapped[int] = mapped_column(
        ForeignKey("images.id", ondelete="CASCADE"), nullable=False,
    )
    face_index: Mapped[int] = mapped_column(Integer, nullable=False)  # 同图多脸时的序号
    # "[x1,y1,x2,y2]"：v3+（image.tag_model_version == TAG_MODEL_VERSION）为
    # [0,1] 归一化分数；legacy 行为全分辨率像素坐标。cover 路由按图片戳解释。
    bbox: Mapped[str | None] = mapped_column(String, nullable=True)
    embedding: Mapped[bytes] = mapped_column(LargeBinary, nullable=False)
    confidence: Mapped[float] = mapped_column(Float, nullable=False)
    cluster_id: Mapped[str | None] = mapped_column(String, nullable=True)  # "P001"，未分配时 NULL
    # --- v2 人脸质量门（侧脸/背面/非真人脸剔除，详见 face_quality.py）---
    # 5 关键点归一化 JSON "[[x,y],×5]"，与 bbox 同一套分数坐标约定；legacy 行 NULL。
    landmarks: Mapped[str | None] = mapped_column(String, nullable=True)
    # 真人 − 非真人 CLIP prompt 的 cosine margin；NULL = 未跑语义门。
    clip_margin: Mapped[float | None] = mapped_column(Float, nullable=True)
    # "ok" 可参与聚类；"rejected:<reason>" 被门控剔除，cluster_id 恒 NULL。
    # 迁移 DDL 带 DEFAULT 'ok'，legacy 行自动视为合格。
    quality_status: Mapped[str] = mapped_column(
        String, nullable=False, default="ok", server_default="ok",
    )
    model_version: Mapped[str] = mapped_column(String, nullable=False)
    created_at: Mapped[int] = mapped_column(Integer, nullable=False)
    __table_args__ = (
        Index("idx_face_emb_cluster", "cluster_id"),
        Index("idx_face_emb_image", "image_id"),
    )


class FaceCluster(Base):
    """人物簇（用户可命名）。cluster_id 稳定，重聚类不复用新 ID（设计 §8.3）。"""

    __tablename__ = "face_clusters"
    cluster_id: Mapped[str] = mapped_column(String, primary_key=True)  # "P001"
    display_name: Mapped[str | None] = mapped_column(String, nullable=True)  # 用户命名；NULL = 未命名
    sample_face_id: Mapped[int | None] = mapped_column(Integer, nullable=True)  # 代表性人脸
    created_at: Mapped[int] = mapped_column(Integer, nullable=False)
    updated_at: Mapped[int] = mapped_column(Integer, nullable=False)


class AuditLog(Base):
    __tablename__ = "audit_log"
    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    ts: Mapped[int] = mapped_column(Integer, nullable=False)
    actor_user_id: Mapped[int | None] = mapped_column(Integer, nullable=True)
    actor_ip: Mapped[str] = mapped_column(String, nullable=False)
    action: Mapped[str] = mapped_column(String, nullable=False)
    target: Mapped[str | None] = mapped_column(String, nullable=True)
    detail: Mapped[str | None] = mapped_column(String, nullable=True)
    __table_args__ = (
        Index("ix_audit_ts", "ts"),
        Index("ix_audit_action_ts", "action", "ts"),
    )


class Trash(Base):
    __tablename__ = "trash"
    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    gallery_id: Mapped[int] = mapped_column(Integer, nullable=False)
    root_id: Mapped[int] = mapped_column(Integer, nullable=False)
    original_relative_path: Mapped[str] = mapped_column(String, nullable=False)
    trash_relative_path: Mapped[str] = mapped_column(String, nullable=False)
    sha1: Mapped[str] = mapped_column(String, nullable=False)
    size_bytes: Mapped[int] = mapped_column(Integer, nullable=False)
    deleted_by: Mapped[int] = mapped_column(ForeignKey("users.id"), nullable=False)
    deleted_at: Mapped[int] = mapped_column(Integer, nullable=False)
    purge_after: Mapped[int] = mapped_column(Integer, nullable=False)
    __table_args__ = (
        Index("ix_trash_deleted_at", "deleted_at"),
        Index("ix_trash_gallery_deleted", "gallery_id", "deleted_at"),
    )


class UserGallery(Base):
    """P4: viewer 的图库授权表（spec §4.2）。

    - 联合主键 (user_id, gallery_id)
    - user_id / gallery_id 均 ON DELETE CASCADE
    - admin 角色不入此表 —— admin 隐含全图库可见
    """
    __tablename__ = "user_galleries"
    user_id: Mapped[int] = mapped_column(
        ForeignKey("users.id", ondelete="CASCADE"), primary_key=True,
    )
    gallery_id: Mapped[int] = mapped_column(
        ForeignKey("galleries.id", ondelete="CASCADE"), primary_key=True,
    )
    granted_at: Mapped[int] = mapped_column(Integer, nullable=False)


class Exclusion(Base):
    """P5: 扫描时整体跳过的 root 子目录（spec §4.7）。

    - relative_path 为相对 root 的 posix 路径；该目录及其子孙全部跳过
    - 删 root 级联删除；删用户把 excluded_by 置空（排除规则保留）
    """
    __tablename__ = "exclusions"
    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    root_id: Mapped[int] = mapped_column(
        ForeignKey("gallery_roots.id", ondelete="CASCADE"), nullable=False,
    )
    relative_path: Mapped[str] = mapped_column(String, nullable=False)
    excluded_by: Mapped[int | None] = mapped_column(
        ForeignKey("users.id", ondelete="SET NULL"), nullable=True,
    )
    excluded_at: Mapped[int] = mapped_column(Integer, nullable=False)
    reason: Mapped[str | None] = mapped_column(String, nullable=True)
    __table_args__ = (
        UniqueConstraint("root_id", "relative_path",
                         name="uq_exclusion_path_per_root"),
        Index("ix_exclusion_root", "root_id"),
    )


class Lut(Base):
    """Backend LUT 库：.cube LUT 条目（spec § LUT library）。

    - slug / file_path 唯一；group 用于前台分组；enabled 控制是否启用
    - 时间戳为 Unix 秒（与其他表一致）
    """
    __tablename__ = "luts"
    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    slug: Mapped[str] = mapped_column(String, unique=True, nullable=False)
    label: Mapped[str] = mapped_column(String, nullable=False)
    group: Mapped[str] = mapped_column(String, nullable=False, default="")
    file_path: Mapped[str] = mapped_column(String, unique=True, nullable=False)
    enabled: Mapped[int] = mapped_column(Integer, nullable=False, default=0)
    sort_order: Mapped[int] = mapped_column(Integer, nullable=False, default=0)
    source: Mapped[str] = mapped_column(String, nullable=False, default="")
    license: Mapped[str] = mapped_column(String, nullable=False, default="")
    created_at: Mapped[int] = mapped_column(Integer, nullable=False)
