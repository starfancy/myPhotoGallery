from __future__ import annotations

import logging
import secrets
import tomllib
from dataclasses import dataclass
from pathlib import Path
from typing import Union

# ---------- shared defaults (cwd-independent) ----------

# 本文件位于 <root>/backend/src/myphoto/core/config.py：parents[4] 才是项目根
# （包重组前文件在 myphoto/ 下时是 parents[3]，多了 core/ 这一层）。
PROJECT_ROOT = Path(__file__).resolve().parents[4]
DEFAULT_CONFIG_PATH = PROJECT_ROOT / "config.toml"

log = logging.getLogger("myphoto.config")


def resolve_config_path(path: Union[str, Path, None] = None) -> Path:
    """Return the absolute path to the config file.

    - ``None`` → project-root ``config.toml`` (independent of cwd)
    - relative / absolute string or Path → resolved from cwd
    """
    if path is None:
        return DEFAULT_CONFIG_PATH
    return Path(path).expanduser().resolve()


# ---------- config model ----------


@dataclass
class AppConfig:
    listen_host: str
    listen_port: int
    jwt_secret: str
    session_hours: int
    data_dir: str  # directory holding  app.db  and  .cache/
    trash_retention_days: int  # 回收站保留天数，默认 30；决定 purge_after
    trash_purge_hour: int      # 定时清理小时（P4 会用到；本 phase 只在启动时清理）
    trash_purge_minute: int    # 定时清理分钟
    # P4: [security] section
    trusted_proxies: list[str]        # CIDR / 单 IP；空 = 不信任 X-Forwarded-For
    login_lockout_threshold: int      # 默认 5
    login_lockout_minutes: int        # 默认 15
    # [scanner] section
    scanner_hash_workers: int | None  # 扫描并发哈希/EXIF 线程数；None = 源码默认 min(8, CPU 核数)
    # [download] section
    download_batch_limit: int  # 单次批量下载 ZIP 图片数上限，合法 10–200，默认 100
    # [audit] section
    audit_retention_days: int  # 审计日志保留天数，合法 {0,30,90,180,365}，默认 180，0=永不清理
    # [tagging] section（智能标签）
    tagging_enabled: bool          # 总开关；false 时 scanner/CLI 都不打标
    tagging_models_dir: str        # 模型目录；相对路径相对 config.toml 所在目录解析
    tagging_scan_on_import: bool    # 扫描时对新变图片同步打标（设计 §3.1；不变文件不受影响）
    tagging_cluster_on_import: bool  # 扫描收尾自动增量聚类人脸（设计 §3.3；默认 true）
    tagging_device: str             # "auto" | "cpu" | "cuda"；非法值回退 auto
    # [denoise] section（图像降噪，编辑器单图按需）
    denoise_enabled: bool                       # 总开关；默认开启，chroma-split 仅依赖 cv2
    denoise_relnoise_hint_threshold: float      # relNoise 低于该值时前端提示“噪声很低”
    denoise_nafnet_device: str                  # "auto" | "cpu" | "cuda"；非法值回退 auto（NAFNet 预留）
    denoise_chroma_device: str                  # "auto" | "opencl" | "cpu"；非法值回退 auto


_DEFAULT_TEMPLATE = """\
# myPhotoGallery config
[app]
listen_host = "0.0.0.0"
listen_port = 8080
jwt_secret = "{secret}"
session_hours = 8

[trash]
retention_days = 30
purge_hour = 3
purge_minute = 30

[security]
trusted_proxies = []
login_lockout_threshold = 5
login_lockout_minutes = 15

[download]
# 单次批量下载 ZIP 的图片数量上限（10–200），对所有用户生效
batch_limit = 100

[audit]
# 审计日志保留天数，合法值: 0(永不清理) / 30 / 90 / 180 / 365
retention_days = 180

[scanner]
# 扫描时并发计算 sha1 / 读取 EXIF 的工作线程数。
# 保持注释（默认）= 源码内置 min(8, CPU 核数)；
# 机械硬盘或网络盘（SMB/NFS）随机读抖动时可调小，如 2。
# hash_workers = 8

[tagging]
# 智能标签（CLIP 场景 + YOLO 人数 + InsightFace 人脸）。
# enabled = false 可整体关闭（scanner 与 CLI 都不打标）。
# scan_on_import = true：扫描时对新增/变化图片同步打标；
#   未变化的图片（mtime+size 相同）不受影响，存量图片用 `myphoto tag run` 打。
# cluster_on_import = true：扫描收尾自动跑一次增量人脸聚类（只处理未分配新脸，
#   与 `myphoto tag cluster` 同一函数）；大库首次启用可能让本次扫描尾部变长。
# models_dir 默认 "backend/models"（相对本配置文件所在目录）；
# 模型文件不进 git，部署时手动拷贝。
# enabled = true
# scan_on_import = true
# cluster_on_import = true
# models_dir = "backend/models"
# device = "auto"        # auto | cpu | cuda；cuda 需安装 onnxruntime-gpu

[denoise]
# 图像降噪（编辑器单图按需）。chroma-split 仅依赖 cv2，默认开启。
# enabled = false 时 /denoise 端点返回 409、前端隐藏入口。
# relnoise_hint_threshold：relNoise 低于该值时前端提示"噪声很低"（不硬阻断）。
# nafnet_device = "auto"   # auto|cpu|cuda；auto 依次尝试 ORT-CUDA→OV GPU→OV CPU
# chroma_device = "auto"   # auto|opencl|cpu；OpenCL 不可用时自动回退 cpu
"""


def load_or_init(path: Union[str, Path]) -> AppConfig:
    p = resolve_config_path(path)
    p.parent.mkdir(parents=True, exist_ok=True)

    if not p.exists():
        secret = secrets.token_urlsafe(48)
        p.write_text(_DEFAULT_TEMPLATE.format(secret=secret), encoding="utf-8")

    data = tomllib.loads(p.read_text(encoding="utf-8"))
    app_section = data.get("app", {})
    trash_section = data.get("trash", {})
    security_section = data.get("security", {})
    scanner_section = data.get("scanner", {})
    download_section = data.get("download", {})

    # None / 缺失 / 非正数 → None，表示沿用源码内置默认（scanner._HASH_WORKERS）。
    hash_workers_raw = scanner_section.get("hash_workers")
    try:
        scanner_hash_workers = (
            int(hash_workers_raw) if hash_workers_raw is not None else None
        )
    except (TypeError, ValueError):
        scanner_hash_workers = None
    if scanner_hash_workers is not None and scanner_hash_workers < 1:
        scanner_hash_workers = None

    # [download] batch_limit：缺失=100；非法类型回退 100；越界钳到 [10,200]。
    # 故意钳制而非报错：手改 config.toml 不应导致启动失败，也避开
    # P5 retention 枚举值“手改后设置页保存必 400”的别扭。
    raw_limit = download_section.get("batch_limit", 100)
    try:
        download_batch_limit = int(raw_limit)
    except (TypeError, ValueError):
        log.warning("invalid [download].batch_limit=%r; falling back to 100", raw_limit)
        download_batch_limit = 100
    if not 10 <= download_batch_limit <= 200:
        clamped = min(200, max(10, download_batch_limit))
        log.warning(
            "[download].batch_limit=%s out of range 10-200; clamped to %s",
            download_batch_limit, clamped,
        )
        download_batch_limit = clamped

    # [audit] retention_days：缺失/非法类型=180；越界整数钳到最近合法值。
    # 与 download.batch_limit 同理：手改 config.toml 不应导致启动失败。
    audit_section = data.get("audit", {})
    raw_retention = audit_section.get("retention_days", 180)
    try:
        audit_retention_days = int(raw_retention)
    except (TypeError, ValueError):
        log.warning(
            "invalid [audit].retention_days=%r; falling back to 180", raw_retention,
        )
        audit_retention_days = 180
    else:
        _AUDIT_CHOICES = (0, 30, 90, 180, 365)
        if audit_retention_days not in _AUDIT_CHOICES:
            clamped = min(_AUDIT_CHOICES, key=lambda c: abs(c - audit_retention_days))
            log.warning(
                "[audit].retention_days=%s not in %s; clamped to %s",
                audit_retention_days, _AUDIT_CHOICES, clamped,
            )
            audit_retention_days = clamped

    # [tagging] 段：布尔容错（非 true/1/yes 一律 False）；models_dir 相对路径
    # 在 resolve_models_dir() 里相对 config 文件目录解析。
    tagging_section = data.get("tagging", {})

    def _as_bool(raw, default: bool) -> bool:
        if raw is None:
            return default
        return str(raw).strip().lower() in ("1", "true", "yes", "on")

    tagging_enabled = _as_bool(tagging_section.get("enabled"), True)
    tagging_scan_on_import = _as_bool(tagging_section.get("scan_on_import"), True)
    tagging_cluster_on_import = _as_bool(
        tagging_section.get("cluster_on_import"), True
    )
    tagging_models_dir = str(tagging_section.get("models_dir") or "backend/models")
    tagging_device_raw = str(tagging_section.get("device") or "auto").strip().lower()
    if tagging_device_raw not in ("auto", "cpu", "cuda"):
        log.warning(
            "[tagging].device=%r 非法（合法值 auto|cpu|cuda），回退 auto",
            tagging_device_raw,
        )
        tagging_device_raw = "auto"

    # [denoise] 段：布尔容错同 tagging（非 true/1/yes/on 一律 False）；
    # relnoise_hint_threshold 非法类型回退 0.01；nafnet_device 枚举非法回退 auto。
    denoise_section = data.get("denoise", {})
    denoise_enabled = _as_bool(denoise_section.get("enabled"), True)
    try:
        denoise_relnoise_hint_threshold = float(
            denoise_section.get("relnoise_hint_threshold", 0.01)
        )
    except (TypeError, ValueError):
        log.warning("invalid [denoise].relnoise_hint_threshold; fallback 0.01")
        denoise_relnoise_hint_threshold = 0.01
    denoise_nafnet_device = str(
        denoise_section.get("nafnet_device") or "auto"
    ).strip().lower()
    if denoise_nafnet_device not in ("auto", "cpu", "cuda"):
        log.warning("[denoise].nafnet_device=%r 非法，回退 auto", denoise_nafnet_device)
        denoise_nafnet_device = "auto"
    denoise_chroma_device = str(denoise_section.get("chroma_device") or "auto").strip().lower()
    if denoise_chroma_device not in ("auto", "opencl", "cpu"):
        log.warning("[denoise].chroma_device=%r 非法，回退 auto", denoise_chroma_device)
        denoise_chroma_device = "auto"

    # ---- data_dir resolution ----
    raw = app_section.get("data_dir")
    if raw is None:
        data_dir = p.parent.resolve()
    else:
        configured = Path(str(raw)).expanduser()
        if configured.is_absolute():
            data_dir = configured.resolve()
        else:
            data_dir = (p.parent / configured).resolve()

    return AppConfig(
        listen_host=app_section.get("listen_host", "0.0.0.0"),
        listen_port=int(app_section.get("listen_port", 8080)),
        jwt_secret=app_section["jwt_secret"],
        session_hours=int(app_section.get("session_hours", 8)),
        data_dir=str(data_dir),
        trash_retention_days=int(trash_section.get("retention_days", 30)),
        trash_purge_hour=int(trash_section.get("purge_hour", 3)),
        trash_purge_minute=int(trash_section.get("purge_minute", 30)),
        # P4: 解析 [security] 段；trusted_proxies 支持 CIDR 与单 IP，存为字符串列表
        #     运行时由 access._ip_in_trusted() 解析为 ip_network
        trusted_proxies=list(security_section.get("trusted_proxies", [])),
        login_lockout_threshold=int(security_section.get("login_lockout_threshold", 5)),
        login_lockout_minutes=int(security_section.get("login_lockout_minutes", 15)),
        scanner_hash_workers=scanner_hash_workers,
        download_batch_limit=download_batch_limit,
        audit_retention_days=audit_retention_days,
        tagging_enabled=tagging_enabled,
        tagging_models_dir=tagging_models_dir,
        tagging_scan_on_import=tagging_scan_on_import,
        tagging_cluster_on_import=tagging_cluster_on_import,
        tagging_device=tagging_device_raw,
        denoise_enabled=denoise_enabled,
        denoise_relnoise_hint_threshold=denoise_relnoise_hint_threshold,
        denoise_nafnet_device=denoise_nafnet_device,
        denoise_chroma_device=denoise_chroma_device,
    )


def resolve_models_dir(cfg: "AppConfig", config_path: Union[str, Path]) -> Path:
    """把 [tagging].models_dir 解析为绝对路径（相对路径相对 config 文件目录）。"""
    raw = Path(cfg.tagging_models_dir)
    if raw.is_absolute():
        return raw
    return (Path(config_path).resolve().parent / raw).resolve()
