# prompt-fs (Personal Google AI Studio Fork)

[![Tests](https://github.com/Aku2024/prompt-fs/actions/workflows/test.yml/badge.svg)](https://github.com/Aku2024/prompt-fs/actions/workflows/test.yml)

> **Heads up:** This is a personal fork of [`ishanshaji/prompt-fs`](https://github.com/ishanshaji/prompt-fs), heavily specialized for **Google AI Studio** with experimental automation and local command execution.
>
> - **Looking for a general-purpose, minimal extension across many AI chat sites?** Use upstream [`ishanshaji/prompt-fs`](https://github.com/ishanshaji/prompt-fs) instead.
> - **In this fork, only `aistudio.google.com` is actively used and live-tested.** Other chat sites inherited from upstream are **untested here** and may break.

`prompt-fs` is a plain-JavaScript Chrome MV3 side-panel extension that connects a local project folder to an AI chat tab. Core use requires no build step, no API key, and no server. Optional local helpers add command/code execution, RepoRAG search, `pxpipe` image export, Colab remote sandbox control, structured logging, and empirical usage tracking.

![prompt-fs side panel reviewing edits from an AI reply](docs/preview.png)

## What this fork adds over upstream

Most upstream features remain, plus experimental automation built for long Google AI Studio sessions:

- **Auto-serve loop** — Polls AI Studio replies for `READ_FILE:`, `LIST_DIR:`, `RAG_SEARCH:`, and enabled `RUN_CMD:`/`RUN_CODE:` requests, sends results back, and handles token-threshold wrap-up/continuation.
- **Auto-recover** — Detects chat errors and retries or pauses safely; tracks concurrent per-tab sessions.
- **Opt-in Auto-apply edits (`#opt-auto-apply`)** — Creates/uses an in-place `prompt-fs/auto-*` git branch (preserving pre-existing uncommitted changes), applies clean `FILE:` edits automatically, commits each turn, and replies `APPLIED`/`FAILED` to the chat.
- **Optional Native Messaging host (`com.prompt_fs.host`)** — Runs guarded `RUN_CMD:`/`RUN_CODE:` locally with secret scrubbing, env stripping, optional `dcg` gate, and Windows `.bat` install/uninstall scripts.
- **RepoRAG integration** — Serves `RAG_SEARCH:` queries through the local host when `.rag_index/` is present.
- **Colab remote sandbox** — Official Colab CLI integration (`COLAB_START:`, `COLAB_SYNC`, `COLAB_STOP`, `RUN_CMD@colab:`, `RUN_CODE@colab:`) with profile, idle-reaper, and CU caps.
- **`pxpipe` integration** — Optional server-free export via the Native Messaging host or local HTTP bridge (`127.0.0.1:47822`).
- **Diagnostics & usage ledger** — Structured client/host JSONL logging with secret redaction and an empirical AI Studio usage meter ledger (Phase A).
- **AI Studio DOM hardening** — Shadow-DOM traversal (`closestAcrossShadow`), `ms-chat-turn` pruning, `MutationObserver` + fallback polling for throttled background tabs, and failure-only `sendDiag` / `agent.rpc_slow` telemetry.

## Supported chat sites (status in this fork)

All origins below remain in `src/sites.js` and `manifest.json` (`optional_host_permissions`), but only Google AI Studio is maintained here:

| Site | Host | Status in this fork |
| --- | --- | --- |
| Google AI Studio | `aistudio.google.com` | **Actively used and tested live** |
| Gemini | `gemini.google.com` | Inherited — **untested** |
| ChatGPT | `chatgpt.com`, `chat.openai.com` | Inherited — **untested** |
| Claude | `claude.ai` | Inherited — **untested** |
| DeepSeek | `chat.deepseek.com` | Inherited — **untested** |
| Microsoft Copilot | `copilot.microsoft.com` | Inherited — **untested** |
| Mistral Le Chat | `chat.mistral.ai` | Inherited — **untested** |
| Grok | `grok.com` | Inherited — **untested** |
| Perplexity | `www.perplexity.ai` | Inherited — **untested** |

If you want reliable support for non-AI Studio sites, use upstream [`ishanshaji/prompt-fs`](https://github.com/ishanshaji/prompt-fs) or use **More tools → Read selection** / manual paste.

## Safety & honest behavior notes

Unlike upstream's strictly manual review-only model, this fork includes **opt-in automation**:

- **File writes:**
  - By default (with **Auto-apply edits** unchecked), nothing is written until you review diffs and click Save. Backups and multi-batch undo protect manual writes.
  - When **Auto-apply edits** (`#opt-auto-apply`) is enabled, clean `FILE:` edits are written and committed automatically on an in-place `prompt-fs/auto-*` git branch.
- **Command & code execution:**
  - Off by default. When enabled via the Native Messaging host (`com.prompt_fs.host`), `RUN_CMD:` and `RUN_CODE:` execute locally under your user account.
  - Guarded auto-run (`opt-exec-auto`) intentionally runs guard-passing commands automatically for trusted repos. Server-side `dcg` checks run unless bypassed by a manual click (`userApproved: true`). **Do not enable this on untrusted chats or repos.**
- **Secrets & drafts:**
  - Possible secrets start unticked and pause Auto-serve unless overridden per folder.
  - Non-empty chat drafts block auto-fill/auto-send.
- **Network / external tools:**
  - Core extension code makes no external API calls of its own.
  - Optional features can talk to local helpers (`com.prompt_fs.host`, `pxpipe` HTTP bridge on `127.0.0.1:47822`) or invoke external CLIs installed on your machine (Colab CLI, RepoRAG) when you explicitly turn them on.

## Install locally

1. Clone or download this repository (or extract `prompt-fs.zip` built via `npm run package`).
2. Open `chrome://extensions` and turn on **Developer mode**.
3. Click **Load unpacked** and select the folder containing `manifest.json`.
4. Open Google AI Studio (`aistudio.google.com`) and click the **prompt-fs** toolbar icon or press **Alt+Shift+P**.
5. Optional (Windows only, requires Node.js >= 20):
   - **Native Messaging host** (`RUN_CMD:`, `RUN_CODE:`, RepoRAG, Colab, JSONL logs, usage ledger): run `scripts/install-host.bat` (generated `scripts/com.prompt_fs.host.json` and `scripts/prompt-fs-host.bat` are gitignored).
   - **Optional `pxpipe` HTTP bridge**: run `scripts/install-pxpipe-bridge.bat` or `npm run pxpipe-bridge`.

After editing extension files, reload the extension in `chrome://extensions`, refresh the chat tab, and reopen the side panel.

## Permissions & local data

- **Manifest permissions:** `activeTab`, `scripting`, `clipboardWrite`, `storage`, `sidePanel`, `nativeMessaging`.
- **Optional host permissions:** Only the exact chat hosts listed in `src/sites.js`.
- **Stored data:**
  - Browser-side: linked folder handle, settings, and recovery/undo history in extension storage / IndexedDB.
  - Host-side (when Native Messaging host is installed, Windows):
    - Logs: `%APPDATA%\prompt-fs\logs\` (JSONL, secret-redacted; `sanitizeLogData` drops sensitive keys and truncates objects at `depth >= 3`).
    - Usage ledger: `%APPDATA%\prompt-fs\usage\events-YYYY-MM.jsonl`.

## Limits

- UTF-8 text files only (binary files refused).
- Limits from `src/shared.js`: 500 KB per file, 25 MB eager scan budget, 2 MB per response/context, up to 100 file updates per batch.
- Large folders (> 400 shareable files) scan breadth-first in lazy mode (capped at 3,000 indexed files, 3,000 directories, 50,000 entries, 20 levels; **Select All** hydrates up to 300 uninspected files).
- Recovery history retains up to 20 batches or 20 MB.
- `npm test` runs in Node `vm`; live browser DOM timing, Chrome background-tab timer throttling, and Native Messaging behavior must be checked manually after reloading in Chrome.

## Repository layout

```text
manifest.json       MV3 manifest, permissions, and optional chat hosts
service-worker.js   Toolbar action: opens side panel and injects chat helper
sidepanel.html      Side panel entry (loads src/* scripts in order)
src/sites.js        Supported chat host list and agent injection order
src/shared.js       Limits, path/secret checks, directive parsers, exec guard
src/replies.js      Reply/thought extraction, token reading, error detection
src/agent.js        In-page helper: fill, submit, shadow-DOM traversal, sendDiag
src/context.js      .gitignore rules, folder tree, prompt builders
src/diff.js         Line diff rendering for manual review
src/edits.js        DELETE: and SEARCH/REPLACE block application
src/logger.js       Structured logger, redaction, perf tracking, flush/retry
src/store.js        IndexedDB / extension storage helpers
src/panel.js        Side panel UI, Auto-serve/recover/apply, Colab, usage, diagnostics
src/panel.css       Side panel styles
scripts/            Optional Native Messaging host, pxpipe bridge, Windows .bat helpers
tests/              Node vm test suites (tests/*.test.cjs)
AGENTS.md           Durable architecture map and invariants for coding agents
```

## Development & packaging

Requires **Node.js >= 20** only for tests and optional local helpers. Plain JavaScript, **no build step**.

```sh
# Run all test suites (bridge, colab, exec, extension, git, logger, usage)
npm test

# Package committed extension files into prompt-fs.zip (excludes scripts/ and tests/)
npm run package
```

`npm run package` runs `git archive HEAD` — commit any changes you want included first. Host helper tests skip automatically when running against the packaged ZIP (since `scripts/` is excluded).

## Notes

- See [`AGENTS.md`](AGENTS.md) for durable architecture notes and invariants.
- See [`CHANGELOG.md`](CHANGELOG.md) for earlier release history.
- Released under the [MIT License](LICENSE), originally created by [`ishanshaji`](https://github.com/ishanshaji/prompt-fs).
