from pathlib import Path

from myphoto.core.db import make_engine


async def test_pragmas_applied_to_file_connection(tmp_path):
    db_path = tmp_path / "test.db"
    engine = await make_engine(f"sqlite+aiosqlite:///{db_path.as_posix()}")
    try:
        async with engine.connect() as conn:
            journal = (await conn.exec_driver_sql("PRAGMA journal_mode")).scalar_one()
            timeout = (await conn.exec_driver_sql("PRAGMA busy_timeout")).scalar_one()
        assert str(journal).lower() == "wal"
        assert timeout >= 5000
    finally:
        await engine.dispose()


async def test_in_memory_engine_does_not_fail(tmp_path):
    # :memory: does not support WAL; engine construction + connect must still work.
    engine = await make_engine("sqlite+aiosqlite:///:memory:")
    try:
        async with engine.connect() as conn:
            await conn.exec_driver_sql("SELECT 1")
    finally:
        await engine.dispose()


async def test_timeline_index_created_and_idempotent(tmp_path):
    from myphoto.core.db import _apply_index_migrations, create_all, make_engine, make_sessionmaker
    db_path = tmp_path / "idx.db"
    engine = await make_engine(f"sqlite+aiosqlite:///{db_path.as_posix()}")
    try:
        await create_all(engine)  # 新库：模型 __table_args__ 应已带索引
        async with engine.connect() as conn:
            names = {
                r[0]
                for r in (await conn.exec_driver_sql(
                    "SELECT name FROM sqlite_master WHERE type='index' AND tbl_name='images'"
                )).all()
            }
        assert "ix_image_taken_at" in names

        # 模拟旧库：删索引后跑迁移，应重建
        async with engine.begin() as conn:
            await conn.exec_driver_sql("DROP INDEX ix_image_taken_at")
        await _apply_index_migrations(engine)
        async with engine.connect() as conn:
            names = {
                r[0]
                for r in (await conn.exec_driver_sql(
                    "SELECT name FROM sqlite_master WHERE type='index' AND tbl_name='images'"
                )).all()
            }
        assert "ix_image_taken_at" in names

        # 幂等：再跑一次不报错
        await _apply_index_migrations(engine)
        await make_sessionmaker(engine)  # 确保 engine 仍可用
    finally:
        await engine.dispose()


async def test_face_embeddings_quality_columns_migrate_legacy_db(tmp_path):
    """旧库 face_embeddings 缺质量门三列时，启动迁移自动补齐，
    且 legacy 行的 quality_status 回填为 'ok'（门控出现前的检测视同合格）。"""
    from myphoto.core.db import create_all
    db_path = tmp_path / "face.db"
    engine = await make_engine(f"sqlite+aiosqlite:///{db_path.as_posix()}")
    try:
        async with engine.begin() as conn:
            # 手工造一张 v1 结构的旧表并写入一行
            await conn.exec_driver_sql(
                """
                CREATE TABLE face_embeddings (
                    id INTEGER PRIMARY KEY,
                    image_id INTEGER NOT NULL,
                    face_index INTEGER NOT NULL,
                    bbox TEXT,
                    embedding BLOB NOT NULL,
                    confidence FLOAT NOT NULL,
                    cluster_id TEXT,
                    model_version TEXT NOT NULL,
                    created_at INTEGER NOT NULL
                )
                """
            )
            await conn.exec_driver_sql(
                "INSERT INTO face_embeddings (id, image_id, face_index, embedding, "
                "confidence, model_version, created_at) VALUES "
                "(1, 1, 0, x'', 0.7, 'w600k-mbf-v1', 0)"
            )
        await create_all(engine)
        async with engine.connect() as conn:
            cols = {
                r[1]: r for r in (
                    await conn.exec_driver_sql("PRAGMA table_info(face_embeddings)")
                ).all()
            }
            assert {"landmarks", "clip_margin", "quality_status"} <= set(cols)
            row = (await conn.exec_driver_sql(
                "SELECT landmarks, clip_margin, quality_status "
                "FROM face_embeddings WHERE id = 1"
            )).one()
            assert row[0] is None and row[1] is None and row[2] == "ok"
    finally:
        await engine.dispose()
