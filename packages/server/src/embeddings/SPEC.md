---
id: submodule-server-embeddings
type: submodule-design
status: active
title: Server local embeddings and Jina daemon lifecycle
parent: module-server
tags: [server, embeddings, jina, rag, installation, release-manifest]
---

## Responsibility

Lifecycle management, fault tolerance, and health monitoring of the local Jina embeddings server daemon for vector search,
RAG pipelines, and code retrieval operations.

## Architecture and Ports

- **Port:** Defaults to `9085` (`http://127.0.0.1:9085`).
- **Model contract:** The fixed catalog currently selects `jina-embeddings-v2-base-code`, 768 dimensions with L2 normalization. A catalog/model change is never silent: existing indexes remain available, and the host marks reindexing as required when dimensions or model identity change.
- **Managed installation:** Hermes/Jina artifacts are installed on demand from a versioned release manifest. The manifest is signed and includes platform artifact URLs, SHA-256 hashes, auxiliary files, runtime requirements, model identity, dimensions, and normalization contract. Downloads use per-version staging, verify signature and hashes before activation, and promote atomically under the user-owned Hermes data directory; the active version remains intact on failure.
- **Platform scope:** The installation contract covers Windows, Linux, and macOS. `germes.exe` is the current Windows artifact name; other platform names and package formats are release-manifest data, not hard-coded into the embedding lifecycle.
- **Environment Discovery:** The managed installation is preferred. Development discovery remains an explicit fallback through `HERMES_HOME`, `HERMES_PATH`, `JINA_EMBEDDINGS_DIR`, and local repository paths; fixed developer-machine paths are not an installation contract.
- **Startup invariant:** `createServer()` always attempts to start or attach to the local Jina server before exposing the host. A missing runtime, dependency, or failed health check is logged and leaves the host available in degraded mode; a later health watcher/retry can recover it.
- **Heartbeat & Resiliency:** Health endpoint `/health` polled at 5,000ms intervals with a 3,500ms tolerant timeout. Auto-heal triggers exclusively after 3 consecutive failures to prevent false negatives during heavy tensor inference.
- **Process Termination:** Windows process tree termination uses `taskkill /PID <PID> /T /F` to prevent orphan Uvicorn/Torch workers; Unix-like platforms use the corresponding managed process-group termination.

## GPU preference

- The daemon selects ONNX providers with `JINA_GPU_VENDOR`: `auto` (default), `amd`/`rx580`/`radeon`, `vulkan`/`webgpu`, `nvidia`/`cuda`, `apple`/`coreml`, or `none`/`cpu`. Only CPU is a fallback; an explicit vendor never selects a different vendor's GPU.
- ONNX Runtime has no native Vulkan EP. `onnxruntime-ep-webgpu` is registered at startup as a plugin EP; Dawn uses Vulkan on Linux and D3D12 on Windows. `auto` order is MIGraphX → ROCm → DirectML → CUDA → CoreML → WebGPU, so an RX 580/Polaris (`gfx803`) on Linux — unsupported by current ROCm — naturally lands on WebGPU/Vulkan via RADV. `vulkan` pins that path; `rx580` allows AMD native EPs first and Vulkan second. A session with the plugin uses `add_provider_for_devices` instead of a `providers` list.
- `/health` reports the actual session provider and `gpu` flag. `gpu: false` means CPU fallback; the daemon raises `max_chars` to 16000 and `BATCH_SIZE` to 16 on GPU, and restores 8000/8 on fallback.
- `jinaServerManager.start()` forwards `JINA_GPU_VENDOR` from the host environment to the spawned daemon. Set it in the host environment to pin the device used by both indexing and query-time embeddings; both paths share the same HTTP endpoint.
- `EMBEDDINGS_PORT` is forwarded by the manager; the daemon currently binds the fixed port `9085`.

## Reindex consumption

- `scripts/rag-reindex.ts` is the writer of `l2j_embeddings_cache`: one row per `l2j_chunks.id` (`cache_key`), storing the model name, dimension, and an L2-normalized `Float32Array` blob. The full chunk text stays in SQLite and FTS5; only the embedding input is truncated to `HERMES_EMBEDDING_TEXT_CHARS` (default 512) to keep CPU inference tractable.
- Vectors come from `POST /api/embeddings` at `EMBEDDINGS_URL` (default `http://127.0.0.1:9085/api/embeddings`), in batches of `HERMES_EMBEDDING_BATCH` (default 256; measured optimal for the Vulkan/RX 580 path). A response with a different count or dimension is an error, not a partial success.
- Reindexing a changed file deletes its old cache rows in the same transaction that replaces its chunks. A final backfill pass embeds any chunk of the project that still has no cache row, so an existing lexical-only index converges without a manual migration.
- A cached row with a different model or dimension aborts the run: this is the script-level expression of `reindexRequired`. `HERMES_SKIP_EMBEDDINGS=1` or `--no-embeddings` opts out and keeps the lexical-only path.
- This section owns writing the cache. Query-side vector fusion is a separate retrieval concern and is not implied by a populated cache.

## Decisions

- **Vulkan over ROCm for Polaris.** ONNX Runtime has no native Vulkan EP, and current ROCm/MIGraphX do not support `gfx803` (RX 580/Polaris). The WebGPU plugin EP is the only native path on that hardware: Dawn uses Vulkan on Linux and D3D12 on Windows, so one selection path covers both without a vendor SDK.
- **Provider choice is explicit; CPU is the only fallback.** `JINA_GPU_VENDOR` never silently crosses vendors. `auto` prefers native AMD EPs and falls through to WebGPU; `gpu: false` in `/health` is the authoritative signal of degradation.
- **The reindex is the sole cache writer.** Retrieval semantics are deliberately unchanged by a populated cache. Vector fusion belongs to a separate retrieval decision, not to this module.
- **Batch 256 is the measured default.** Vulkan/RX 580 benchmarks ranged from 9.9x to 23.9x over CPU across representative shapes; the larger batch amortizes launch overhead.

## Verification

- Provider contract: `/health` must report `WebGpuExecutionProvider` and `gpu: true` on a Vulkan-capable host. Any other value means CPU fallback and is actionable.
- Embedding contract: 768 dimensions, L2 norm 1.0. A response with a different count or dimension fails the reindex instead of producing partial cache rows.
- Index conservation: after a full backfill, `l2j_chunks`, `l2j_chunk_fts`, and `l2j_embeddings_cache` row counts match. Validated at 7,934 each.
- Regression gate: `rag-benchmark-suite.ts` after any reindex or engine change. Current baseline: Hit Rate 82%, Precision 61%, MRR 0.79, 71% token savings. Precision is below the 65% target; tracked below, not a regression from this change.
- Code gates: `typecheck`, `typecheck:root`, `check:seams`, reindex unit test, and lint on changed files.

## Deferred work

- **Unversioned daemon (highest risk):** `apps/cli/dist/api_embeddings.py` is ignored by `dist/` and has no source in the repo. Reinstalling the Hermes/Jina package discards the WebGPU integration. Promote it to a versioned source copied into `dist` by the build, or move provider selection into the managed release manifest.
- Ship `onnxruntime-ep-webgpu` with the managed installation. Today it is installed ad hoc in `jina-env`; a fresh environment silently falls back to CPU.
- GPU residency: keep `last_hidden_state` on device and pool via IO binding; the current path reads back before pooling.
- Raise `HERMES_EMBEDDING_TEXT_CHARS` above 512 only when the index is rebuilt with the wider input (the model accepts 8,192 tokens).
- Fuse lexical FTS5 with cosine similarity through RRF in `code_search`; this is the main lever for the 61% precision.
- Query embedding cache, INT8 quantization, AST-boundary chunking, and `EMBEDDINGS_PORT` support (the daemon still binds a fixed `9085`).
- Expose inference latency per provider in `/health` so silent CPU fallback is observable.

## Post-mortem: concurrent reindex lock

- A GPU backfill failed with `database is locked`. Killing the `timeout` wrapper left the child `bun scripts/rag-reindex.ts` alive, so two writers held `hermes.db` at once; the retry only recognised `err.code === "SQLITE_BUSY"`.
- The retry now also recognises `ERR_SQLITE_BUSY` and the lock message, with nine backoff attempts. Before restarting a reindex, verify no orphan process or `fuser` handle remains on the database. Re-running converged without data loss because unchanged files are skipped and the final backfill fills missing rows.

## Public surface

- `JinaServerManager.getInstance()`: Returns the singleton instance for lifecycle management.
- `createServer()`: Always attempts Jina startup/attach before exposing the host; failure is degraded, not fatal.
- `getInfo()`: Reports status, port, uptime, latencies, GPU acceleration and engine metadata.
- `start()` / `stop()` / `restart()`: Controls daemon process lifecycle.
- `testIntegrity()`: Generates 768d sample vector to validate L2 normalization and roundtrip latency.

## Installation and upgrade invariants

- Installation is user-scoped and requires no administrator privileges by default. It must not overwrite an active version before verification succeeds.
- Runtime/model updates preserve existing databases and versions for rollback. If the embedding contract changes, the host exposes `reindexRequired`/equivalent state rather than silently mixing vector spaces.
- The manifest signature and file hashes are trust gates; a failed download, signature, hash, extraction, or health check leaves the previous active installation untouched and produces an actionable diagnostic without exposing secret-bearing URLs or raw process errors to the browser.
- The installer owns artifact acquisition and activation; `JinaServerManager` owns process lifecycle and health. The UI consumes host status and commands only.

## Boundary

- **Allowed dependencies:** `node:child_process`, `node:fs`, `node:os`, `node:path`, `@thinkrail/contracts`, `@thinkrail/shared`.
- **Forbidden reaches:** Web client (`apps/web`) must never access the raw embedding daemon directly; all traffic passes through contracts and RPC. Installers and release mirrors are not imported by the browser.
