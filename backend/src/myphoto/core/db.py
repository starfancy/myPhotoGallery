from __future__ import annotations

import logging

from sqlalchemy import event
from sqlalchemy.ext.asyncio import (
    AsyncEngine,
    async_sessionmaker,
    create_async_engine,
)

from myphoto.core.models import Base

_log = logging.getLogger("myphoto.db")


# Lightweight column migrations for pre-existing tables.
# create_all() only creates missing tables; it will NOT add columns to a table
# that already exists in the DB. When we add a new column to an ORM model we
# must also declare it here so old databases upgrade in place.
#
# Format: table_name -> list of (column_name, column_ddl_type). All new columns
# MUST be nullable (or have a DEFAULT) — SQLite ALTER TABLE ADD COLUMN cannot
# add a NOT NULL column without a default.
_COLUMN_MIGRATIONS: dict[str, list[tuple[str, str]]] = {
    "images": [
        ("exif_json", "TEXT"),  # Phase 3 — EXIF metadata JSON blob
        # tags upgrade Phase 1 — 智能标签（全部可空；NULL = 未打标）
        ("scene_major", "TEXT"),
        ("scene_minor", "TEXT"),
        ("scene_conf", "REAL"),
        ("person_count", "INTEGER"),
        ("tagged_at", "INTEGER"),
        ("tag_model_version", "TEXT"),
        ("tagged_sha1", "TEXT"),
        ("tag_error", "TEXT"),
    ],
    # 人脸质量门 v2：landmarks/clip_margin 可空；quality_status 带默认值，
    # 旧库 ADD COLUMN 后既有人脸行自动落 'ok'（门控出现前的检测视同合格）。
    "face_embeddings": [
        ("landmarks", "TEXT"),
        ("clip_margin", "REAL"),
        ("quality_status", "TEXT NOT NULL DEFAULT 'ok'"),
    ],
}


async def _apply_column_migrations(engine: AsyncEngine) -> None:
    async with engine.begin() as conn:
        for table, columns in _COLUMN_MIGRATIONS.items():
            # PRAGMA table_info returns rows (cid, name, type, notnull, dflt_value, pk)
            rows = (await conn.exec_driver_sql(f"PRAGMA table_info({table})")).all()
            if not rows:
                # Table doesn't exist yet — create_all() will have made it with
                # every column from the model, nothing to migrate.
                continue
            existing = {r[1] for r in rows}
            for col_name, col_type in columns:
                if col_name in existing:
                    continue
                _log.info("migrate: ALTER TABLE %s ADD COLUMN %s %s", table, col_name, col_type)
                await conn.exec_driver_sql(
                    f"ALTER TABLE {table} ADD COLUMN {col_name} {col_type}"
                )


# 轻量索引迁移：表已存在但缺索引的旧库在启动时补齐。
# 名称为硬编码常量，无外部输入，不存在注入面。
_INDEX_MIGRATIONS: dict[str, list[str]] = {
    "images": ["ix_image_taken_at"],
}


# 索引名 -> 建索引 DDL（新增索引时在此登记）
_INDEX_DDL: dict[str, str] = {
    "ix_image_taken_at": "CREATE INDEX IF NOT EXISTS ix_image_taken_at ON images (taken_at)",
}


async def _apply_index_migrations(engine: AsyncEngine) -> None:
    async with engine.begin() as conn:
        for table, index_names in _INDEX_MIGRATIONS.items():
            rows = (await conn.exec_driver_sql(
                f"SELECT name FROM sqlite_master WHERE type='index' AND tbl_name='{table}'"
            )).all()
            existing = {r[0] for r in rows}
            for name in index_names:
                if name in existing:
                    continue
                _log.info("migrate: CREATE INDEX %s ON %s", name, table)
                await conn.exec_driver_sql(_INDEX_DDL[name])


def backup_database(db_path, label: str):
    """一致性在线备份（sqlite backup API，WAL 也能完整拷贝）。

    命名沿用 db/ 下惯例：``<db>.bak-<label>-<unix_ts>``，返回备份路径。
    同步 API，调用方（CLI）应在 worker 线程里跑，避免阻塞事件循环。
    """
    import sqlite3
    import time
    from pathlib import Path

    db_path = Path(db_path)
    out = db_path.with_name(
        f"{db_path.name}.bak-{label}-{int(time.time())}"
    )
    src = sqlite3.connect(str(db_path))
    try:
        dst = sqlite3.connect(str(out))
        try:
            src.backup(dst)
        finally:
            dst.close()
    finally:
        src.close()
    return out


async def make_engine(db_url: str) -> AsyncEngine:
    engine = create_async_engine(db_url, future=True)
    # SQLite requires PRAGMA foreign_keys=ON per connection to honor
    # ForeignKey(ondelete="CASCADE") declared in the ORM. Without it, the
    # ondelete clause is inert (in schema but never fires on DELETE).
    # aiosqlite wraps a sync engine — listen on that for the per-connection
    # PRAGMA so cascade deletes actually fire.
    @event.listens_for(engine.sync_engine, "connect")
    def _set_pragmas(dbapi_connection, _connection_record):
        cursor = dbapi_connection.cursor()
        try:
            cursor.execute("PRAGMA foreign_keys=ON")
            # WAL allows readers while a writer is active; busy_timeout makes a
            # writer wait for the lock instead of raising "database is locked"
            # immediately. :memory: databases do not support WAL — tolerate that.
            try:
                cursor.execute("PRAGMA journal_mode=WAL")
                cursor.execute("PRAGMA busy_timeout=5000")
            except Exception:
                pass
        finally:
            cursor.close()
    return engine


async def make_sessionmaker(engine: AsyncEngine):
    return async_sessionmaker(engine, expire_on_commit=False)


async def create_all(engine: AsyncEngine) -> None:
    async with engine.begin() as conn:
        await conn.run_sync(Base.metadata.create_all)
    await _apply_column_migrations(engine)
    await _apply_index_migrations(engine)
