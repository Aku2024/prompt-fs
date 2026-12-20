# Agent Instructions — `prompt-fs`

Durable big-picture guide. Avoid adding volatile line counts, commit SHAs, or exact test totals here — check `git status`, `git log -n 10 --oneline`, and `npm test` for live state.

## What This Repo Is

- Chrome MV3 side-panel extension paired with a local Node Native Messaging host (`com.prompt_fs.host`).
- Plain JavaScript, **no build step**, Node >= 20.
- Links a local project folder to AI chat web apps (AI Studio, Gemini, ChatGPT, Claude, etc.) to share files, run an Auto-serve loop (`READ_FILE`, `LIST_DIR`, `RAG_SEARCH`, `RUN_CMD`/`RUN_CODE`, optional Colab sandbox), review/apply edits, and recover from chat errors.

## Architecture Map

Scripts load in `sidepanel.html` in order: `sites` → `shared` → `logger` → `diff` → `edits` → `context` → `store` → `panel`.

- **`manifest.json` / `service-worker.js`** — MV3 permissions, optional host permissions for supported chat sites, opens side panel and injects agent scripts.
- **`src/sites.js`** — Supported chat site definitions and injection targets.
- **`src/shared.js`** — Shared pure logic: limits, path/secret checks (`SECRET_SCRUB_RES`, `secret`), `FILE:`/`READ_FILE`/`LIST_DIR`/`RAG_SEARCH`/`RUN_CMD`/`RUN_CODE`/`COLAB_*` parsing, and `evaluateExecGuard`.
- **`src/replies.js`** — Reply DOM extraction, thought-block filtering, code/file/exec parsing, token usage reading, and multi-layer error detection.
- **`src/agent.js`** — In-page helper injected into chat tabs: `fill`, `submitChatBox`, `latest`, `status`, shadow-DOM traversal/button detection, and failure diagnostics (`sendDiag`).
- **`src/context.js`** — Prompt builders for shared context, `pxpipe`, exec/batch results, wrap-up, continuation, and auto-apply feedback.
- **`src/diff.js` / `src/edits.js`** — Review diff rendering and `DELETE:` / `SEARCH/REPLACE` edit application.
- **`src/logger.js`** — Structured client logger with secret redaction, depth truncation, p95 perf tracking, and batched flush/retry to the host.
- **`src/store.js`** — IndexedDB / extension storage helpers.
- **`src/panel.js` / `src/panel.css`** — Side-panel UI, lazy BFS folder scan, Auto-serve / Auto-recover loops, concurrent per-tab sessions, Auto-apply git-branch mode, Colab bar, usage meter UI, and diagnostics panel.
- **`scripts/prompt-fs-host.cjs`** — Native Messaging stdio host: workspace roots, guarded `exec`/`kill` (with server-side `dcg` gate and env scrubbing), `ragStatus`/`ragSearch`, git auto-branch helpers, Colab CLI sandbox lifecycle/caps, JSONL logging (`%APPDATA%\prompt-fs\logs\`), and usage ledger (`%APPDATA%\prompt-fs\usage\events-YYYY-MM.jsonl`).
- **`scripts/pxpipe-shared.cjs` / `scripts/pxpipe-bridge.cjs`** — Optional `pxpipe` helpers and local HTTP bridge.
- **`tests/*.test.cjs`** — Node `vm` test suites covering bridge/UI, exec/guards/RAG, Colab, git auto-apply, logger, usage meter, and extension manifest/packaging.

## Commands

- **Run all tests:** `npm test` (runs `node --test` across all `tests/*.test.cjs`).
- **Package extension:** `npm run package` (runs `git archive HEAD` — ships **committed** files only and **excludes `scripts/`**).
- **Local-only generated files (gitignored):** `scripts/com.prompt_fs.host.json`, `scripts/prompt-fs-host.bat`, `gemini-paste/`, `gemini-pxpipe/`.

## Durable Invariants & Gotchas

- **Guarded auto-run policy:** `opt-exec-auto` intentionally runs guard-passing commands automatically in trusted repos. Do **not** tighten or remove auto-run for guard-passing commands; guard fixes should reduce false positives only and must stay fail-closed. Server-side `dcg` runs in `handleExec` unless `userApproved: true` from a manual click.
- **Safety defaults:** Manual file edits stay reviewed with backup/undo protection; opt-in `#opt-auto-apply` isolates edits on an in-place `prompt-fs/auto-*` git branch and commits per turn without disturbing pre-existing dirty files. Possible secrets start unticked; non-empty drafts block auto-fill/auto-send.
- **Logger truncation:** `src/logger.js` `sanitizeLogData` returns `'[max-depth]'` at `depth >= 3` and drops keys matching `OMIT_KEY_RE`. Keep diagnostic payloads (like `sendDiag`) flat and free of raw DOM text or secrets.
- **Shadow DOM in `src/agent.js`:** AI Studio wraps controls and turns in shadow roots; use `closestAcrossShadow()` instead of plain `closest()` across shadow boundaries, and prune `ms-chat-turn` subtrees during document-wide scans so large chats stay responsive.
- **Live-browser gaps:** `npm test` runs in Node `vm`; DOM timing, background-tab timer throttling, and Native Messaging interactions require reloading the unpacked extension/host in Chrome to verify live.

## Codebase Search Efficiency (RepoRAG MCP)

If `.rag_index/` is present, use the `reporag` MCP server:

- **Conceptual, architectural, or cross-file questions:** call `reporag_search` (`repo_path: "<repo-root>"`, `top_k: 12`, `rerank: true`) **before** broad `rg` or multi-file reading sweeps.
- **Exact symbols, literals, or regex:** use `rg` directly.
- **Freshness:** check with `reporag_status`. After substantial edits, refresh incrementally with `reporag_index` (`force: false`). Never pass `force: true` unless explicitly requested.
