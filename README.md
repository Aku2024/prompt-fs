# prompt-fs

[![Tests](https://github.com/ishanshaji/prompt-fs/actions/workflows/test.yml/badge.svg)](https://github.com/ishanshaji/prompt-fs/actions/workflows/test.yml)

A Chrome extension that connects AI chat sites to a local project folder.

prompt-fs lives in Chrome's side panel next to your chat. Put project files into your chat draft, then review the AI's changes as red/green diffs and save them to your folder, with undo. No copy-pasting, API key, or local server is needed.

- **The chat site never gets your folder.** Folder access, undo history and backups stay in the extension's own side panel. Only a small helper runs in the chat tab, and it can only fill the message box and read replies.
- **You review every change.** Diffs, blocking of files you edited since sharing, multi-batch undo, and backups you can download. Nothing is written until you click Save.
- **Picks up where you left off.** The linked folder and undo history survive closing the panel, reloading the tab or restarting the browser.
- **Works on many chats.** AI Studio, ChatGPT, Claude, Gemini, DeepSeek, Copilot and more, on free or paid plans.
- **Easy to audit.** Plain JavaScript with no build step and no dependencies, and it makes no network requests of its own.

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

| Site | Address | Reading replies |
| --- | --- | --- |
| Google AI Studio | `aistudio.google.com` | Tuned and checked on the live site |
| ChatGPT | `chatgpt.com`, `chat.openai.com` | Tuned |
| Claude | `claude.ai` | Tuned |
| Gemini | `gemini.google.com` | Tuned |
| DeepSeek | `chat.deepseek.com` | Tuned |
| Microsoft Copilot | `copilot.microsoft.com` | Tuned |
| Mistral Le Chat | `chat.mistral.ai` | Best effort |
| Grok | `grok.com` | Best effort |
| Perplexity | `www.perplexity.ai` | Best effort |

**Send files to chat** works on all of them: it finds the chat's message box, or you pick it with **More tools → Choose chat box**.

**Apply latest reply** looks for each site's AI-reply markers. "Tuned" sites have their markers built in; apart from AI Studio, these were checked against simulated pages, not the live sites, which need a login. On "best effort" sites, or if a site changes its layout, select the reply on the page and use **More tools → Read selection**, or paste it into the manual response box.

Code that a site shows outside the reply itself, such as Claude artifacts or ChatGPT canvas, is not read automatically. Ask for the files as code blocks in the reply instead.

To add another site, add its address to `src/sites.js` and `optional_host_permissions` in `manifest.json`, and, if needed, its reply markers in `src/replies.js` and message-box markers (`PROMPT_BOXES`) in `src/agent.js`.

## Use the three steps

The yellow header shows the linked folder, and the line below it shows which chat tab the panel is talking to: the active tab in the same window. Below that are three numbered steps. The next step to take is highlighted in dark, and finished steps get a green tick.

### 1. Link folder

Choose your project in the browser's folder picker. Files listed in your `.gitignore` files (root and nested, including `!` exceptions) are skipped; untick **Skip .gitignore files** to list them anyway. Open **Files to share** and tick the files you want to include. Type in the filter box to find files, or use **All** and **None**. Files start unticked, files that look like they hold a key or password are marked **possible secret** and are never ticked by **All**, and your choices are remembered. **Rescan** reads the folder again. Each file shows an estimated token count, and step 2 shows the total for what you've ticked. After you've sent files once, **Changed** ticks only the files you've edited since, so a follow-up message stays small.

Your ticked files and options are remembered for each folder name, so linking the same project again later restores them. Only file paths are stored, never contents.

### 2. Send files to chat

Rereads the ticked files and adds them to your existing chat draft, along with the reply-format instructions and, if **Send folder tree** is ticked, a tree of every listed file so the AI knows the project's layout. Type your request and send the message yourself; the extension never sends it for you.

### 3. Apply latest reply

Wait for the AI to finish, then click **Apply latest reply**. The panel reads code from the newest AI reply automatically; you do not need to copy, select, or paste it.

If the AI needs to see a file you didn't share, it writes `READ_FILE: path` lines instead of guessing. The panel lists those files under **The AI asked to see these files** and checks each one first: files that exist are ticked, possible secrets start unticked, and sensitive files (`.env`, keys and so on), missing files and unsafe paths can't be sent. Click **Send requested files** to add them to your chat draft, then send the message and use **Apply latest reply** again. **Skip** drops the request. Nothing is read into the chat until you click.

Each file in the reply is listed as **new file**, **modified**, **unchanged** or **edited since sharing**, with a count of added and removed lines. Click a file to see its changes, with removed lines in red and added lines in green. Untick anything you don't want, then click **Save N files**. Files you edited after sharing them are blocked; **Discard** drops the whole reply.

### Auto-serve `READ_FILE` loop and fresh-chat handoff

Below the three steps is an optional **Auto-serve READ_FILE loop** control. It is **off by default**, never stays active across panel reloads, and **never** writes AI code edits to disk automatically — saving files always requires your review and click in the review pane.

- **Automatic file serving:** When you tick **Auto-serve READ_FILE loop**, prompt-fs pins the current chat tab and polls for finished replies. Whenever the AI replies with `READ_FILE:` lines, prompt-fs reads safe requested files, pastes them into the chat box, and submits the message automatically until the AI stops requesting files (staging any final file edits in the review pane) or completes a prose-only reply.
- **Safety guards and pauses:** Auto-serve pauses immediately and hands control back to you if a requested file looks like a **possible secret** (opening the request list for manual review), if the chat box already contains unsent draft text, if the AI requests the exact same file set twice in a row, after 25 auto-served rounds, if the combined prompt exceeds 2 MB, or if the pinned chat tab closes or navigates to an unsupported site. Press **Stop auto** at any time to halt immediately.
- **Token threshold & 1M-token wrap-up:** The panel reads the chat page's live token counter (for example on Google AI Studio) or falls back to an estimated token count. When the next reply would reach your threshold (default `850`k tokens, adjustable in thousands), prompt-fs stops serving new files, tells the AI to finish the original task with what it already has, and asks for a `HANDOFF_STATE:` summary if work remains.
- **Fresh-chat continuation prompt:** After the wrap-up reply arrives (or anytime you click **Fresh-chat prompt**), prompt-fs opens **Fresh-chat continuation prompt** with a copy-pastable prompt containing the original task, files already shared in the session, any deferred `READ_FILE:` requests, the `HANDOFF_STATE:` summary, and the `prompt-fs` reply-format reminder so you can continue seamlessly in a fresh chat window.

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

**Ask to see a file** (when the AI needs a file you didn't share):

```text
READ_FILE: src/utils/date.js
```

One line per file, up to 20 per reply. You decide whether to send them; see step 3.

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
| Optional: the supported chat sites | Only if you press **Allow on AI chats**: reach those chat tabs after a reload without clicking the icon again. |

The extension does not run on websites by itself, and it makes no network requests. It has no backend, analytics, or API-key requirement. Folder access is granted through the browser's folder picker to the extension's side panel, not to the chat site. The saved session (folder access, last-shared file contents and undo history) is kept in the extension's own IndexedDB, which chat sites cannot read.

Selected code is inserted into the chat's editor. The chat site may save drafts, and sending the message sends that content to the company running that chat (Google, OpenAI, Anthropic and so on). Check your selections before adding context. Common sensitive filenames are excluded and possible secrets are flagged, but detection is a heuristic, not a guarantee. `.gitignore` support covers the common pattern forms but is not a full git implementation; check the list before sending.

Recovery downloads can contain private source code. Keep those files out of public repositories.

## Compatibility and limits

- Needs desktop Chrome 116 or newer, or another Chromium browser with side panels and the File System Access API. Brave turns folder access off by default; enable it at `brave://flags/#file-system-access-api`. Chrome blocks some system folders and WSL paths. Firefox and Safari are not supported.
- Chat sites change their page structure. If automatic fetching stops working, use the fallback under **More tools** and report the page behavior.
- Context filling supports textareas and compatible rich text editors. Use **More tools → Choose chat box** if several editors are found, or **Copy files to clipboard** if the site rejects generated input.
- Only UTF-8 text files are supported. Binary content is refused.
- Up to 200 KB per file, 2 MB per response/context, and 100 file updates per batch.
- Scanning stops at 10,000 entries or 20 directory levels.
- Recovery history retains up to 20 batches or 20 MB of original/proposed contents. At the limit, download backups, then use **Forget folder and history** to start fresh.
- No background auto-save or automatic execution of generated code is provided. Auto-serve only submits requested project files when explicitly enabled; files are only written or deleted when you review and save that change.

## Development

The extension uses plain JavaScript and Manifest V3. No build step is required.

```text
manifest.json       Extension configuration and permissions
service-worker.js   Toolbar action: opens the side panel and starts the chat helper
sidepanel.html      The side panel page
src/panel.js        Side panel: folder access, file selection, review, saving, undo
src/panel.css       Side panel styles, light and dark themes
src/store.js        Saved session in the extension's IndexedDB
src/sites.js        Supported chat sites and the chat helper's files
src/agent.js        Chat helper: fills the message box and reads replies
src/replies.js      Finding the latest AI reply and the files in it
src/shared.js       Limits, path safety and reply parsing (panel and helper)
src/edits.js        SEARCH/REPLACE edit blocks and DELETE headers
src/context.js      .gitignore rules, folder tree, token estimates, shared instructions
src/diff.js         Line diff for reviewing changes
icons/              Extension icons
tests/              Regression checks using simulated files
.github/workflows/  Runs the tests on every push and pull request
```

Run the packaged tests with Node.js and npm:

```sh
npm test
```

Node.js 20 or newer is needed only for development tests; installation and normal use need no Node.js or package installation. The included tests run 53 regression checks (the side panel and chat helper together, with simulated files, chat page and browser storage) and six extension-package checks.

The side panel was also tested with the real extension loaded in Chromium, against a simulated ChatGPT page and a real browser-private folder: linking, sending, applying an edit and a deletion, reloading the panel, undoing, reconnecting after the chat tab reloaded, and the no-access message. The native folder-picker dialog and the toolbar click itself still need a manual check in your Chrome.

After editing extension files, click **Reload** on `chrome://extensions`, then refresh the chat tab and reopen the panel. The saved session is kept across reloads of the extension, but not if you remove it.

When reporting a bug, include the browser version, the button used, and the panel's status message. Use a small example that does not contain private code or credentials.

## Package the extension

In a Git clone, run `npm run package` to create `prompt-fs.zip` from the **latest commit**. Commit any edits you want to include first. The ZIP contains the manifest at its root, the extension files, PNG icons and the license. Tests and development files stay outside the package.

To try the package, extract it into a new folder and follow the [local installation steps](#install-locally). CI also runs the tests against an extracted copy of the ZIP.

## Project notes

prompt-fs began as a browser-console bridge prototype, became an in-page panel, and moved to Chrome's side panel so folder access never touches the chat site.

Released under the [MIT License](LICENSE).
