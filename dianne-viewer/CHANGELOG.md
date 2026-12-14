# Changelog — dianne-viewer

All notable changes to `dianne-viewer` will be documented in this file.
The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added
- Settings → **RGB processing** (None / Macenko STQ / TCGA / GTEX): display-only stain normalization of RGB tiles; slide stain estimated once from a low-res overview.
- **ROI** toolbar button (off by default — Settings → Experimental → Enable ROI; available: `create_viewer` auto-creates an ROI-only subtile function when `run_subtile_inference_fn` is None; `js/roi.js`): draw/resize/move a red frame (≤5000 px per side), then set tile size (px, default 224), input mpp (default `create_viewer(mpp=)` or 0.25) and target mpp and **Compute** — the level-0 crop is resized to the target mpp, tiled and CTransPath subtile features are cached in `<save_path>/.dianne_annotations/.{sample}.{user}.roi/` (`dianne_utils.roi`). **Run ROI subtile** then trains/infers on that ROI only, using the existing annotations. Target mpp is capped so the upscaled ROI stays ≤8000 px per side; **Clear data** unlocks the frame; Esc closes the modal. Endpoints: `/roi_status`, `/roi_compute`, `/roi_clear`, and `roi: true` on `/run_subtile_inference`.
- Settings → **Use local GPU** (off by default; only when the server has no CUDA and the browser has WebGPU): Run and Run subtile execute their windowed-quantile + classifier kernel on the viewing computer's GPU (`js/local_gpu.js`, `/local_gpu/*` endpoints, `ViewerServer._local_gpu_offload`). Features are streamed in channel chunks and cached in the browser; any failure/timeout falls back to the server-side path.
- Sample-ribbon format (OME-TIFF / SVS / NDPI / TIFF / Zarr / DICOM) and storage (☁ cloud / 💾 disk) badges.
- `create_viewer(lazy_samples=True)`: only the first sample opens before the viewer appears; the rest connect in the background (hourglass card, `/sample_status` polled by the ribbon, ⚠ card on failure). `lazy_samples=False` restores open-everything-first (needed for mixed lists where a later sample is multichannel/mono and the first is not).
- Interactive affine aligner modal (Shift+click on **Align**; `js/aligner.js`, `/aligner_*` endpoints), ported from the notebook aligner. Includes an **Autotune** button (coarse-to-fine ECC affine refinement on gradient-magnitude images, so it works across stains such as H&E vs mIF; rejects large drifts; `u` undoes) and a lime hourglass "Loading thumbnails..." indicator.
- Secondary→primary matrices are persisted to `<save_path>/affine/<sample>.affine.csv` (+ `.affine_inv.csv`) after every alignment (aligner, manual shift, auto-align) and loaded on viewer start for any sample with a secondary image; they take precedence over `secondary_matrices`.

### Changed
- **Align** button is shown whenever secondary images are provided (previously required matrices).

## [0.1.0] — 2026-05-31

### Added
- Initial extraction of the interactive viewer from the monolithic DIANNE package into a standalone `dianne-viewer` package.
- `viewer.py` — top-level `create_viewer`, `set_overlay_points`, `clear_overlay_points` factory and overlay API.
- `server.py` — lightweight threaded HTTP tile server (`ViewerServer`, `_ViewerHTTPServer`).
- `tiff.py` — pyramid TIFF reader (`PyramidImage`).
- `monochannel.py` — single-channel WSI tile renderer.
- `multichannel.py` — multi-channel OME-TIFF renderer.
- `zarrtools.py` — Zarr pyramid access utilities.
- `xencells.py` — Xenium cell overlay loaders (`XeniumCells`, `XeniumCellsFast`).
- `xencellsbuilder.py` — Xenium cell data builder.
- `xetranscripts.py` — Xenium transcript overlay loader.
- `parquetcellsbuilder.py` — Parquet-backed cell overlay builder.
- `utils.py` — `viewSTQ` and `viewMIQ` convenience wrappers.
- `pyproject.toml` and packaging metadata for PyPI publication.
