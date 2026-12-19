# Changelog

## Unreleased

- Added optional Native Messaging host (`com.prompt_fs.host`, `scripts/prompt-fs-host.cjs`, `install-host.bat`/`uninstall-host.bat`) with the `nativeMessaging` permission for user-approved `RUN_CMD:` / `RUN_CODE:` local execution (ANSI stripping, middle truncation, 30 s default / 180 s max timeout, `EXEC_RESULT` round-trip) and chunked server-free `pxpipe` export (512 KB chunks). Guarded `tests/exec.test.cjs` so CI passes against the packaged extension ZIP, and gitignored locally generated `scripts/com.prompt_fs.host.json` and `scripts/prompt-fs-host.bat`.
- Added 5-layer reply error detection (including Google AI Studio `(!)` / Material 3 red text after code execution while ignoring thoughts/code), **Auto-recover errors** (up to 10 retries with `"continue where you left off"`, works standalone without a folder), concurrent per-tab background sessions with attention pills, and `pxpipe` Unicode fixes.
- Added bounded BFS lazy workspace scanning (triggers over 400 shareable files; caps at 3,000 indexed files, 3,000 directories, 50,000 entries, depth 20; 500 KB file limit, 25 MB eager scan budget), `LIST_DIR:` on-demand folder browsing (up to 200 entries), `READ_FILE: path:start-end` / `#Lstart-Lend` line ranges, Thought/non-request code-block filtering, path normalization, pre-send grace, fill-handoff, `pxpipe` health badge, and request settling after generation finishes.
- Added **Auto-serve READ_FILE loop** (up to 100 rounds, tab pinning, secret/non-empty-draft/duplicate-loop guards, stop-while-busy), token threshold wrap-up (default `850`k) with **Fresh-chat continuation prompt**, and optional `pxpipe` HTTP bridge (`scripts/pxpipe-bridge.cjs`, `http://127.0.0.1:47822`).
- Updated `README.md` to match current limits, permissions, features, scripts, and test counts.
- Shortened the extension description to fit Chrome's 132-character limit and added a regression check.
- Added `npm run package` to build a ZIP from the latest commit. CI checks the extracted extension with the same tests as the source.
- Fixed: **Apply latest reply** couldn't find the AI reply on ChatGPT's late-2026 page, which no longer marks messages with `data-message-author-role`. It now also recognises the newer message markers, keeps the older ones, and reads code boxes that store each line separately with their line breaks intact.
- Fixed: if browser storage failed, Save could still change files without a stored backup for undo. Save now stops before touching any file and says no files were changed; the review stays so you can try again. If storage fails only when recording that a save finished, the panel says the files changed and the stored backup still lets Undo restore them.
- Fixed: after a save was cut off by closing the panel or browser, Undo could skip files that had already been written and still report success. Undo now checks every file in an interrupted batch on disk: originals are left alone, the AI's version is restored, and anything edited since blocks the undo and keeps the backups.
- The AI can ask for files you didn't share by writing `READ_FILE: path` lines. **Apply latest reply** lists them; existing files are ticked, possible secrets start unticked, and sensitive, missing or unsafe paths can't be sent. One click adds the chosen files to your chat draft, and they count as shared for conflict checks and **Changed**. The reply-format instructions tell the AI about this.
- prompt-fs now lives in Chrome's side panel instead of a floating panel inside the chat page. Folder access, undo history and backups belong to the extension, so the chat site can never reach your folder. A small helper in the chat tab only fills the message box and reads replies.
- The linked folder, last-shared files and undo history are saved and survive closing the panel, reloading the chat and restarting the browser. After a restart, one **Reconnect folder** click restores folder access. A save cut off by the browser closing is flagged for recovery.
- New **Allow on AI chats** button (optional permission for the supported chat sites only) so the panel can reach a chat tab after it reloads without clicking the icon again.
- New **Link a different folder** and **Forget folder and history** in More tools.
- Clear messages when Brave has folder access turned off or Chrome blocks a folder.
- Code moved into `src/sites.js`, `src/shared.js`, `src/agent.js`, `src/store.js` and `src/panel.css`; `src/styles.js` was removed.
- Replies can now use SEARCH/REPLACE edit blocks for small changes to large files, and `DELETE: path` to remove files. Both show up in the review list as diffs and can be undone. An edit that doesn't match is marked "edit failed" and can't be saved.
- Files listed in `.gitignore` (root and nested, with `!` exceptions) are skipped, with an option to turn this off.
- The shared context includes an optional folder tree, and files are sent as fenced code blocks instead of JSON, which is easier for the AI to read and uses fewer tokens.
- Estimated token counts per file and for the current selection.
- A Changed button ticks only files edited since your last send.
- Ticked files and options are remembered per folder name (paths only), using the new `storage` permission.
- Keyboard shortcut Alt+Shift+P opens the panel.
- Released under the MIT License.
- Tests now run on GitHub Actions for every push and pull request, on Node.js 20 and 22.
- Split `bridge.js` into `src/styles.js`, `src/diff.js`, `src/replies.js` and `src/panel.js`, injected in that order.
- Redesigned the panel as a file folder with numbered steps that show what's done and highlight the next one. It follows the system's light or dark theme.
- The review list now shows a line-by-line diff for each file, with added and removed line counts, instead of the full before and after.
- Added a filter box and All / None buttons for choosing files.
- Status messages are coloured for success, warnings and errors, and the More menu is grouped by task. Several buttons were renamed: Send context → Send files to chat, More → More tools, Exit bridge → Close prompt-fs.
- Added support for ChatGPT, Claude, Gemini, DeepSeek, Microsoft Copilot, Mistral Le Chat, Grok and Perplexity alongside Google AI Studio.
- Applying a reply is refused when your newest message has no AI reply yet, on every supported site.
- Context filling now works with rich chat editors that turn line breaks into paragraphs.
- Renamed the project from Argon Bridge to prompt-fs, including the extension name, panel title, minimised icon label (`pf`), recovery download filenames (`prompt-fs-recovery-*.json`) and excluded backup folder (`.prompt-fs-backups`).

## 1.0.0 — 2026-10-22

Initial Chrome extension package.

- Added a Manifest V3 toolbar action that opens the bridge on Google AI Studio.
- Kept the three-button flow: Link folder, Send context, and Apply latest reply.
- Preserved automatic context filling while keeping existing chat drafts.
- Added latest-model-only code fetching, including AI Studio's plain `FILE:` headers and JSON manifests.
- Kept file previews, conflict checks, multi-batch undo, recovery downloads, and rollback reporting.
- Included a movable panel and a draggable minimised icon.
- Packaged installation instructions and regression tests for repository use.
