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
