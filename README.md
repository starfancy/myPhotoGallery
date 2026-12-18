# myPhotoGallery

[English](README.md) · [简体中文](README.zh-CN.md)

A self-hosted photo library web viewer for home networks. Point it at folders
of photos on disk and browse them in a fast web UI; your originals stay where
they are.

## Features

- Multiple galleries, each with any number of filesystem roots. Roots are
  scanned read-only — the only file moves are the user-initiated delete into a
  per-root `.trash/` folder and the matching restore back out of it.
- Two roles (admin and viewer) with per-gallery access grants for viewers, and
  a per-account LAN/remote access scope.
- Recycle bin with configurable retention: restore items or let them be purged
  automatically on a daily schedule.
- Grid browsing (justified / masonry layouts) with a lightbox that includes an
  EXIF side panel and an RGB histogram panel.
- In-browser photo grading: a lightbox button opens a dedicated editor built on
  pure front-end WebGL 2 real-time rendering. Edits live only in browser memory,
  never write back to the originals, and add no new runtime dependencies. Three
  tool groups — ① Basic adjustments: 15 sliders covering exposure, contrast,
  highlights/shadows, whites/blacks, temperature/tint, vibrance/saturation,
  dehaze, vignette amount/midpoint, grain, and clarity, plus a master/R/G/B
  four-channel tone
  curve (control-point editing baked to a 1D LUT on release) and a live RGB
  histogram; ② Film filters: 3D-LUT emulation stacked in the same shader
  pipeline as the adjustments, keeping the strength slider, hold-to-compare,
  and a family-grouped thumbnail strip; ③ Crop & rotate: 90° step rotation with
  a normalized crop box (rule-of-thirds grid, eight handles, dimmed outside);
  you frame on the full image while editing, pressing "Done" applies the crop to
  the preview, and export renders the cropped pixels. A fit/100% two-tier
  preview with pointer panning and hold-to-bypass are included; the 100% tier
  and full-resolution export for RAW are backed by the server-side
  `/api/image/{id}/render` endpoint (embedded-JPEG passthrough preferred,
  rawpy demosaic fallback). One-click export produces a 1600-px preview or
  full-resolution JPEG with EXIF re-injected, and local images (`local=1`) get
  the whole pipeline in-browser without any upload. LUT files live in
  `<data_dir>/luts/<group>/`; admins enable/disable, rename, and reorder them
  on a `/admin/luts` page with per-group select-all.
- Server-side image denoising in the editor: the default `chroma` mode needs
  no model and falls back from OpenCL to CPU on failure; optional NAFNet
  deployment adds a "deep smoothing" strategy. Five strength levels, 1600-px
  fit and full-resolution output, permanent parameter-specific caches, and
  no writes to the originals. Local-image mode (`local=1`) never uploads the
  image and therefore does not offer server-side denoising.
- Batch ZIP download of multiple originals — streamed, zip64-capable, with a
  server-side per-request cap.
- Audit log of admin and security events, with configurable retention and CSV
  export from the admin audit page.
- Smart tagging with fully local models (no external service calls): CLIP
  zero-shot scene classification on a two-level prompt hierarchy (9 major /
  43 minor categories, each with a confidence score), YOLO11n person
  counting, and InsightFace face detection with embedding-based automatic
  clustering. Includes a People page (`/people`) with renameable person
  clusters, scene faceted filters in the grid (URL-persisted, applied to
  both images and subfolders), scene/date filters in search, and a
  tag-distribution panel on the admin overview. Tagging is optional —
  without model files the server runs exactly as before.
- Timeline (`/timeline`): cross-gallery browsing by capture date across all
  galleries you can access. A horizontally scrolling year strip with edge
  arrow buttons (touch swipe works too), a 12-month block, and a compact day
  block that shows one week at a time and expands to a full-month popover.
  Every year/month/day cell carries its photo count; days without photos are
  disabled and neighbor-month filler days are dimmed. Four URL-shareable
  contexts (`?year=`, `?month=`, `?date=`, `?unknown=1`) make every view
  linkable, including an "unknown date" bucket for photos without EXIF
  timestamps. The resulting grids reuse the standard lightbox, selection,
  and batch-download features.
- Light/dark theme that follows the OS setting; 44px touch targets on phones
  and keyboard/screen-reader accessibility support.

## Architecture

The frontend is a Vue 3 + Pinia + vue-router single-page app, built with Vite
into `frontend/dist/`. It can be served either by FastAPI directly (a built-in
`StaticFiles` mount plus SPA fallback) or by the shipped `Caddyfile`, which
also reverse-proxies `/api/*` to the backend.

The backend is FastAPI with SQLAlchemy (async) on a single SQLite database
(`<data_dir>/app.db` — by default `app.db` in the project root; see
[Data & backups](#data--backups)).
Thumbnails at fixed sizes 200 / 400 / 1600 px are generated on demand and
cached on disk under `<data_dir>/.cache/thumbnails/`; the cache is
rebuildable. A background scanner walks the gallery roots, hashing
files and reading EXIF, without touching originals.

## Quick start

Requires Python 3.11+ and [pnpm](https://pnpm.io/). SQLite ≥ 3.38.0 is required
at runtime — the timeline feature relies on strftime's `unixepoch` modifier, and
the server aborts startup with a clear error on older versions. Official Python
builds for Windows/macOS bundle a compatible DLL; Linux users need a Python build
shipping a newer SQLite.

```bash
python -m venv .venv
source .venv/Scripts/activate        # Git Bash on Windows; PowerShell: .venv\Scripts\Activate.ps1
pip install -e ".[dev]"

cd frontend
pnpm install
pnpm build                           # vue-tsc --noEmit && vite build -> frontend/dist/
cd ..

myphoto add-gallery Home
myphoto add-root Home Main /path/to/photos
myphoto rescan Home
myphoto serve                        # host/port from config.toml (0.0.0.0:8080 by default)
```

Open <http://localhost:8080>. On first startup a random admin password is
generated and printed to stdout once — save it, then change it in the UI.

Other CLI commands:

```bash
myphoto list                                      # galleries, roots, image counts
myphoto rescan-exif [GALLERY] [ROOT_LABEL] [--force]   # backfill EXIF / dimensions
myphoto reset-password [--username admin] [--password NEW]
```

Override examples:

```bash
myphoto serve --host 127.0.0.1 --port 9000
myphoto serve --reload                            # dev auto-restart (watches backend/)
MYPHOTO_CONFIG=/path/to/config.toml myphoto serve
myphoto --config /path/to/config.toml list
```

## Configuration

The canonical config is `config.toml` at the project root. It is created
automatically on first run (with a random `jwt_secret`); the CLI and server
use it regardless of the current working directory, unless `--config` /
`MYPHOTO_CONFIG` points elsewhere. Several runtime values can also be edited
on the admin Settings page.

### Configuration reference

| Section · key | Default | Allowed values | Description |
| --- | --- | --- | --- |
| `[app] listen_host` | `"0.0.0.0"` | IP address | Bind address. Set `127.0.0.1` when a same-host reverse proxy serves the site. |
| `[app] listen_port` | `8080` | integer (valid TCP port) | Bind port. |
| `[app] jwt_secret` | random, generated on first run | string | HMAC secret for session JWTs. Required; changing it invalidates all existing sessions. |
| `[app] session_hours` | `8` | integer hours (admin UI: 1–720) | Session lifetime, applied to new logins. |
| `[app] data_dir` | config file's own directory (the generated template omits this key; set `data_dir = "db"` yourself to keep `app.db`/`.cache/` in a `db/` folder) | directory path | Holds `app.db` and `.cache/`. Relative paths resolve against the directory containing `config.toml`. |
| `[trash] retention_days` | `30` | integer days; `0` = never auto-purge (admin UI offers 7 / 30 / 90 / 0) | How long deleted images remain restorable. |
| `[trash] purge_hour` | `3` | `0`–`23` | Local-time hour of the daily purge. |
| `[trash] purge_minute` | `30` | `0`–`59` | Local-time minute of the daily purge. |
| `[security] trusted_proxies` | `[]` | array of IP / CIDR strings | `X-Forwarded-For` is accepted only from these peers; empty means the header is ignored (spoof-proof). |
| `[security] login_lockout_threshold` | `5` | integer (admin UI: 1–100) | Consecutive failed logins that trigger a temporary lockout. |
| `[security] login_lockout_minutes` | `15` | integer (minutes) | Lockout duration; config-file only (not on the admin settings page). |
| `[scanner] hash_workers` | commented out — source default `min(8, CPU cores)` | positive integer | Worker threads hashing files and reading EXIF during scans; lower it (e.g. `2`) on mechanical or SMB/NFS drives. |
| `[download] batch_limit` | `100` | `10`–`200` (out-of-range values are clamped) | Maximum number of images in one batch ZIP, for all users. |
| `[audit] retention_days` | `180` | `0`, `30`, `90`, `180`, `365` (`0` = keep forever; other integers are clamped to the nearest choice) | Audit log retention; expired rows are purged at startup and on the daily schedule. |
| `[tagging] enabled` | `true` | boolean | Master switch for smart tagging; when false neither the background scanner nor the `myphoto tag` CLI loads any model. |
| `[tagging] scan_on_import` | `true` | boolean | The server's background scanner synchronously tags newly added/changed photos; unchanged files never reach the models. No effect when `enabled = false` or model files are absent. |
| `[tagging] cluster_on_import` | `true` | boolean | After each successful root scan the background scanner runs one incremental face clustering pass (same routine as `myphoto tag cluster`); only unassigned faces are processed. Set `false` to keep clustering manual. |
| `[tagging] models_dir` | `"backend/models"` | directory path | Directory holding the tagger models; relative paths resolve against the directory containing `config.toml`. See [Smart tagging](#smart-tagging-optional). |
| `[tagging] device` | `"auto"` | `auto` / `cpu` / `cuda` | Inference backend selection. `auto` uses ONNX Runtime CUDA when `onnxruntime-gpu` is installed, otherwise the OpenVINO plan; an explicit `cuda` that is unavailable disables tagging with a clear error instead of silently falling back. |
| `[denoise] enabled` | `true` | boolean | Master switch for editor denoising. `false` hides the controls and direct denoise API requests return 409; other editing remains available. |
| `[denoise] relnoise_hint_threshold` | `0.01` | number | Low-noise hint threshold; invalid types fall back to `0.01`. The frontend currently always uses the default `0.01`; changing this key does not change the displayed hint. |
| `[denoise] nafnet_device` | `"auto"` | `auto` / `cpu` / `cuda` | NAFNet plan: `auto` probes ORT-CUDA, OpenVINO GPU, then OpenVINO CPU; `cpu` pins OpenVINO CPU; `cuda` requires ORT-CUDA and returns 409 when unavailable. Invalid values fall back to `auto`. |
| `[denoise] chroma_device` | `"auto"` | `auto` / `opencl` / `cpu` | chroma execution plan. Missing or failing OpenCL falls back to CPU without failing the image; invalid values fall back to `auto`. |

Notes:

- Thumbnail sizes (200 / 400 / 1600 px) are fixed in source code; there is no
  `[thumbnails]` config section.
- A hand-edited invalid value never prevents startup: invalid
  `[download] batch_limit` / `[audit] retention_days` values fall back or are
  clamped with a warning, and an invalid/non-positive
  `[scanner] hash_workers` falls back to the source default.
- The whole `[tagging]` section is commented out in the generated template.
  The `[denoise]` header is emitted, but its individual keys are commented.
  The defaults in the table above apply until you override them.
- NAFNet and smart tagging share `[tagging] models_dir` (default
  `backend/models/`), but their switches are independent: disabling
  `[tagging] enabled` does not disable NAFNet.

## Image denoising

Open a gallery photo in the editor's **Adjust** panel to find the **AI
denoise** block. Denoising is a server-rendered source image placed before
WebGL adjustments such as exposure, curves, and clarity. Its enabled state,
strategy, and strength affect only the current edit and export; originals are
never modified, and denoise settings are not part of adjustment presets.

| Strategy | Model and intended use |
| --- | --- |
| **Chroma separation `chroma` (recommended, default)** | No model required. Light NL-means processing for luma and stronger processing for chroma, suited to high-ISO night shots and color noise. Uses OpenCL when available and CPU otherwise. |
| **Deep smoothing `nafnet` (optional)** | NAFNet-width32 SIDD weights for heavier overall smoothing; it can remove fine texture. First use loads the model and compiles inference shapes, and it is substantially slower than chroma. |

Usage details:

- Strength is quantized to **0 / 25 / 50 / 75 / 100**. Denoising starts off;
  enabling it defaults to 50%. Dragging updates the number without requesting
  a new image; release the slider to commit. Switching strategy or enabling
  denoise reloads immediately. Hold-to-compare temporarily shows the
  non-denoised source.
- Fit previews cap the long edge at 1600 px. The 100% view and export generate
  or reuse a `full` original-resolution variant on demand. RAW images are
  processed after decoding to RGB (normally from the embedded JPEG preview),
  not in Bayer space. Denoise cache JPEGs do not carry EXIF; the export flow
  injects it again from the original.
- The first render waits for inference and the UI shows elapsed time. Results
  are cached permanently as JPEGs and reused for the same source, strategy,
  actual backend, size, and quantized strength. Encoding quality is 85 for
  1600-px output and 92 for full-size output.
- When the first render reports very low `X-Rel-Noise`, the panel suggests
  that the image probably does not need denoising. This is only a hint and
  never blocks manual use.
- If NAFNet is unavailable, the UI falls back to `chroma` and keeps denoising
  enabled. Local-image mode does not call the server and therefore hides the
  denoise block.

### Deploying NAFNet (optional)

`chroma` works with the regular dependencies and needs no model. The NAFNet
ONNX runtime uses the already-declared OpenVINO / ONNX Runtime packages;
PyTorch is required only on the preparation machine that exports the model.

1. Download **Denoising / SIDD / NAFNet-width32** from the Pre-trained Models
   table in the official [NAFNet repository](https://github.com/megvii-research/NAFNet).
   Save it as `backend/models/denoise/NAFNet-SIDD-width32.pth`; do not use
   the GoPro deblurring weights.
2. On the preparation machine, from the repository root:

   ```bash
   pip install torch onnx onnxruntime
   python scripts/export_denoise_onnx.py
   ```

   The script verifies the architecture against the checkpoint, writes
   `backend/models/denoise/nafnet-sidd-w32.onnx` (~117 MB), and compares
   PyTorch with ONNX Runtime output.
3. Copy only the resulting ONNX file to the same relative location on the
   server. With a custom `[tagging] models_dir`, the exact path is
   `<models_dir>/denoise/nafnet-sidd-w32.onnx`. The `.pth` file and PyTorch
   are not needed at runtime.
4. Restart the service and reopen the editor. **Deep smoothing** appears in
   the strategy select when the model file is recognized. Authenticated
   `GET /api/denoise/capabilities` reports the selected plan, and the actual
   render response's `X-Denoise-Backend` header is `openvino` or `ort-cuda`.

```toml
[denoise]
enabled = true
chroma_device = "auto"   # auto | opencl | cpu
nafnet_device = "auto"   # auto | cpu | cuda
```

Without an NVIDIA GPU, NAFNet defaults to OpenVINO: Intel GPUs use FP16 and
other hosts use CPU. NVIDIA acceleration additionally requires replacing
`onnxruntime` with `onnxruntime-gpu` and installing the CUDA/cuDNN runtime
libraries matching that wheel; follow the same CUDA setup as smart tagging in
the [deployment guide](docs/deployment.md#2-cuda-加速nvidia-显卡可选).
With explicit `cuda`, the session verifies that CUDA was actually enabled;
otherwise the request returns 409 rather than silently tagging CPU output as
CUDA.

Large chroma images are split into vertical strips according to the device's
single-buffer allocation limit and merged with overlap. NAFNet uses 512×512
tiles, 64-px overlap, and 2D Hann blending. OpenVINO compilation artifacts are
cached in `myphoto-ov-cache/` under the system temporary directory; deleting
them only causes recompilation on the next request.

Denoise variants live in
`<data_dir>/.cache/thumbnails/<first2-of-sha1>/<sha1>/denoise/` with names
such as `nafnet-openvino-1600-s050.jpg`. Replacing the model or changing the
algorithm does not invalidate these keys automatically: clear the thumbnail
cache through the admin UI (or remove the corresponding `denoise/` cache) to
regenerate existing outputs. See the
[deployment guide](docs/deployment.md#图像降噪后端与-nafnet-模型可选) and
[NAFNet backend notes](docs/denoise-nafnet-deployment.md) for backend
selection, reference timings, permissions, and troubleshooting.

## Smart tagging (optional)

Smart tagging analyzes photos entirely on the host with three local models —
nothing leaves the machine:

- **Scene tags** — CLIP ViT-B/32 zero-shot classification against a built-in
  two-level prompt hierarchy: 9 major categories (nature, plants, city,
  people, interiors, food, animals, vehicles, documents) and 43 minor
  categories, stored with a confidence score.
- **Person count** — YOLO11n detects the people in each photo.
- **Face clustering** — SCRFD detects faces and an ArcFace model
  (`w600k_mbf`) produces 512-d embeddings; a greedy cosine-similarity pass
  clusters the same person across photos. Clusters get stable IDs
  (`P001`, …), can be renamed on the People page, and are not merged
  automatically.
- **Face quality gate** — three filters drop detections that cannot identify
  anyone reliably: a landmark geometry gate rejects extreme profiles,
  back-of-head shots and collapsed keypoints (yaw + vertical-structure
  checks), a tiny-low-confidence gate rejects minuscule object false
  positives such as lanterns (area AND confidence conditions, keeping
  high-confidence small faces), and a CLIP semantic gate rejects non-real
  faces such as statues, murals, dolls and masks. Rejected detections stay in
  the database but never enter clustering or the People page; thresholds were
  calibrated with a library-wide probe and manual crop review (design doc §10).

The results surface across the UI:

- **People page** (`/people`, top-nav entry): cluster list with face
  thumbnails; each cluster's photos are grouped by year/month and labeled
  with their gallery and folder.
- **Scene filter** in the browse toolbar: major/minor dropdowns computed from
  the current folder's statistics. The selection lives in the URL query
  (`?scene_major=…&scene_minor=…`) and filters both images and subfolders
  (folder cards show a matching-photo count).
- **Search** accepts the same scene filters plus a date range; the keyword
  becomes optional, so scene/date-only filtering is possible.
- **Admin overview** shows a tag-distribution panel with per-category counts.

### When tagging runs

Tagging and thumbnail generation share one decoder: regular images
(JPEG/PNG/HEIC, …) go through Pillow with EXIF orientation correction,
while RAW files (`.orf`, `.cr2`, `.nef`, `.arw`, …) go through rawpy —
the camera's embedded JPEG preview is used when present, with a full
demosaic fallback. Models always receive the oriented, full-resolution
RGB image and downsample internally.

- **On import** — when `enabled` and `scan_on_import` are on and the models
  are in place, the server's background scanner tags each newly added or
  changed photo synchronously in the same pass (unchanged files never reach
  the models). A per-photo failure is recorded as `tag_error` and never
  blocks the scan. With `cluster_on_import` on (default), a successful scan
  ends with one incremental face clustering pass, so new people show up on
  the People page without running the CLI. Note that the standalone
  `myphoto rescan` CLI command does not run models — use `myphoto tag run`
  for command-line tagging.
- **Batch backfill** — tag an existing library (or retry failures) with the
  CLI below. Runs are resumable: already-tagged and unchanged photos are
  skipped; `--force` re-tags everything in the selected scope.

```bash
myphoto tag status                                              # per-gallery tagged/pending/failed + "models ready"
myphoto tag run [--gallery G] [--folder SUBPATH] [--force] [--retry-failed]  # tag pending photos, then auto-cluster;
#   --retry-failed retries only past failures (tag_error set), mutually exclusive with --force
myphoto tag cluster                                             # manual incremental re-cluster (scans already auto-cluster)
myphoto tag relabel                                             # re-derive scene tags from stored embeddings (no vision model runs)
myphoto tag gc [--include-named]                                # delete orphaned person clusters
myphoto tag face-refresh                                        # quality-gate backfill: dry-run status breakdown (no writes)
myphoto tag face-refresh --apply --recluster                    # rewrite face rows, back up DB, then rebuild all clusters
myphoto tag face-refresh --reapply-gates                        # re-judge stored rows with new gate rules, no models (dry-run)
myphoto tag face-refresh --reapply-gates --apply --recluster    # apply re-judgement and rebuild clusters (backup first)
myphoto tag merge-candidates                                    # list cluster pairs that may be the same person (read-only)
myphoto tag merge SOURCE TARGET [--apply]                       # merge two clusters after manual review (backup first)
myphoto tag audit-clusters                                      # list low-cohesion chain clusters (read-only)
myphoto tag dissolve CLUSTER_ID [--apply]                       # dissolve a junk cluster after manual review (backup first)
```

### Model deployment requirements

The inference backend is selected by `[tagging] device`, which accepts three
values — `auto` (default, auto-detect), `cpu`, and `cuda` — mapping to two
loading plans, each for a different scenario:

- **OpenVINO plan — the default when no NVIDIA GPU is present.** It is used
  when `auto` finds no CUDA or when `device = "cpu"` is set explicitly: the
  CLIP visual tower and YOLO run on OpenVINO, which itself probes for an
  Intel integrated GPU (GPU when available, CPU otherwise; validated on an
  Intel i5-11320H with Iris Xe), while the two face models run on ONNX
  Runtime CPU. CPU-only works, just more slowly. Reference throughput on
  that hardware: about 350 ms per photo including decode and disk IO — a
  2,923-photo library tagged in 17 minutes with zero failures (576 faces →
  269 clusters), i.e. roughly an hour per 10k photos.
- **CUDA plan — the accelerated option for NVIDIA GPUs.** Once
  `onnxruntime-gpu` is installed and a CUDA environment is in place, `auto`
  selects this plan when it detects `CUDAExecutionProvider`, or set
  `device = "cuda"` explicitly. The four hot-path models — the CLIP visual
  tower, YOLO, and the two face models — all run through
  `CUDAExecutionProvider` (with CPU fallback). The CLIP text tower is
  deliberately kept on OpenVINO CPU: scene matching uses a fixed list of 85
  prompts, so the text tower runs once as a batch at model load time and its
  embedding matrix is cached; per-photo classification is then just a matrix
  multiply of the visual embedding against that matrix, never calling the
  text tower again. Since it runs only once per process, moving it to CUDA
  would not improve per-photo throughput at all, while costing an extra CUDA
  session and another model file to maintain. If `cuda` is requested but
  unavailable, startup logs explain how to fix the environment; tagging
  stays disabled while the server itself starts normally. The mutually
  exclusive ORT package swap, CUDA/cuDNN prerequisites, and verification
  steps are documented in [docs/deployment.md](docs/deployment.md).

Model requirements per plan. The weights themselves are **not tracked by
git**. Place them under `[tagging] models_dir` (default `backend/models/`,
resolved relative to `config.toml`). Before enabling tagging, the tagger
checks every path required by the selected plan and logs any missing one:

- **Shared by both plans (~730 MB):**
  - `clip-ov/text.xml` + `text.bin` — CLIP text tower, OpenVINO IR, ~121 MB
  - `clip-vit-base-patch32/` — HF tokenizer/processor configs (includes the
    `pytorch_model.bin` shipped with the snapshot; not loaded at runtime), ~580 MB
  - `yolo11n.onnx` — YOLO11n (COCO person class), ~10 MB
  - `insightface/det_500m.onnx` — SCRFD 500m face detector, ~2.5 MB
  - `insightface/w600k_mbf.onnx` — ArcFace recognition model, ~13 MB
- **Additionally required by the OpenVINO plan:** `clip-ov/visual.xml` +
  `visual.bin` (CLIP visual tower, OpenVINO IR, ~168 MB) — about **900 MB**
  in total.
- **Additionally required by the CUDA plan:** `clip-onnx/visual.onnx`
  (CLIP visual tower ONNX, ~350 MB, exported via
  [scripts/export_clip_onnx.py](scripts/export_clip_onnx.py)) — about
  **1.1 GB** in total.

The full layout looks like this (the tagger checks exactly these paths):

```text
backend/models/
├── clip-ov/
│   ├── visual.xml + visual.bin     # CLIP visual tower, OpenVINO IR (~168 MB; OpenVINO plan)
│   └── text.xml + text.bin         # CLIP text tower, OpenVINO IR (~121 MB; both plans)
├── clip-onnx/
│   └── visual.onnx                 # CLIP visual tower ONNX (~350 MB; CUDA plan only, via scripts/export_clip_onnx.py)
├── clip-vit-base-patch32/          # HF tokenizer/processor configs + pytorch_model.bin (~580 MB)
├── yolo11n.onnx                    # YOLO11n (COCO person class), ONNX (~10 MB)
└── insightface/
    ├── det_500m.onnx               # SCRFD 500m face detector (~2.5 MB)
    └── w600k_mbf.onnx              # ArcFace w600k recognition model (~13 MB)
```

Provenance: YOLO11n exported from Ultralytics;
`openai/clip-vit-base-patch32` converted to OpenVINO IR; the two InsightFace
files come from the official InsightFace model zoo (same source as the
`buffalo_l` pack). Their licenses differ — see
[THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).

Notes:

- The Python dependencies install with the normal
  `pip install -e ".[dev]"` (NumPy, OpenVINO, onnxruntime, InsightFace,
  OpenCV, Transformers). **`openvino` is pinned to 2024.6.0** — newer
  2026.x releases break its API — and do not install `optimum`, which pulls
  in an incompatible OpenVINO.
- PyTorch is intentionally **not** a dependency: inference runs on
  OpenVINO/onnxruntime and Transformers is used only for `CLIPProcessor`
  (PIL/numpy preprocessing). On a torch-free host Transformers prints an
  advisory `PyTorch was not found …` warning at import — it is harmless, the
  tagger suppresses it automatically, and installing torch (a multi-GB CUDA
  wheel) just to silence it is unnecessary.
- Models **load lazily** on first use and stay resident; starting the web
  server never loads them.
- If the model files are missing, the server still starts normally: scan-time
  tagging switches off with a log line and every other feature works. After
  copying the files into place, run `myphoto tag status` to verify — it
  prints `models ready: yes` on its first line once every file required by
  the selected plan is in place.
- To disable tagging entirely (e.g. on a low-resource host), set
  `enabled = false` in the `[tagging]` section of `config.toml`. The expanded
  deployment walkthrough (mirror setup, package mirror tips, CUDA setup)
  lives in [docs/deployment.md](docs/deployment.md) (in Chinese).

### Privacy

Face embeddings are biometric data. They are stored inside
`<data_dir>/app.db` — never upload that database to a public location, and
remember its backups contain face vectors. All inference is local; the
software makes no network calls to any AI service.

## Data & backups

Runtime data lives under `[app] data_dir`. The `config.toml` generated on
first run omits this key, so by default it is the project root (the directory
containing `config.toml`); set `data_dir = "db"` in `[app]` yourself to get a
`db/` layout (this project's own development checkout does that):

- `<data_dir>/app.db` — users, galleries, metadata, audit log, LUT enable/label/sort metadata, smart tags plus image/face embeddings and person clusters (face embeddings are biometric data — keep backups private; back this up).
- `<data_dir>/.cache/thumbnails/` — on-disk image cache (thumbnails, full-size RAW renders, and denoise variants under `denoise/`); fully rebuildable and need not be backed up.
- `<data_dir>/luts/<group>/*.cube` — optional filter LUT files; metadata (enabled, label, sort_order) lives in `app.db`, add new `.cube` files here and use the admin "rescan" button.
- `config.toml` — includes `jwt_secret` (back this up).

To back up an installation, copy `<data_dir>/app.db` (default: `app.db` in
the project root) and `config.toml`. Stop the server first (or use
SQLite-safe backup tooling) for a consistent snapshot. Your original photos
live in the gallery roots and are only ever moved between a root and its
`.trash/` directory (delete and restore).

## Upgrading

```bash
git pull
pip install -e ".[dev]"
pnpm --dir frontend build
# restart myphoto serve
```

On startup the backend creates any missing tables and adds missing columns to
existing tables automatically (lightweight `ALTER TABLE ... ADD COLUMN`
migrations). Back up `<data_dir>/app.db` (default: `app.db` in the project
root) before upgrading anyway.

Tagging preprocessing optimization (2026-11): CLIP inputs are now
pre-downscaled in code, and large JPEGs decode at DCT half resolution
(shortest-edge floor 1600px); model weights and the tag taxonomy are
unchanged. New photos automatically use the new pipeline. If you want every
stored image embedding to be byte-comparable with the new geometry, back up
first and run `myphoto tag run --force` once (skipping it is harmless —
`relabel` still works on the existing embeddings).

## Development

```bash
# backend with auto-reload (watches backend/ only)
myphoto serve --reload

# frontend dev server (Vite; proxies /api -> http://127.0.0.1:8080)
cd frontend && pnpm dev
```

- Backend tests: run `pytest` from the repo root (suite under
  `backend/tests/`); on multi-core machines pass `-n auto` to parallelize
  (pytest-xdist, ~40s vs ~135s serial for the full suite). Default stays
  serial to keep single-test debugging simple.
- Frontend tests: `cd frontend && pnpm test` (Vitest).
- `pnpm build` runs `vue-tsc --noEmit` before bundling, so it doubles as the
  typecheck gate. `pnpm preview` serves `frontend/dist/` locally on port 4173
  for verifying production builds only — it is not a public-facing server.

## Deployment

See [docs/deployment.md](docs/deployment.md) (in Chinese) for LAN HTTP with
the shipped Caddyfile, public-domain HTTPS with automatic certificates,
process persistence, firewall notes, and deploying denoise engines and
smart-tag model files.

## License

This project's own code is released under the MIT License — see
[LICENSE](LICENSE). The smart-tag model weights are not tracked in git and
ship under their own, more restrictive licenses: notably **AGPL-3.0** for
YOLO11n and a **non-commercial research-only** term for the InsightFace
pretrained models (CLIP itself is MIT). Before redistributing the app or
using it commercially, read [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)
(in Chinese) for the full component and model license list.

## Design documents

See `docs/superpowers/specs/` for design specs and `docs/superpowers/plans/`
for phase plans. The smart-tag subsystem (data model, tagging pipeline,
clustering) is documented in `docs/tags-upgrade-design.md` (in Chinese).
