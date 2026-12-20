# prompt-fs

[![Tests](https://github.com/Aku2024/prompt-fs/actions/workflows/test.yml/badge.svg)](https://github.com/Aku2024/prompt-fs/actions/workflows/test.yml)

A Chrome extension that connects AI chat sites to a local project folder.

This repository is a personal fork of [ishanshaji/prompt-fs](https://github.com/ishanshaji/prompt-fs), adapted for **Google AI Studio** with optional automation (Auto-serve, Auto-recover, opt-in Auto-apply git-branch edits, local `RUN_CMD:` / `RUN_CODE:` execution, RepoRAG, `pxpipe`, Colab remote sandbox, logging, and usage tracking). Only Google AI Studio is actively used and tested here. If you want a simpler version across many chat sites, use upstream [ishanshaji/prompt-fs](https://github.com/ishanshaji/prompt-fs).

prompt-fs lives in Chrome's side panel next to your chat. Put project files into your chat draft, then review the AI's changes as red/green diffs and save them to your folder, with undo. No copy-pasting, API key, or local server is needed for core use; optional local helpers add `pxpipe` image export, `RUN_CMD:` / `RUN_CODE:` execution, RepoRAG search, Colab sandbox control, and usage/log storage.

- **The chat site never gets your folder.** Folder access, undo history and backups stay in the extension's own side panel. Only a small helper runs in the chat tab, and it can only fill the message box and read replies.
- **You review changes by default.** Diffs, blocking of files you edited since sharing, multi-batch undo, and backups you can download. Nothing is written until you click Save unless you turn on **Auto-apply edits** (`#opt-auto-apply`), which isolates writes on an in-place `prompt-fs/auto-*` git branch.
- **Picks up where you left off.** The linked folder and undo history survive closing the panel, reloading the tab or restarting the browser.
- **Focused on Google AI Studio.** Other chat sites from upstream are still listed in `src/sites.js`, but they are not tested in this fork.
- **Easy to audit.** Plain JavaScript with no build step and no dependencies. Core extension code makes no remote network requests of its own (optional local helpers and external CLIs only run when you enable them).

![prompt-fs reviewing changes from an AI reply](docs/preview.png)

## Install locally

1. Download and extract the ZIP, or download this repository.
2. In Chrome, open `chrome://extensions`.
3. Turn on **Developer mode**.
4. Click **Load unpacked** and select the folder containing `manifest.json`.
5. Open Chrome's extensions menu and pin **prompt-fs**.
6. Open a [supported AI chat](#supported-ai-chats) and click the prompt-fs toolbar icon, or press **Alt+Shift+P**. The side panel opens beside the chat. You can change the shortcut at `chrome://extensions/shortcuts`.

The extension is installed locally through Developer mode. This package is not a Chrome Web Store listing. Keep the extracted folder in place while the extension is installed.

### Connecting to the chat tab

Clicking the toolbar icon on a chat tab connects prompt-fs to that tab. That one-time access ends when the tab reloads, so after a reload either click the icon again or press **Allow on AI chats** at the top of the panel once. That asks Chrome to let prompt-fs reach the supported chat sites listed below whenever you use the panel. It never gets access to any other site.

If you used an older version with the floating panel, download any backups from it before updating: its undo history was kept in the page and is not carried over.

## Supported AI chats

| Site | Address | Status in this fork |
| --- | --- | --- |
| Google AI Studio | `aistudio.google.com` | Actively used and checked on the live site |
| ChatGPT | `chatgpt.com`, `chat.openai.com` | Inherited from upstream (untested here) |
| Claude | `claude.ai` | Inherited from upstream (untested here) |
| Gemini | `gemini.google.com` | Inherited from upstream (untested here) |
| DeepSeek | `chat.deepseek.com` | Inherited from upstream (untested here) |
| Microsoft Copilot | `copilot.microsoft.com` | Inherited from upstream (untested here) |
| Mistral Le Chat | `chat.mistral.ai` | Inherited from upstream (untested here) |
| Grok | `grok.com` | Inherited from upstream (untested here) |
| Perplexity | `www.perplexity.ai` | Inherited from upstream (untested here) |

**Send files to chat** tries to find the chat's message box on all of them, or you can pick it with **More tools → Choose chat box**.

**Apply latest reply** looks for each site's AI-reply markers. Only AI Studio is actively maintained and tested live in this fork; the other sites still have upstream's markers built in, but they have not been checked against live pages since this fork diverged. If a site changes its layout or stops matching, select the reply on the page and use **More tools → Read selection**, or paste it into the manual response box.

Code that a site shows outside the reply itself, such as Claude artifacts or ChatGPT canvas, is not read automatically. Ask for the files as code blocks in the reply instead.

To add another site, add its address to `src/sites.js` and `optional_host_permissions` in `manifest.json`, and, if needed, its reply markers in `src/replies.js` and message-box markers (`PROMPT_BOXES`) in `src/agent.js`.

## Use the three steps

The yellow header shows the linked folder, and the line below it shows which chat tab the panel is talking to: the active tab in the same window. Below that are three numbered steps. The next step to take is highlighted in dark, and finished steps get a green tick.

### 1. Link folder

Choose your project in the browser's folder picker. Files listed in your `.gitignore` files (root and nested, including `!` exceptions) are skipped; untick **Skip .gitignore files** to list them anyway. Open **Files to share** and tick the files you want to include. Type in the filter box to find files, or use **All** and **None**. Folders with more than 400 shareable files automatically switch to bounded breadth-first (BFS) lazy scanning (loading file contents on demand when ticked, previewed, or requested, up to 3,000 indexed files / 3,000 directories / 50,000 entries / 20 levels) so large multi-project workspaces stay responsive. Files start unticked, files that look like they hold a key or password are marked **possible secret** and are never ticked by **All**, and your choices are remembered. **Rescan** reads the folder again. Each file shows an estimated token count, and step 2 shows the total for what you've ticked. After you've sent files once, **Changed** ticks only the files you've edited since, so a follow-up message stays small.

Your ticked files and options are remembered for each folder name, so linking the same project again later restores them. Only file paths are stored, never contents.

### 2. Send files to chat

Rereads the ticked files and adds them to your existing chat draft, along with the reply-format instructions and, if **Send folder tree** is ticked, a tree of every listed file so the AI knows the project's layout. Type your request and send the message yourself; the extension does not send it for you unless Auto-serve is turned on.

### 3. Apply latest reply

Wait for the AI to finish, then click **Apply latest reply**. The panel reads code from the newest AI reply automatically; you do not need to copy, select, or paste it.

If the AI needs to see a file or folder you didn't share, it writes `READ_FILE: path` (optionally with a line range such as `:10-40` or `#L10-L40`) or `LIST_DIR: path` lines instead of guessing. The panel lists those requests under **The AI asked to see these files** and checks each one first: files that exist are ticked, possible secrets start unticked (always checked against the full file), and sensitive files (`.env`, keys and so on), missing files and unsafe paths can't be sent. Click **Send requested files** to add them to your chat draft, then send the message and use **Apply latest reply** again. **Skip** drops the request. Nothing is read into the chat until you click (unless Auto-serve is turned on).

If you also opt in to local command execution via the Native Messaging host (`com.prompt_fs.host`), replies containing `RUN_CMD:` or `RUN_CODE:` directives appear in the execution pane where you can review, run, kill, or dismiss them and send `EXEC_RESULT` back to the chat.

Each file in the reply is listed as **new file**, **modified**, **unchanged** or **edited since sharing**, with a count of added and removed lines. Click a file to see its changes, with removed lines in red and added lines in green. Untick anything you don't want, then click **Save N files**. Files you edited after sharing them are blocked; **Discard** drops the whole reply.

### Auto-serve `READ_FILE` loop, Auto-recover errors, and concurrent tabs

Below the three steps are optional automation controls. They are **off by default** and never stay active across panel reloads. By default, AI code edits still wait for your review and click in the review pane; if you also tick **Auto-apply edits** (`#opt-auto-apply`), clean `FILE:` edits are written and committed automatically on an in-place `prompt-fs/auto-*` git branch.

- **Automatic file and directory serving:** When you tick **Auto-serve READ_FILE loop**, prompt-fs pins the current chat tab and polls for finished replies (every 1.5 s, settling requests after generation finishes so mid-stream truncated paths are never sent early). Whenever the AI replies with `READ_FILE:` or `LIST_DIR:` lines, prompt-fs reads safe requested items, pastes them into the chat box (with a brief pre-send grace window), and submits the message automatically until the AI stops requesting items (staging any final file edits in the review pane) or completes a prose-only reply.
- **Safety guards and pauses:** Auto-serve pauses immediately and hands control back to you if a requested file looks like a **possible secret** (opening the request list for manual review — optionally overridable per folder via Settings → **Auto-send "possible secret" matches (this folder)**, off by default, while truly sensitive files like `.env`, `*.pem`, `*.key`, `id_rsa`, `credentials.*`, and `secrets.*` stay always blocked and warning chips stay visible), if the chat box already contains unsent draft text (unless it already matches the exact prompt being auto-sent), if the AI requests the exact same set twice in a row, after 100 auto-served rounds, if the combined prompt exceeds 2 MB, or if the pinned chat tab closes or navigates to an unsupported site. Press **Stop auto** at any time to halt immediately.
- **Auto-recover errors:** Detects reply errors (including Google AI Studio error states such as `(!)` / Material 3 red text after code execution, while ignoring thoughts and code blocks), tracks the error source (`toast`, `icon`, `error_chunk`, `red_text`, `empty_turn`, `text_match`, `missing_reply`), avoids repeatedly resending on an already-handled errored reply, waits a retry delay, and sends `"continue where you left off"` up to 6 times. Works standalone even without a linked folder.
- **Concurrent per-tab sessions:** Multiple chat tabs can run independent background sessions with isolated state and attention pills so switching tabs does not clobber another tab's progress.
- **Token threshold & 1M-token wrap-up:** The panel reads the chat page's live token counter (for example on Google AI Studio) or falls back to an estimated token count. When the next reply would reach your threshold (default `850`k tokens, adjustable in thousands), prompt-fs stops serving new files, tells the AI to finish the original task with what it already has, and asks for a `HANDOFF_STATE:` summary if work remains.
- **Fresh-chat continuation prompt, URL paste & overflow rotation:** After the wrap-up reply arrives (or anytime you click **Fresh-chat prompt**), prompt-fs opens **Fresh-chat continuation prompt** with a copy-pastable prompt containing the original task, files already shared in the session, any deferred `READ_FILE:` requests, the `HANDOFF_STATE:` summary (stripped of chat UI toolbar/footer icons), and the `prompt-fs` reply-format reminder. Paste an optional supported HTTPS URL (for example another AI Studio account `/u/1/` or provider tab) and click **Open URL & resume** (reusing an existing tab in the current window when the normalized URL matches), or click **Fill & start auto here** in your active chat tab to submit and immediately arm Auto-serve + Auto-recover. In Settings, **Overflow fresh-quota chat URLs** (`overflowChatUrls`, newline- or comma-separated) and **Auto-rotate overflow URL on quota** (`quotaAutoOverflowUrl`, default on) automatically rotate to the next untried valid URL when in-page fallback models hit daily quota while keeping Colab alive. When the local Native Messaging host is installed, handoffs are also synced (redacted, ≤ 256 KB, file-locked) to `<CONFIG_DIR>/handoffs/` via `handoffSave`/`handoffLoad` so a second Chrome profile or instance sees **Resume Sector N** automatically.

**More tools** holds undo and backup downloads, chat box choice and clipboard copy, the fallback for replies that aren't detected, and **Link a different folder** and **Forget folder and history**.

## How the model should return files

**Send files to chat** adds instructions that ask the AI for one of these formats, one code block per file. You don't need to explain them yourself.

**Complete file** (new files, small files, rewrites):

```javascript
FILE: src/main.js
console.log('Hello from prompt-fs');
```

**Edit blocks** (small changes to large files, so the AI doesn't have to repeat the whole file):

```text
FILE: src/main.js
<<<<<<< SEARCH
console.log('Hello from prompt-fs');
=======
console.log('Hello again');
>>>>>>> REPLACE
```

Each `SEARCH` must match the current file in exactly one place; differences in trailing spaces are tolerated and Windows line endings are kept. A block can hold several edits, applied in order. If an edit doesn't match, that file is marked **edit failed** and can't be saved, while the rest of the reply still can.

**Delete a file**:

```text
DELETE: src/old.js
```

Deletions appear in the review list in red and can be undone like any other change.

**Ask to see a file or folder** (when the AI needs files or directories you didn't share):

```text
READ_FILE: src/utils/date.js
READ_FILE: src/utils/date.js:10-40
LIST_DIR: src/components
```

One line per request, up to 20 files and 20 folders per reply. Line ranges (`:start-end`, `:start`, `#Lstart-Lend`) send numbered slices while still checking the full file for secrets and keeping it as the conflict baseline. `LIST_DIR:` lists up to 200 non-ignored, non-sensitive entries (use `.` for the project root). Requests inside AI Studio Thought blocks and non-request code blocks are ignored, and Windows backslashes, leading slashes and trailing annotations are normalized. You decide whether to send them; see step 3.

**Optional local execution** (only advertised when you opt in and install the Native Messaging host `com.prompt_fs.host` with `scripts/install-host.bat`):

```text
RUN_CMD: npm test
```

```js
// RUN_CODE: js
console.log(2 + 2);
```

Supported `RUN_CODE:` languages: `js`/`javascript`/`node`/`mjs`/`cjs`, `py`/`python`/`python3`, `ps`/`ps1`/`powershell`, `sh`, `bash`. Commands run only inside your mapped project root with a default 240 s timeout (max 600 s), ANSI stripping, and 40,000-character middle truncation.

- **Execution guard & secret isolation:** Commands and scripts are checked against built-in destructive-command rules and (when installed) the local `dcg` CLI before running — both in the panel (failing closed on guard errors/timeouts, even before the initial host ping finishes) and server-side inside `handleExec` (unless explicitly marked `userApproved: true` from a manual Run click). Mutating `git` flags (`branch -d`/`-D`, creating branches, `diff`/`log`/`show --output` or `--ext-diff`) and unanchored `# reporag.py search` strings are not classified as read-only. `RUN_CMD:` / `RUN_CODE:` subprocesses strip matching secret/token keys from `process.env` and do not refresh registry API keys; only `reporag.py` receives `NANOGPT_API_KEY`.
- **Optional guarded auto-run & nudging:** When both `opt-exec` and `opt-exec-auto` are enabled, non-flagged commands can run sequentially in Auto-serve while flagged commands are deferred with `EXEC_DEFERRED` feedback (and fingerprinted via `execFingerprint` to avoid repeat loops). If the AI emits an unparsed `RUN_CODE:` outside a fenced code block (excluding prose bullets and valid empty/>500 KB fenced blocks), Auto-serve can nudge it to re-emit up to 2 times.
- **Optional Colab remote sandbox (`COLAB_START:` / `COLAB_SYNC` / `RUN_CMD@colab:` / `RUN_CODE@colab: python`):** When `opt-colab` is enabled and `colab` CLI is installed and signed in, prompt-fs can provision owned `pfs-*` runtimes with retry budgets and live start/exec progress, sync Git workspaces to `/content/work`, and run long-running GPU jobs (configurable max runtime 5–2880 min, default 1440 min; configurable idle watchdog 1–240 min, default 30 min). A streaming Python wrapper emits resource heartbeats (`nvidia-smi` GPU util/memory, `/proc` CPU ticks, stdout/stderr bytes) so active silent training keeps running while genuinely hung jobs, timeouts, or CU-cap breaches kill the job, preserve partial stdout/stderr, sample final CU usage, and auto-stop the runtime. `Kill` and `Stop` immediately interrupt in-flight Colab jobs, and host shutdown stops leased owned runtimes.
- **Autonomous long-session resilience (Sector Rollover, Quota Recovery & Hung-Tab Self-Healing):** Enable **Sector rollover** (default `300`k tokens, configurable 50–1000k) to automatically wrap up a growing chat with a structured `HANDOFF_STATE:`, save the Sector package per folder (`Resume Sector N`), open a fresh chat tab on the same provider, submit the `SECTOR N+1 CONTINUATION` prompt, keep Colab alive, and resume Auto-serve + Auto-recover — preventing 600–700k-token resend bloat and browser memory crashes. Daily quota errors are classified separately from transient errors: AI Studio automatically steps through configured non-paid fallback models (skipping Paid/API-key options) or saves a resumable Sector Handoff and optionally waits until quota resets (`quota_wait`). A hung-generation watchdog (`genStallMin`, default 8 min) and crashed-tab auto-reload (`tabAutoReload`, keeping Colab alive and persisting handled reply fingerprints to avoid command replays) recover silent freezes and `RESULT_CODE_HUNG` crashes without manual intervention.
- **Optional `RAG_SEARCH:` (RepoRAG):** When `opt-rag` is enabled and the host finds `reporag.py` (default `C:\tools\reporag\reporag.py` or `REPORAG_SCRIPT`), the AI can emit `RAG_SEARCH:` queries alongside `READ_FILE:` / `LIST_DIR:` requests (up to 10 per reply, reranked top-12 results via the host).
- **Structured logging, diagnostics, and usage meter:** `src/logger.js` and the host write redacted JSONL logs (`host.jsonl` / `panel.jsonl`, rotated at 2 MB with advisory file locking) under `%APPDATA%\prompt-fs\logs\` with secret scrubbing covering private keys, `api_key`/`password`/`secret`/`access_token`, `Authorization: Bearer` / `Basic`, `ghp_`/`gho_`/`ghu_`/`ghs_`, `sk_live_`/`sk_test_`/`sk-`, `AKIA`, and `AIza` keys. Transient disconnects requeue pending batches with exponential backoff (2 s → 30 s cap) and respect `clear()` epochs. Submit failures in `src/agent.js` also attach compact, flat `sendDiag` details (no raw DOM text), and slow host calls log `agent.rpc_slow`. When the host is installed, the empirical AI Studio usage meter appends events to `%APPDATA%\prompt-fs\usage\events-YYYY-MM.jsonl`. Open **More tools** to inspect performance stats (avg / p95 / max), copy a Markdown diagnostics report, export JSONL, or clear logs.

**Optional `pxpipe` image export:** Share files as rendered PNG pages either through the native host (`com.prompt_fs.host`, no background server needed, chunked at 512 KB) or the optional local HTTP bridge (`npm run pxpipe-bridge`, `http://127.0.0.1:47822`). Tick **Compress with pxpipe (PNG)** and optionally set **Model** to the `pxpipe export --model` id of the model that will read the pages (for example `gemini-4-neon`, `gemini-4-argon`, or `google/gemini-4-neon-xhigh`). pxpipe picks its rendering and image-token profile from that id, so choose the reader model (provider prefixes and effort suffixes are passed through). Leave it blank to use the host default (`PXPIPE_MODEL`, built-in `gemini-4-neon`). The current host/bridge targets pxpipe 0.18.4.

`FILE:` headers can also be written as comments, such as `// FILE: src/main.js`, `# FILE: script.py` or `<!-- FILE: index.html -->`, and paths may contain spaces and hyphens. A JSON manifest is also accepted:

```json
{
  "version": 1,
  "files": [
    { "path": "src/main.js", "content": "console.log('Hello from prompt-fs');\n" },
    { "path": "src/old.js", "delete": true }
  ]
}
```

If one code block has no filename, the bridge can infer its destination only when there is one compatible project file. Ambiguous destinations are refused.

## Undo and recovery

- Original contents are retained before a write begins.
- **Undo last batch** checks for newer edits before restoring files.
- Each batch stays tied to its original folder, including after switching projects.
- Failed writes attempt rollback. If recovery is incomplete, the bridge reports the affected files and retains the original snapshots.
- **Download backups** exports the recovery history as JSON. Verify that the download saved successfully.

The linked folder, what you last shared, and the undo history are saved in the extension's own storage, so they survive closing the panel, reloading the chat and restarting the browser. After a browser restart Chrome asks again for folder access: step 1 becomes **Reconnect folder**, and one click restores it without picking the folder or ticking files again. If the browser closed in the middle of a save, the panel says so and asks you to undo or download backups before saving anything else.

**Forget folder and history** in More tools removes the saved folder access, undo history and backups from this browser. Removing the extension also deletes them, so download backups first if you might need them.

Writes are sequential rather than one atomic filesystem transaction. Browser folder APIs cannot lock files against an external editor changing them between a check and a write. Use version control for projects you care about.

## Permissions and privacy

| Permission | Purpose |
| --- | --- |
| `activeTab` | Reach the current tab after you click the toolbar icon. |
| `scripting` | Start the small chat helper in a supported AI chat tab. |
| `sidePanel` | Show prompt-fs in Chrome's side panel. |
| `clipboardWrite` | Provide the optional **Copy files to clipboard** fallback. |
| `storage` | Remember ticked file paths and options per folder. |
| `nativeMessaging` | Optional: talk to the local `com.prompt_fs.host` helper for user-approved `RUN_CMD:` / `RUN_CODE:` execution and server-free `pxpipe` export. |
| Optional: the supported chat sites | Only if you press **Allow on AI chats**: reach those chat tabs after a reload without clicking the icon again. |

The extension does not run on websites by itself, and core extension code makes no remote network requests. It has no cloud backend, analytics, or API-key requirement. Optional local helpers talk to your own machine (`com.prompt_fs.host` over stdio Native Messaging, or `http://127.0.0.1:47822` for `pxpipe`), and host logs/usage ledgers are stored under `%APPDATA%\prompt-fs\`. If you explicitly enable RepoRAG or the Colab sandbox, the external CLIs invoked by the host can make their own network requests. Folder access is granted through the browser's folder picker to the extension's side panel, not to the chat site. The saved session (folder access, last-shared file contents and undo history) is kept in the extension's own IndexedDB, which chat sites cannot read.

Selected code is inserted into the chat's editor. The chat site may save drafts, and sending the message sends that content to the company running that chat (Google, OpenAI, Anthropic and so on). Check your selections before adding context. Common sensitive filenames are excluded and possible secrets are flagged, but detection is a heuristic, not a guarantee. `.gitignore` support covers the common pattern forms but is not a full git implementation; check the list before sending.

Recovery downloads can contain private source code. Keep those files out of public repositories.

## Compatibility and limits

- Needs desktop Chrome 116 or newer, or another Chromium browser with side panels and the File System Access API. Brave turns folder access off by default; enable it at `brave://flags/#file-system-access-api`. Chrome blocks some system folders and WSL paths. Firefox and Safari are not supported.
- Chat sites change their page structure. If automatic fetching stops working, use the fallback under **More tools** and report the page behavior.
- Context filling supports textareas and compatible rich text editors. Use **More tools → Choose chat box** if several editors are found, or **Copy files to clipboard** if the site rejects generated input.
- Only UTF-8 text files are supported. Binary content is refused.
- Up to 500 KB per file, 25 MB eager scan budget, 2 MB per response/context, and 100 file updates per batch.
- Folders with more than 400 shareable files scan breadth-first in lazy mode, capped at 3,000 indexed files, 3,000 directories, 50,000 entries, or 20 directory levels. **Select All** caps uninspected lazy hydration at 300 files.
- Recovery history retains up to 20 batches or 20 MB of original/proposed contents. At the limit, download backups, then use **Forget folder and history** to start fresh.
- Automation and command execution are off by default. When enabled, Auto-serve submits requested files/directories, **Auto-apply edits** writes and commits clean `FILE:` edits on an in-place `prompt-fs/auto-*` git branch (leaving pre-existing uncommitted changes alone), and `RUN_CMD:` / `RUN_CODE:` runs locally via `com.prompt_fs.host` (with guarded `opt-exec-auto` running guard-passing commands automatically on trusted repos). With Auto-apply turned off, files are only written or deleted when you review and save that change.

## Development

The extension uses plain JavaScript and Manifest V3. No build step is required.

```text
manifest.json       Extension configuration and permissions
service-worker.js   Toolbar action: opens the side panel and starts the chat helper
sidepanel.html      The side panel page
src/panel.js        Side panel: folder access, file selection, review, saving, undo, Auto-serve, exec/RAG, diagnostics
src/panel.css       Side panel styles, light and dark themes
src/logger.js       Structured logger, secret redaction, perf p95 tracking, retry/backoff flush
src/store.js        Saved session in the extension's IndexedDB
src/sites.js        Supported chat sites and the chat helper's files
src/agent.js        Chat helper: fills the message box and reads replies
src/replies.js      Finding the latest AI reply and the files in it
src/shared.js       Limits, path safety and reply parsing (panel and helper)
src/edits.js        SEARCH/REPLACE edit blocks and DELETE headers
src/context.js      .gitignore rules, folder tree, token estimates, shared instructions
src/diff.js         Line diff for reviewing changes
icons/              Extension icons
scripts/            Optional local helpers (Native Messaging host and pxpipe HTTP bridge; excluded from extension ZIP)
tests/              Regression checks using simulated files and host helpers
.github/workflows/  Runs the tests on every push and pull request
AGENTS.md           Architecture map and invariants for coding agents
```

Run the packaged tests with Node.js and npm:

```sh
npm test
```

Node.js 20 or newer is needed only for development tests and optional local helpers (`pxpipe` bridge / Native Messaging host); installation and normal use need no Node.js or package installation. `npm test` runs `node --test` across `tests/*.test.cjs` (7 suites: `bridge`, `colab`, `exec`, `extension`, `git`, `logger`, and `usage`), covering the side panel and chat helper, Colab lifecycle/wrapper/watchdog checks, local execution/RAG/guard checks, extension-package checks, Git auto-branch helpers, logger/redaction/rotation checks, and the usage meter ledger (host helper suites skip automatically when running against the packaged ZIP).

Upstream tested the base side panel loaded in Chromium against a simulated ChatGPT page and a browser-private folder; this fork's live testing has been on Google AI Studio in Chrome.

After editing extension files, click **Reload** on `chrome://extensions`, then refresh the chat tab and reopen the panel. The saved session is kept across reloads of the extension, but not if you remove it.

When reporting a bug, include the browser version, the button used, and the panel's status message. Use a small example that does not contain private code or credentials.

## Package the extension

In a Git clone, run `npm run package` to create `prompt-fs.zip` from the **latest commit**. Commit any edits you want to include first. The ZIP contains the manifest at its root, the extension files, PNG icons and the license. Tests and development files stay outside the package.

To try the package, extract it into a new folder and follow the [local installation steps](#install-locally). CI also runs the tests against an extracted copy of the ZIP.

## Project notes

prompt-fs began as a browser-console bridge prototype, became an in-page panel, and moved to Chrome's side panel so folder access never touches the chat site.

Released under the [MIT License](LICENSE).
