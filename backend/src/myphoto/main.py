from __future__ import annotations

import asyncio
import logging
import os
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Union

from fastapi import FastAPI, Request
from fastapi.responses import FileResponse
from fastapi.staticfiles import StaticFiles
from sqlalchemy import select, text

from myphoto.services.analytics import AnalyticsCache
from myphoto.services.audit import purge_expired as purge_audit_expired
from myphoto.core.config import (
    AppConfig,
    load_or_init,
    resolve_config_path,
    resolve_models_dir,
)
from myphoto.core.db import make_engine, make_sessionmaker
from myphoto.core.errors import AppError, install_error_handlers
from myphoto.core.models import GalleryRoot
from myphoto.services.scanner import Scanner
from myphoto.core.schema_init import ensure_schema_and_admin
from myphoto.imaging.cache_stats import ThumbCacheUsage
from myphoto.imaging.thumbnails import ThumbnailGenerator
from myphoto.services.trash import daily_purge_loop, purge_expired

log = logging.getLogger("myphoto.main")


def build_app(config_path: Union[str, Path, None] = None) -> FastAPI:
    config_file = resolve_config_path(config_path)
    cfg = load_or_init(config_file)
    db_path = Path(cfg.data_dir) / "app.db"
    db_path.parent.mkdir(parents=True, exist_ok=True)
    db_url = f"sqlite+aiosqlite:///{db_path.as_posix()}"

    @asynccontextmanager
    async def lifespan(app: FastAPI):
        engine = await make_engine(db_url)
        sm = await make_sessionmaker(engine)
        created, pw = await ensure_schema_and_admin(engine, sm)
        if created and pw:
            # printed once to stdout so operator can grab it
            print(f"[myphoto] initial admin created. username=admin password={pw}", flush=True)
        # SQLite 运行期地板守卫：时间线聚合依赖 strftime 的 unixepoch 修饰符
        # （≥ 3.38.0）。旧版静默返回 NULL 会让时间线整体为空，故校验失败直接
        # 抛出中止启动，不吞异常、不回退。
        from myphoto.services.timeline import ensure_sqlite_unixepoch_supported

        async with sm() as session:
            sqlite_version = (
                await session.execute(text("SELECT sqlite_version()"))
            ).scalar_one()
        ensure_sqlite_unixepoch_supported(sqlite_version)
        log.info("startup sqlite version check passed: %s", sqlite_version)
        # 智能打标（tags upgrade Phase 1）：enabled && scan_on_import && 模型就位
        # 才把 Tagger 传给 Scanner；否则 None → 扫描行为与打标前完全一致。
        # 智能打标：enabled && scan_on_import && 模型/后端就位才传给 Scanner；
        # 显式 cuda 不可用或缺模型时 tagger=None，打标禁用但服务正常启动。
        tagger = None
        if cfg.tagging_enabled and cfg.tagging_scan_on_import:
            from myphoto.services.tagger import Tagger

            candidate = Tagger(
                resolve_models_dir(cfg, config_file),
                device=cfg.tagging_device,
            )
            if candidate.available():
                tagger = candidate
            else:
                log.warning("tagging disabled: %s", candidate.unavailable_reason())
        scanner = Scanner(
            sm,
            hash_workers=cfg.scanner_hash_workers,
            tagger=tagger,
            auto_cluster=cfg.tagging_cluster_on_import,
        )
        await scanner.start()
        async with sm() as session:
            roots = (
                await session.execute(
                    select(GalleryRoot).where(GalleryRoot.enabled == 1)
                )
            ).scalars()
            for root in roots:
                await scanner.enqueue(root.id)

        # 启动时清理一次已到期的回收站条目——防主机长时间关机漏掉；
        # 每日定时循环在下方挂后台任务。
        try:
            async with sm() as session:
                result = await purge_expired(
                    session, actor_user_id=None, actor_ip="startup",
                )
                await session.commit()
                if result.get("purged") or result.get("blocked") or result.get("errors"):
                    log.info(
                        "startup purge_expired: purged=%s blocked=%s missing=%s errors=%s",
                        result["purged"], result["blocked"],
                        result["missing"], result["errors"],
                    )
        except Exception:
            log.exception("startup purge_expired failed")

        # 启动时顺带清理一次过期审计日志；与回收站清理互不影响。
        try:
            async with sm() as session:
                removed = await purge_audit_expired(session, cfg.audit_retention_days)
                await session.commit()
            if removed:
                log.info("startup audit purge removed=%s", removed)
        except Exception:
            log.exception("startup audit purge failed")

        app.state.engine = engine
        app.state.sessionmaker = sm
        app.state.config = cfg
        app.state.scanner = scanner

        # LUT 库启动扫描：发现新 .cube（默认 disabled）、软删丢失文件
        try:
            from myphoto.services.lut_scanner import scan_luts
            luts_dir = Path(cfg.data_dir) / "luts"
            lut_result = await scan_luts(sm, luts_dir)
            log.info(
                "startup lut scan: discovered=%d skipped=%d soft_deleted=%d",
                len(lut_result.discovered),
                len(lut_result.skipped_existing),
                len(lut_result.soft_deleted),
            )
        except Exception:
            log.exception("startup lut scan failed")
        thumb_cache_dir = Path(cfg.data_dir) / ".cache" / "thumbnails"
        app.state.thumbnails = ThumbnailGenerator(thumb_cache_dir)
        app.state.thumb_usage = ThumbCacheUsage(thumb_cache_dir)
        # 图像降噪（编辑器单图按需）：Denoiser 构造无重活，仅记录模型目录与
        # device；chroma-split 始终可用，NAFNet 模型按需在运行期探测。
        from myphoto.services.denoiser import Denoiser

        app.state.denoiser = Denoiser(
            resolve_models_dir(cfg, config_file),
            device=cfg.denoise_nafnet_device,
            chroma_device=cfg.denoise_chroma_device,
        )
        app.state.denoise_enabled = cfg.denoise_enabled
        app.state.analytics = AnalyticsCache()
        from myphoto.services.timeline import TimelineCache

        app.state.timeline = TimelineCache()
        from myphoto.api.routes.download import TicketStore
        app.state.download_tickets = TicketStore()
        # 每日定时清理：所有 app.state 赋值完成后再挂后台循环（循环首轮即读
        # app.state.config）；关停时在 finally 中取消。
        purge_task = asyncio.create_task(
            daily_purge_loop(sm, lambda: app.state.config)
        )
        try:
            yield
        finally:
            purge_task.cancel()
            try:
                await purge_task
            except asyncio.CancelledError:
                pass
            await scanner.stop()
            await engine.dispose()

    app = FastAPI(title="myPhotoGallery", lifespan=lifespan)
    app.state.config_path = config_file
    app.state.login_lockout = {}
    install_error_handlers(app)

    from myphoto.api.routes.auth import router as auth_router

    app.include_router(auth_router)

    from myphoto.api.routes.browse import router as browse_router

    app.include_router(browse_router)

    from myphoto.api.routes.media import router as media_router

    app.include_router(media_router)

    from myphoto.api.routes.admin import router as admin_router

    app.include_router(admin_router)

    from myphoto.api.routes.images import router as images_router

    app.include_router(images_router)

    from myphoto.api.routes.download import router as download_router

    app.include_router(download_router)

    from myphoto.api.routes.trash import router as trash_router

    app.include_router(trash_router)

    from myphoto.api.routes.lut import router as lut_router

    app.include_router(lut_router)

    from myphoto.api.routes.tags import router as tags_router

    app.include_router(tags_router)

    from myphoto.api.routes.timeline import router as timeline_router

    app.include_router(timeline_router)

    @app.get("/api/health")
    def health():
        return {"ok": True}

    # ---- SPA fallback: serve built frontend ----
    dist = Path(__file__).resolve().parent.parent.parent.parent / "frontend" / "dist"
    if dist.exists():
        assets = dist / "assets"
        if assets.exists():
            app.mount("/assets", StaticFiles(directory=str(assets)), name="assets")
        index_html = dist / "index.html"

        @app.get("/", include_in_schema=False)
        @app.get("/{full_path:path}", include_in_schema=False)
        async def spa_index(full_path: str = ""):
            if full_path.startswith("api/"):
                raise AppError("not_found", 404, "not found")
            if index_html.exists():
                return FileResponse(index_html)
            raise AppError("not_found", 404, "frontend not built")

    return app


async def get_state(request: Request) -> tuple[AppConfig, object]:
    return request.app.state.config, request.app.state.sessionmaker


# uvicorn entry: `uvicorn myphoto.main:app`
app = build_app(os.environ.get("MYPHOTO_CONFIG"))
