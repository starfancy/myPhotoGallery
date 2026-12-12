import asyncio
import hashlib
import io
import json
import os
import sys
import threading
import time
from pathlib import Path

import pytest
from PIL import Image as PILImage
from PIL.TiffImagePlugin import IFDRational
from sqlalchemy import delete, select

from myphoto.core.db import create_all, make_engine, make_sessionmaker
from myphoto.core.models import Exclusion, Folder, Gallery, GalleryRoot, Image
from myphoto.services.scanner import (
    Scanner,
    _RootStatus,
    _extract_exif_json,
    _process_file,
    _read_image_meta,
    _read_raw_meta,
    _sha1_of,
)


def _jpg(path: Path, w: int = 40, h: int = 30) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    PILImage.new("RGB", (w, h), (10, 20, 30)).save(path, "JPEG")


def _jpg_with_exif(path: Path) -> None:
    """写一个含常见 EXIF 字段的 JPEG，覆盖顶层 IFD + EXIF sub-IFD + GPS。"""
    path.parent.mkdir(parents=True, exist_ok=True)
    img = PILImage.new("RGB", (60, 40), (0, 0, 0))
    exif = img.getexif()
    # 顶层 IFD
    exif[0x010F] = "Nikon"
    exif[0x0110] = "Z6"
    exif[0x0112] = 1
    exif[0x0131] = "Test/1.0"
    exif[0x0132] = "2026:01:15 14:32:00"
    # EXIF sub-IFD
    sub = exif.get_ifd(0x8769)
    sub[0x9003] = "2026:01:15 14:32:00"
    sub[0x829A] = IFDRational(1, 250)  # 快门 1/250
    sub[0x829D] = IFDRational(40, 10)  # 光圈 f/4.0
    sub[0x8827] = 400  # ISO
    sub[0x920A] = IFDRational(50, 1)  # 焦距 50mm
    sub[0xA434] = "NIKKOR 50mm f/1.8"
    sub[0x9209] = 16
    sub[0xA403] = 0
    sub[0xA001] = 1
    sub[0x8822] = 3
    sub[0x9207] = 5
    sub[0x9204] = IFDRational(0, 1)
    sub[0xA406] = 0
    sub[0xA300] = 3
    # GPS sub-IFD
    gps = exif.get_ifd(0x8825)
    gps[1] = "N"
    gps[2] = (IFDRational(31, 1), IFDRational(14, 1), IFDRational(0, 1))
    gps[3] = "E"
    gps[4] = (IFDRational(121, 1), IFDRational(29, 1), IFDRational(0, 1))
    img.save(path, "JPEG", exif=exif.tobytes())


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
        root = GalleryRoot(
            gallery_id=gallery.id,
            label="R",
            absolute_path=str(root_dir.resolve()),
            enabled=1,
        )
        session.add(root)
        await session.commit()
        await session.refresh(root)
        root_id = root.id
    yield root_dir, sm, root_id
    await engine.dispose()


async def test_indexes_images(env):
    root_dir, sm, root_id = env
    _jpg(root_dir / "a.jpg")
    _jpg(root_dir / "sub" / "b.JPG")
    (root_dir / "note.txt").write_text("x", encoding="utf-8")

    await Scanner(sm).scan_root_now(root_id)

    async with sm() as session:
        paths = sorted(
            row.relative_path for row in (await session.execute(select(Image))).scalars()
        )
        assert paths == ["a.jpg", "sub/b.JPG"]
        folders = sorted(
            row.relative_path for row in (await session.execute(select(Folder))).scalars()
        )
        assert "" in folders and "sub" in folders


async def test_removes_deleted(env):
    root_dir, sm, root_id = env
    image_path = root_dir / "a.jpg"
    _jpg(image_path)
    scanner = Scanner(sm)
    await scanner.scan_root_now(root_id)

    image_path.unlink()
    await scanner.scan_root_now(root_id)

    async with sm() as session:
        assert (await session.execute(select(Image))).scalars().all() == []


async def test_skips_hidden(env):
    root_dir, sm, root_id = env
    _jpg(root_dir / ".hidden" / "a.jpg")
    _jpg(root_dir / "ok" / "b.jpg")

    await Scanner(sm).scan_root_now(root_id)

    async with sm() as session:
        paths = [
            row.relative_path for row in (await session.execute(select(Image))).scalars()
        ]
        assert paths == ["ok/b.jpg"]


async def test_folder_counts(env):
    root_dir, sm, root_id = env
    _jpg(root_dir / "a.jpg")
    _jpg(root_dir / "sub" / "b.jpg")
    _jpg(root_dir / "sub" / "c.jpg")

    await Scanner(sm).scan_root_now(root_id)

    async with sm() as session:
        root_folder = (
            await session.execute(select(Folder).where(Folder.relative_path == ""))
        ).scalar_one()
        sub_folder = (
            await session.execute(select(Folder).where(Folder.relative_path == "sub"))
        ).scalar_one()
        assert root_folder.image_count == 1
        assert root_folder.descendant_count == 3
        assert sub_folder.image_count == 2
        assert sub_folder.descendant_count == 2


async def test_status_ok(env):
    _, sm, root_id = env
    scanner = Scanner(sm)

    await scanner.scan_root_now(root_id)

    status = scanner.get_status(root_id)
    assert status["status"] == "idle"
    assert status["last_scan_at"] is not None
    assert status["last_scan_error"] is None


async def test_missing_root_marks_error(tmp_path):
    engine = await make_engine("sqlite+aiosqlite:///:memory:")
    await create_all(engine)
    sm = await make_sessionmaker(engine)
    async with sm() as session:
        gallery = Gallery(name="G", created_at=1)
        session.add(gallery)
        await session.flush()
        root = GalleryRoot(
            gallery_id=gallery.id,
            label="R",
            absolute_path=str(tmp_path / "nope"),
            enabled=1,
        )
        session.add(root)
        await session.commit()
        await session.refresh(root)
        root_id = root.id

    scanner = Scanner(sm)
    await scanner.scan_root_now(root_id)

    assert scanner.get_status(root_id)["last_scan_error"] is not None
    await engine.dispose()


async def test_skips_corrupted_file_continues(env):
    root_dir, sm, root_id = env
    _jpg(root_dir / "valid.jpg")
    (root_dir / "truncated.jpg").write_bytes(b"\xff\xd8\xff\xe0truncated")
    scanner = Scanner(sm)

    await scanner.scan_root_now(root_id)

    async with sm() as session:
        paths = [
            row.relative_path for row in (await session.execute(select(Image))).scalars()
        ]
        root = await session.get(GalleryRoot, root_id)
        assert paths == ["valid.jpg"]
        assert root is not None
        assert root.last_scan_status == "ok"
        assert root.last_scan_error is None
    status = scanner.get_status(root_id)
    assert status["status"] == "idle"
    assert status["last_scan_error"] is None


# ---------- EXIF extraction ----------


def test_process_file_returns_exif_for_jpg_with_exif(tmp_path):
    p = tmp_path / "a.jpg"
    _jpg_with_exif(p)
    sha1, w, h, taken_at, exif_json = _process_file(p, is_raw=False)
    assert sha1 and w == 60 and h == 40
    # DateTimeOriginal 2026-01-15 14:32:00 应转为 epoch（局部时区，不校验具体值，只校验 not None）
    assert taken_at is not None
    assert exif_json is not None
    data = json.loads(exif_json)
    assert data["Make"] == "Nikon"
    assert data["Model"] == "Z6"
    assert data["ExposureTime"] == "1/250"
    # FNumber f/4.0 ≥1 → float 4.0
    assert data["FNumber"] == 4.0
    assert data["ISOSpeedRatings"] == 400
    assert data["FocalLength"] == 50
    assert data["LensModel"] == "NIKKOR 50mm f/1.8"
    assert data["Orientation"] == 1
    assert data["Software"] == "Test/1.0"
    assert "GPSInfo" in data
    assert data["GPSInfo"].get("GPSLatitudeRef") == "N"
    assert data["GPSInfo"].get("GPSLongitudeRef") == "E"


def test_process_file_returns_none_exif_for_plain_jpg(tmp_path):
    p = tmp_path / "plain.jpg"
    _jpg(p)
    sha1, w, h, taken_at, exif_json = _process_file(p, is_raw=False)
    assert sha1 and w == 40 and h == 30
    assert taken_at is None
    assert exif_json is None


def _jpg_oriented(path: Path, orientation: int, size=(60, 40)) -> Path:
    """像素为横版 size、带指定 EXIF Orientation 的 JPEG（模拟相机竖拍）。"""
    path.parent.mkdir(parents=True, exist_ok=True)
    img = PILImage.new("RGB", size, (0, 0, 0))
    exif = img.getexif()
    exif[0x0112] = orientation
    img.save(path, "JPEG", exif=exif.tobytes())
    return path


def test_read_image_meta_swaps_dims_for_rotated_orientation(tmp_path):
    # Orientation 5–8（90°/270° 旋转）：入库宽高必须交换为竖版
    for orientation in (5, 6, 7, 8):
        w, h, _taken, exif_json = _read_image_meta(
            _jpg_oriented(tmp_path / f"o{orientation}.jpg", orientation)
        )
        assert (w, h) == (40, 60), f"orientation={orientation}"
        assert json.loads(exif_json)["Orientation"] == orientation


def test_read_image_meta_keeps_dims_for_upright_orientation(tmp_path):
    # Orientation 1/3（0°/180°）：宽高不交换
    for orientation in (1, 3):
        w, h, _taken, _exif = _read_image_meta(
            _jpg_oriented(tmp_path / f"o{orientation}.jpg", orientation)
        )
        assert (w, h) == (60, 40), f"orientation={orientation}"


def test_extract_exif_json_serializes_only_whitelist(tmp_path):
    """确保未纳入白名单的 tag 不会被序列化。"""
    p = tmp_path / "extra.jpg"
    _jpg_with_exif(p)
    _, _, _, exif_json = _read_image_meta(p)
    data = json.loads(exif_json)
    # 只允许在白名单里的 key + GPSInfo
    allowed = {
        "Make", "Model", "DateTimeOriginal", "ModifyDate", "ExposureTime",
        "FNumber", "ISOSpeedRatings", "FocalLength", "LensModel", "GPSInfo",
        "Orientation", "Software", "Flash", "WhiteBalance", "ColorSpace",
        "ExposureProgram", "MeteringMode", "ExposureBiasValue",
        "SceneCaptureType", "FileSource",
    }
    assert set(data.keys()).issubset(allowed)


def test_extract_exif_json_returns_none_for_empty_exif():
    """空 exif 对象抽出为 None，不写空 dict。"""
    class _Fake:
        def items(self):
            return []

        def get_ifd(self, _):
            return {}

    assert _extract_exif_json(_Fake()) is None
    assert _extract_exif_json(None) is None


def test_extract_exif_json_survives_bad_values():
    """抽取遇到无法序列化的值应跳过而非抛异常。"""

    class _Fake:
        _items = {
            0x010F: "Sony",              # Make
            0x0110: b"\x00\x00broken",   # Model as bytes with NULs
            0x8827: 1600,                 # ISO
            0x9999: object(),            # 未知 tag（不会命中白名单，忽略）
        }

        def items(self):
            return list(self._items.items())

        def get(self, k):
            return self._items.get(k)

        def get_ifd(self, tag):
            return {}

    out = _extract_exif_json(_Fake())
    assert out is not None
    data = json.loads(out)
    assert data["Make"] == "Sony"
    assert data["Model"] == "broken"
    assert data["ISOSpeedRatings"] == 1600


async def test_status_exposes_progress_fields(env):
    _, sm, root_id = env
    scanner = Scanner(sm)

    status = scanner.get_status(root_id)
    # Idle baseline: keys present and zeroed/neutral.
    assert status["phase"] == "idle"
    assert status["total_files"] == 0
    assert status["processed_files"] == 0
    assert status["current_path"] is None
    assert "started_at" in status


async def test_progress_reset_on_audit_crash(env, monkeypatch):
    _, sm, root_id = env

    async def boom(*_args, **_kwargs):
        raise RuntimeError("audit down")

    scanner = Scanner(sm)
    monkeypatch.setattr(scanner, "_audit", boom)

    with pytest.raises(RuntimeError, match="audit down"):
        await scanner.scan_root_now(root_id)

    status = scanner.get_status(root_id)
    assert status["status"] == "idle"
    assert status["phase"] == "idle"
    assert status["started_at"] is None


async def test_scanner_writes_exif_json(env):
    root_dir, sm, root_id = env
    _jpg_with_exif(root_dir / "a.jpg")
    _jpg(root_dir / "b.jpg")

    await Scanner(sm).scan_root_now(root_id)

    async with sm() as session:
        rows = {r.filename: r for r in (
            await session.execute(select(Image))
        ).scalars().all()}
        assert rows["a.jpg"].exif_json is not None
        data = json.loads(rows["a.jpg"].exif_json)
        assert data["Make"] == "Nikon"
        assert data["ExposureTime"] == "1/250"
        assert rows["b.jpg"].exif_json is None


async def test_progress_advances_through_phases(env, monkeypatch):
    root_dir, sm, root_id = env
    for n in range(3):
        _jpg(root_dir / f"{n}.jpg")

    import myphoto.services.scanner as sc
    gate = threading.Event()
    calls = {"n": 0}
    real_process = sc._process_file

    def slow_process(path, is_raw):
        calls["n"] += 1
        if calls["n"] == 1:
            gate.wait(timeout=5)
        return real_process(path, is_raw)

    monkeypatch.setattr(sc, "_process_file", slow_process)

    scanner = Scanner(sm)
    scan_task = asyncio.create_task(scanner.scan_root_now(root_id))

    # Wait until the scan reaches the hashing phase on the first file.
    deadline = time.monotonic() + 5
    while time.monotonic() < deadline:
        st = scanner.get_status(root_id)
        if st["status"] == "running" and st["phase"] == "hashing":
            break
        await asyncio.sleep(0.01)

    running = scanner.get_status(root_id)
    assert running["phase"] == "hashing"
    assert running["total_files"] == 3
    # The first worker blocks on the gate; the other two files may already
    # have finished on the concurrent pool, so the invariant while hashing is
    # in flight is "not all files processed" rather than an exact count.
    assert running["processed_files"] < 3
    assert running["current_path"] is not None
    assert running["started_at"] is not None

    gate.set()
    await asyncio.wait_for(scan_task, timeout=5)

    done = scanner.get_status(root_id)
    assert done["status"] == "idle"
    assert done["phase"] == "idle"
    assert done["processed_files"] == 3
    assert done["current_path"] is None


async def test_concurrent_write_succeeds_during_hashing(tmp_path, monkeypatch):
    """A2 guarantee: no write transaction is held while hashing files, so an
    unrelated write completes without 'database is locked'.

    Uses a file-backed DB (not :memory:) so the two sessions use distinct
    DBAPI connections and real SQLite write-lock contention applies. A
    regression that holds the write txn across hashing blocks the concurrent
    writer past busy_timeout and fails the wait_for.
    """
    import myphoto.services.scanner as sc
    from myphoto.core.models import Gallery, GalleryRoot

    db_path = tmp_path / "test.db"
    engine = await make_engine(f"sqlite+aiosqlite:///{db_path.as_posix()}")
    await create_all(engine)
    sm = await make_sessionmaker(engine)

    root_dir = tmp_path / "photos"
    root_dir.mkdir()
    for n in range(3):
        _jpg(root_dir / f"{n}.jpg")

    async with sm() as session:
        gallery = Gallery(name="G", created_at=int(time.time()))
        session.add(gallery)
        await session.flush()
        root = GalleryRoot(
            gallery_id=gallery.id, label="R",
            absolute_path=str(root_dir.resolve()), enabled=1,
        )
        session.add(root)
        await session.commit()
        await session.refresh(root)
        root_id = root.id

    gate = threading.Event()
    real_process = sc._process_file

    def slow_process(path, is_raw):
        gate.wait(timeout=5)
        return real_process(path, is_raw)

    monkeypatch.setattr(sc, "_process_file", slow_process)

    scanner = Scanner(sm)
    scan_task = asyncio.create_task(scanner.scan_root_now(root_id))

    deadline = time.monotonic() + 5
    while time.monotonic() < deadline:
        st = scanner.get_status(root_id)
        if st["phase"] == "hashing":
            break
        await asyncio.sleep(0.01)
    assert scanner.get_status(root_id)["phase"] == "hashing"

    # A second session/connection writes while hashing is blocked. The scan
    # holds no write txn, so this commits immediately; a long-txn regression
    # would block here until busy_timeout and trip the wait_for.
    async def _concurrent_write():
        async with sm() as session:
            session.add(Gallery(name="Concurrent", created_at=int(time.time())))
            await session.commit()

    await asyncio.wait_for(_concurrent_write(), timeout=3)

    gate.set()
    try:
        await asyncio.wait_for(scan_task, timeout=10)
    finally:
        await engine.dispose()


async def test_hashing_phase_processes_files_concurrently(env, monkeypatch):
    """Hash/EXIF work runs on a bounded pool: N files must be in flight at the
    same time. A threading.Barrier that all N workers must reach together
    breaks (and the scan ends with no indexed images) if the phase regresses
    to serial execution."""
    root_dir, sm, root_id = env

    import myphoto.services.scanner as sc

    workers = sc._HASH_WORKERS
    if workers < 2:
        pytest.skip("hash pool has fewer than 2 workers on this host")
    n = min(workers, 4)
    for i in range(n):
        _jpg(root_dir / f"{i}.jpg")

    barrier = threading.Barrier(n, timeout=10)
    real_process = sc._process_file

    def parallel_process(path, is_raw):
        # Raises BrokenBarrierError if the N files are never processed at once
        # (i.e. execution serialised); the scanner then logs and skips every
        # file, so the indexed-count assertion below fails.
        barrier.wait()
        return real_process(path, is_raw)

    monkeypatch.setattr(sc, "_process_file", parallel_process)

    await asyncio.wait_for(Scanner(sm).scan_root_now(root_id), timeout=30)

    async with sm() as session:
        indexed = (
            await session.execute(select(Image).where(Image.root_id == root_id))
        ).scalars().all()
    assert len(indexed) == n


def test_sha1_of_matches_sha1_of_contents(tmp_path):
    """顺序读打开方式不得改变哈希结果。"""
    import myphoto.services.scanner as sc

    payload = b"sequential scan hint " * 5000
    p = tmp_path / "a.jpg"
    p.write_bytes(payload)
    assert _sha1_of(p) == hashlib.sha1(payload).hexdigest()

    empty = tmp_path / "empty.jpg"
    empty.write_bytes(b"")
    assert _sha1_of(empty) == hashlib.sha1(b"").hexdigest()


def test_sha1_open_carries_sequential_hint(tmp_path, monkeypatch):
    """打开标志必须携带平台可用的顺序读提示。"""
    import myphoto.services.scanner as sc

    p = tmp_path / "a.jpg"
    p.write_bytes(b"x" * 100_000)

    captured: dict = {}
    real_open = os.open

    def spy_open(path, flags, *args, **kwargs):
        captured["flags"] = flags
        return real_open(path, flags, *args, **kwargs)

    monkeypatch.setattr(sc.os, "open", spy_open)
    _sha1_of(p)

    assert captured["flags"] & os.O_RDONLY == os.O_RDONLY
    # Windows: CPython's pseudo-flag O_SEQUENTIAL maps to
    # FILE_FLAG_SEQUENTIAL_SCAN; Linux uses posix_fadvise instead.
    if hasattr(os, "O_SEQUENTIAL"):
        assert captured["flags"] & os.O_SEQUENTIAL


def test_sha1_uses_posix_fadvise_sequential(tmp_path, monkeypatch):
    """Linux 上应以 POSIX_FADV_SEQUENTIAL 通知内核预读。"""
    import myphoto.services.scanner as sc

    if not hasattr(os, "posix_fadvise"):
        pytest.skip("posix_fadvise not available on this platform")

    p = tmp_path / "a.jpg"
    p.write_bytes(b"x" * 100_000)
    calls = []

    def spy_fadvise(fd, offset, length, advice):
        calls.append((offset, length, advice))
        return None  # advisory; don't touch the real fd state

    monkeypatch.setattr(sc.os, "posix_fadvise", spy_fadvise)
    _sha1_of(p)

    # (offset=0, len=0) means the advice applies to the whole file
    assert calls == [(0, 0, os.POSIX_FADV_SEQUENTIAL)]


def test_sha1_sequential_fadvise_failure_is_non_fatal(tmp_path, monkeypatch):
    """posix_fadvise 被文件系统拒绝（OSError）时仍能正常算出哈希。"""
    import myphoto.services.scanner as sc

    if not hasattr(os, "posix_fadvise"):
        pytest.skip("posix_fadvise not available on this platform")

    p = tmp_path / "a.jpg"
    payload = b"abc" * 1000
    p.write_bytes(payload)

    def boom(fd, offset, length, advice):
        raise OSError("inadvisable filesystem")

    monkeypatch.setattr(sc.os, "posix_fadvise", boom)
    assert _sha1_of(p) == hashlib.sha1(payload).hexdigest()


async def test_scanner_hash_workers_override(env):
    """并发数可由配置 ([scanner].hash_workers) 覆盖；None/非正数回退源码默认。"""
    import myphoto.services.scanner as sc

    _root_dir, sm, _root_id = env

    assert Scanner(sm)._hash_workers == sc._HASH_WORKERS
    assert Scanner(sm, hash_workers=None)._hash_workers == sc._HASH_WORKERS
    assert Scanner(sm, hash_workers=0)._hash_workers == sc._HASH_WORKERS
    assert Scanner(sm, hash_workers=-2)._hash_workers == sc._HASH_WORKERS
    assert Scanner(sm, hash_workers=3)._hash_workers == 3


# ---------- P5: exclusions pruning ----------


async def _add_exclusion(sm, root_id: int, rel: str) -> None:
    async with sm() as session:
        session.add(Exclusion(root_id=root_id, relative_path=rel,
                              excluded_by=None, excluded_at=int(time.time())))
        await session.commit()


async def test_excluded_directory_pruned_from_index(env):
    root_dir, sm, root_id = env
    _jpg(root_dir / "keep.jpg")
    _jpg(root_dir / "a" / "b" / "x.jpg")
    _jpg(root_dir / "a" / "bc" / "y.jpg")
    _jpg(root_dir / "a" / "b" / "deep" / "z.jpg")

    await Scanner(sm).scan_root_now(root_id)

    await _add_exclusion(sm, root_id, "a/b")
    await Scanner(sm).scan_root_now(root_id)

    async with sm() as session:
        rels = sorted(
            row.relative_path
            for row in (await session.execute(select(Image))).scalars()
        )
        assert rels == ["a/bc/y.jpg", "keep.jpg"]
        folder_rels = {
            row.relative_path
            for row in (await session.execute(select(Folder))).scalars()
        }
        assert "a/b" not in folder_rels
        assert "a/b/deep" not in folder_rels
        assert "a/bc" in folder_rels and "a" in folder_rels


async def test_unexclude_restores_on_rescan(env):
    root_dir, sm, root_id = env
    _jpg(root_dir / "a" / "b" / "x.jpg")
    scanner = Scanner(sm)
    await scanner.scan_root_now(root_id)
    await _add_exclusion(sm, root_id, "a/b")
    await scanner.scan_root_now(root_id)
    async with sm() as session:
        assert (await session.execute(select(Image))).scalars().all() == []

    async with sm() as session:
        await session.execute(delete(Exclusion).where(Exclusion.root_id == root_id))
        await session.commit()
    await Scanner(sm).scan_root_now(root_id)
    async with sm() as session:
        rels = [row.relative_path for row in (
            await session.execute(select(Image))).scalars()]
        assert rels == ["a/b/x.jpg"]


async def test_exclusion_for_missing_directory_is_harmless(env):
    root_dir, sm, root_id = env
    _jpg(root_dir / "keep.jpg")
    await _add_exclusion(sm, root_id, "no/such/dir")
    await Scanner(sm).scan_root_now(root_id)
    async with sm() as session:
        rels = [row.relative_path for row in (
            await session.execute(select(Image))).scalars()]
        assert rels == ["keep.jpg"]


async def test_request_rescan_while_idle_enqueues(env):
    _root_dir, sm, root_id = env
    scanner = Scanner(sm)
    await scanner.request_rescan(root_id)
    assert scanner.get_status(root_id)["status"] == "queued"


async def test_request_rescan_while_running_marks_redirty(env, monkeypatch):
    root_dir, sm, root_id = env
    for n in range(2):
        _jpg(root_dir / f"{n}.jpg")

    import myphoto.services.scanner as sc
    gate = threading.Event()
    entered = threading.Event()
    real_process = sc._process_file

    def gated(path, is_raw):
        entered.set()
        if not gate.wait(timeout=30):
            raise RuntimeError("test gate timed out")
        return real_process(path, is_raw)

    monkeypatch.setattr(sc, "_process_file", gated)

    scanner = Scanner(sm)
    runs = 0
    original = scanner.scan_root_now

    async def counting(rid):
        nonlocal runs
        runs += 1
        return await original(rid)

    scanner.scan_root_now = counting  # instance attr shadows bound method

    await scanner.start()
    await scanner.enqueue(root_id)
    # Wait until the worker is provably parked inside _process_file instead of
    # racing a status-poll deadline (flaky under full-suite CPU contention).
    assert await asyncio.to_thread(entered.wait, 30)
    assert scanner.get_status(root_id)["status"] == "running"

    # 3 requests while running must collapse into exactly one extra run.
    await scanner.request_rescan(root_id)
    await scanner.request_rescan(root_id)
    await scanner.request_rescan(root_id)
    gate.set()

    deadline = time.monotonic() + 10
    while time.monotonic() < deadline:
        # "idle" alone is too early: status flips before the scan_finish audit
        # await finishes. Require the worker's own finally to have run too
        # (_enqueued discarded, queue drained), else stop() below could cancel
        # an in-flight DB op on the shared in-memory connection.
        if (
            runs >= 2
            and scanner.get_status(root_id)["status"] == "idle"
            and root_id not in scanner._enqueued
            and scanner._queue.qsize() == 0
        ):
            break
        await asyncio.sleep(0.02)
    else:
        await scanner.stop()
        pytest.fail(
            "scan did not reach expected state: runs=%d status=%s "
            "enqueued=%r qsize=%d"
            % (
                runs,
                scanner.get_status(root_id)["status"],
                scanner._enqueued,
                scanner._queue.qsize(),
            )
        )
    await scanner.stop()
    assert runs == 2
    assert scanner.get_status(root_id)["status"] == "idle"


async def test_request_rescan_in_end_window_marks_redirty(env):
    """Scan-end limbo (the exact drop race): the worker still holds the
    _enqueued entry (its finally runs only after the scan_finish audit await),
    while status has already flipped to "idle". A rescan request in that window
    must mark redirty instead of falling through to enqueue's in-flight dedup,
    which would silently no-op and lose the exclusion change."""
    _root_dir, sm, root_id = env
    scanner = Scanner(sm)  # no worker started — state is set up deterministically

    scanner._enqueued.add(root_id)
    scanner._status[root_id] = _RootStatus(status="idle")

    await scanner.request_rescan(root_id)

    assert root_id in scanner._redirty
    # Must not have queued anything: the still-enqueued run will pick up the
    # redirty mark in its finally and enqueue the guaranteed rerun itself.
    assert scanner._queue.qsize() == 0


async def test_request_rescan_while_queued_does_not_redirty(env, monkeypatch):
    """A rescan request for a root whose scan has not started yet ("queued")
    needs no extra rerun: that scan re-reads the exclusion set at its start, so
    the change is naturally seen. Root B must run exactly once."""
    root_dir, sm, root_a = env
    _jpg(root_dir / "a.jpg")

    dir_b = root_dir.parent / "photos_b"
    dir_b.mkdir()
    _jpg(dir_b / "b.jpg")
    async with sm() as session:
        first = await session.get(GalleryRoot, root_a)
        root_b_row = GalleryRoot(
            gallery_id=first.gallery_id,
            label="R2",
            absolute_path=str(dir_b.resolve()),
            enabled=1,
        )
        session.add(root_b_row)
        await session.commit()
        await session.refresh(root_b_row)
        root_b = root_b_row.id

    import myphoto.services.scanner as sc

    gate = threading.Event()
    entered = threading.Event()
    real_process = sc._process_file

    def gated(path, is_raw):
        entered.set()
        if not gate.wait(timeout=30):
            raise RuntimeError("test gate timed out")
        return real_process(path, is_raw)

    monkeypatch.setattr(sc, "_process_file", gated)

    scanner = Scanner(sm)
    counts: dict[int, int] = {}
    original = scanner.scan_root_now

    async def counting(rid):
        counts[rid] = counts.get(rid, 0) + 1
        return await original(rid)

    scanner.scan_root_now = counting  # instance attr shadows bound method

    await scanner.start()
    await scanner.enqueue(root_a)
    # Park A's worker provably inside _process_file; only then enqueue B so the
    # single worker guarantees B is still "queued" (no status-poll deadline race).
    assert await asyncio.to_thread(entered.wait, 30)
    await scanner.enqueue(root_b)
    assert scanner.get_status(root_a)["status"] == "running"
    assert scanner.get_status(root_b)["status"] == "queued"

    qsize_before = scanner._queue.qsize()
    await scanner.request_rescan(root_b)
    assert root_b not in scanner._redirty
    assert scanner._queue.qsize() == qsize_before

    gate.set()
    deadline = time.monotonic() + 15
    while time.monotonic() < deadline:
        # Both "idle" is too early: status flips before each scan_finish audit
        # await completes. Require both worker finallys to have run too
        # (_enqueued empty, queue drained) so stop() cannot cancel an in-flight
        # DB op on the shared in-memory connection.
        if (
            scanner.get_status(root_a)["status"] == "idle"
            and scanner.get_status(root_b)["status"] == "idle"
            and not scanner._enqueued
            and scanner._queue.qsize() == 0
        ):
            break
        await asyncio.sleep(0.02)
    else:
        await scanner.stop()
        pytest.fail(
            "scans did not drain before deadline: enqueued=%r qsize=%d"
            % (scanner._enqueued, scanner._queue.qsize())
        )
    await scanner.stop()

    assert scanner.get_status(root_a)["status"] == "idle"
    assert scanner.get_status(root_b)["status"] == "idle"
    assert counts.get(root_a) == 1
    assert counts.get(root_b) == 1

    async with sm() as session:
        rels_b = [
            row.relative_path
            for row in (
                await session.execute(select(Image).where(Image.root_id == root_b))
            ).scalars()
        ]
    assert rels_b == ["b.jpg"]


# ---------- RAW 元数据方向（fake rawpy，真实 RAW 不进 CI） ----------

class _FakeRawSizes:
    def __init__(self, width: int, height: int, flip: int = 0):
        self.width = width
        self.height = height
        self.flip = flip


class _FakeRaw:
    def __init__(self, width, height, thumb=None, flip=0, thumb_raises=False):
        self.sizes = _FakeRawSizes(width, height, flip)
        self._thumb = thumb
        self._thumb_raises = thumb_raises

    def __enter__(self):
        return self

    def __exit__(self, *args):
        return False

    def extract_thumb(self):
        if self._thumb_raises:
            raise RuntimeError("no embedded thumb")
        return self._thumb


class _FakeRawPyModule:
    """顶替 sys.modules['rawpy']：只提供 scanner 用到的 imread/ThumbFormat。"""

    def __init__(self, raw):
        import rawpy as _real  # 测试环境真实安装，仅借 ThumbFormat 枚举

        self.ThumbFormat = _real.ThumbFormat
        self._raw = raw

    def imread(self, _path):
        return self._raw


def _embedded_jpeg_thumb(orientation: int | None, size=(4928, 3264)):
    import rawpy

    img = PILImage.new("RGB", size)
    if orientation is not None:
        exif = img.getexif()
        exif[0x0112] = orientation
        buf = io.BytesIO()
        img.save(buf, "JPEG", exif=exif.tobytes())
    else:
        buf = io.BytesIO()
        img.save(buf, "JPEG")
    return type("Thumb", (), {"data": buf.getvalue(), "format": rawpy.ThumbFormat.JPEG})()


def test_read_raw_meta_swaps_dims_for_portrait_orientation(tmp_path, monkeypatch):
    # Pentax K-5 PEF 实测形态：raw.sizes 横版 4950x3284，内嵌 JPEG Orientation=8
    fake = _FakeRaw(4950, 3284, thumb=_embedded_jpeg_thumb(8), flip=5)
    monkeypatch.setitem(sys.modules, "rawpy", _FakeRawPyModule(fake))

    w, h, taken_at, exif_json = _read_raw_meta(tmp_path / "IMGP9517.PEF")
    assert (w, h) == (3284, 4950)  # 竖拍：入库宽高与转正后的解码像素同方向
    assert json.loads(exif_json)["Orientation"] == 8


def test_read_raw_meta_keeps_dims_for_upright_orientation(tmp_path, monkeypatch):
    fake = _FakeRaw(4950, 3284, thumb=_embedded_jpeg_thumb(1), flip=1)
    monkeypatch.setitem(sys.modules, "rawpy", _FakeRawPyModule(fake))

    w, h, _taken, exif_json = _read_raw_meta(tmp_path / "landscape.PEF")
    assert (w, h) == (4950, 3284)
    assert json.loads(exif_json)["Orientation"] == 1


def test_read_raw_meta_flip_fallback_without_thumb(tmp_path, monkeypatch):
    # 无内嵌 JPEG：退回 LibRaw sizes.flip 判定，5/6 交换宽高
    fake = _FakeRaw(4950, 3284, thumb_raises=True, flip=5)
    monkeypatch.setitem(sys.modules, "rawpy", _FakeRawPyModule(fake))

    w, h, taken_at, exif_json = _read_raw_meta(tmp_path / "no-thumb.DNG")
    assert (w, h) == (3284, 4950)
    assert taken_at is None and exif_json is None


def test_read_raw_meta_flip_fallback_when_thumb_has_no_orientation(
    tmp_path, monkeypatch
):
    # 内嵌 JPEG 存在但没写 Orientation：flip=6 仍应交换，与解码兜底路径一致
    fake = _FakeRaw(4950, 3284, thumb=_embedded_jpeg_thumb(None), flip=6)
    monkeypatch.setitem(sys.modules, "rawpy", _FakeRawPyModule(fake))

    w, h, _taken, exif_json = _read_raw_meta(tmp_path / "no-orient.PEF")
    assert (w, h) == (3284, 4950)
    # 该内嵌 JPEG 无任何 EXIF 标签，白名单抽取结果为 None（既有约定）
    assert exif_json is None
