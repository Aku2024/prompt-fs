// The side panel: folder access, file selection, review, saving, undo and
// backups. It runs on the extension's own page, so chat sites never get access
// to your folder. It asks the helper in the chat tab (agent.js) to fill the
// message box and read replies.
(() => {
  'use strict';
  const promptFs = globalThis.promptFs, sites = globalThis.promptFsSites;
  const { LIMIT, FILE_LIMIT, SCAN_LIMIT, excluded, sensitive, secret, extension, bytes, pathKey, pathCheck, parse, parseRequestSpec, sliceLines } = promptFs;
  const BACKUP_LIMIT = 20_000_000, AUTO_POLL_MS = 1500, MAX_AUTO_ROUNDS = 100, PXPIPE_BRIDGE_URL = 'http://127.0.0.1:47822';
  let dir = null, busy = false, review = [], inventory = [], baseline = new Map(), history = [];
  let stagedReply = null, needsReconnect = false, requests = [];
  let autoState = 'idle', autoTabId = null, autoRunId = 0, autoTimer = null, autoInFlight = false;
  let autoRounds = 0, handledReplies = new Set(), deferredRequests = [], sentFiles = new Map();
  let seenRequestKeys = new Set(), lastTokenUsage = null, lastOriginalTask = '', lastReplyText = '';
  const h = (tag, attrs = {}, ...kids) => {
    const e = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs)) {
      if (k === 'className') e.className = v;
      else if (k === 'text') e.textContent = v;
      else e.setAttribute(k, v);
    }
    for (const child of kids) if (child != null) e.append(typeof child === 'string' ? document.createTextNode(child) : child);
    return e;
  };
  const root = document;
  const { lineDiff, renderDiff, isEditScript, applyEdits,
    compileIgnore, isIgnored, folderTree, estimateTokens, formatTokens, buildContext, buildPxpipeContext,
    buildWrapUpPrompt, buildContinuationPrompt, DEFAULT_TOKEN_LIMIT, DEFAULT_TOKEN_THRESHOLD } = globalThis.promptFs;
  // Remembered per folder name in the extension's own storage: ticked paths and options, never file contents.
  const store = globalThis.chrome?.storage?.local;
  const loadPrefs = async folder => { try { const key = 'folder:' + folder; return (await store?.get(key))?.[key] || {}; } catch { return {}; } };
  const savePrefs = folder => { if (!store || !folder) return; const selected = inventory.filter(f => f.check?.checked).map(f => f.path);
    store.set({ ['folder:' + folder]: { selected, gitignore: $('opt-gitignore').checked, tree: $('opt-tree').checked, pxpipe: $('opt-pxpipe').checked } }).catch(() => {}); };
  let restoreSelection = null;
  const step = (id, n, label, hint) => h('button', { id, className: 'step' },
    h('span', { className: 'num', 'aria-hidden': 'true' }, h('span', { text: String(n) })),
    h('span', { id: id + '-label', className: 'label', text: label }), h('span', { id: id + '-hint', className: 'hint', text: hint }));
  const group = (title, ...kids) => h('div', { className: 'group' }, h('h3', { text: title }), ...kids);
  const autoToggleInput = h('input', { id: 'auto-toggle', type: 'checkbox' });
  autoToggleInput.checked = false;
  const thresholdInput = h('input', { id: 'auto-threshold', type: 'number', min: '100', max: '2000', step: '50', value: '850', 'aria-label': 'Wrap-up threshold in thousands of tokens' });
  thresholdInput.value = '850';
  const autoStopBtn = h('button', { id: 'auto-stop', className: 'small', hidden: '', text: 'Stop auto' });
  autoStopBtn.hidden = true;
  const handoffPaneEl = h('div', { id: 'handoff-pane', hidden: '' },
    h('h2', { text: 'Fresh-chat continuation prompt' }),
    h('textarea', { id: 'handoff-prompt', 'aria-label': 'Fresh-chat continuation prompt' }),
    h('div', { className: 'review-actions' },
      h('button', { id: 'copy-handoff', className: 'primary', text: 'Copy continuation prompt' }),
      h('button', { id: 'close-handoff', text: 'Dismiss' })));
  handoffPaneEl.hidden = true;
  document.body.append(
    h('header', { id: 'drag' },
      h('h1', { text: 'prompt-fs' }), h('span', { id: 'folder-name' })),
    h('main', { className: 'body' },
      h('p', { id: 'folder', hidden: '', text: 'No folder linked' }),
      h('div', { id: 'chat', className: 'chat-line' },
        h('span', { id: 'chat-state', text: 'Checking this tab…' }),
        h('button', { id: 'allow-sites', className: 'small', hidden: '', text: 'Allow on AI chats', title: 'Let prompt-fs reach supported AI chat tabs without clicking its icon after every reload' })),
      h('div', { className: 'steps' },
        step('link', 1, 'Link folder', 'Choose…'),
        step('send', 2, 'Send files to chat', 'none selected'),
        step('latest', 3, 'Apply latest reply', '')),
      h('div', { id: 'auto-pane', className: 'auto-pane' },
        h('div', { className: 'auto-row' },
          h('label', { className: 'auto-toggle-label' }, autoToggleInput, 'Auto-serve READ_FILE loop'),
          h('label', { className: 'auto-threshold-label' }, 'Wrap at', thresholdInput, 'k tok')),
        h('div', { className: 'auto-actions' },
          autoStopBtn,
          h('button', { id: 'build-handoff', className: 'small', text: 'Fresh-chat prompt' })),
        h('div', { id: 'auto-meta', className: 'auto-meta', text: 'Auto-serve off' })),
      h('div', { id: 'requests-pane', hidden: '' }, h('h2', { text: 'The AI asked to see these files' }), h('div', { id: 'requests' }),
        h('div', { className: 'review-actions' },
          h('button', { id: 'send-requests', className: 'primary', text: 'Send requested files' }), h('button', { id: 'skip-requests', text: 'Skip' }))),
      h('div', { id: 'review-pane', hidden: '' }, h('h2', { text: 'Changes in the latest reply' }), h('div', { id: 'changes' }),
        h('div', { className: 'review-actions' },
          h('button', { id: 'write', className: 'primary', text: 'Save files' }), h('button', { id: 'cancel', text: 'Discard' }))),
      handoffPaneEl,
      h('div', { id: 'status', role: 'status', 'aria-live': 'polite', text: 'Link your project folder to start.' }),
      h('details', { id: 'context-files' }, h('summary', {}, h('span', { id: 'context-summary', text: 'Files to share' })),
        h('div', { className: 'toolbar' },
          h('input', { id: 'filter', type: 'search', placeholder: 'Filter files', 'aria-label': 'Filter files' })),
        h('div', { className: 'toolbar' },
          h('button', { id: 'select-all', text: 'All', title: 'Tick every listed file except possible secrets' }),
          h('button', { id: 'select-none', text: 'None' }),
          h('button', { id: 'changed', text: 'Changed', title: 'Tick only files edited since your last send' }),
          h('button', { id: 'scan', text: 'Rescan', title: 'Read the folder again' })),
        h('div', { className: 'options' },
          h('label', {}, h('input', { id: 'opt-gitignore', type: 'checkbox' }), 'Skip .gitignore files'),
          h('label', {}, h('input', { id: 'opt-tree', type: 'checkbox' }), 'Send folder tree'),
          h('label', { title: 'Render selected files to PNG pages via local pxpipe-bridge (npm run pxpipe-bridge). READ_FILE spot-checks still send exact text.' },
            h('input', { id: 'opt-pxpipe', type: 'checkbox' }), 'Compress with pxpipe (PNG)')),
        h('div', { id: 'files' })),
      h('details', { id: 'advanced' }, h('summary', {}, h('span', { text: 'More tools' })),
        group('Undo and backups', h('div', { className: 'actions' },
          h('button', { id: 'undo', text: 'Undo last batch' }), h('button', { id: 'export', text: 'Download backups' }))),
        group('Chat box', h('div', { className: 'actions' },
          h('button', { id: 'target', text: 'Choose chat box' }), h('button', { id: 'copy', text: 'Copy files to clipboard' }),
          h('button', { id: 'fill', text: 'Fill without rescanning' })),
          h('p', { id: 'target-state', text: 'Send fills your draft. You send the message yourself.' })),
        group('Reply not detected?',
          h('textarea', { id: 'source', 'aria-label': 'Manual response', placeholder: 'Paste the AI reply here, or select it on the chat page and click Read selection.' }),
          h('div', { className: 'actions' }, h('button', { id: 'grab', text: 'Read selection' }), h('button', { id: 'selection', text: 'Use selected text' }),
            h('button', { id: 'preview', text: 'Preview pasted reply' }), h('button', { id: 'apply', text: 'Save checked files' }))),
        group('Folder', h('div', { className: 'actions' },
          h('button', { id: 'relink', text: 'Link a different folder' }),
          h('button', { id: 'forget', text: 'Forget folder and history', title: 'Remove the saved folder access, undo history and backups from this browser' }))))));
  const $ = id => root.getElementById(id);
  // Status tone: errors come from failed actions; success and warnings are read from the message.
  const say = (text, tone) => {
    tone ??= /^(Applied|Added|Copied|Original file contents restored|Found \d)/.test(text) ? 'ok'
      : /failed|incomplete|blocked|conflict|changed since|refused|exceeds|Cannot|No supported|still generating|newest message is your prompt/i.test(text) ? 'warn' : 'info';
    $('status').textContent = text; $('status').setAttribute('data-tone', tone);
  };
  // The three steps show what is done and highlight the next one to press.
  function refreshSteps() {
    const selected = inventory.filter(f => f.check?.checked).length, sent = baseline.size > 0, reviewing = review.length > 0;
    const next = !dir || needsReconnect ? 'link' : reviewing || requests.length ? null : sent ? 'latest' : 'send';
    const state = { link: !!dir && !needsReconnect, send: sent, latest: history.some(b => b.state === 'applied') };
    $('link-label').textContent = needsReconnect ? 'Reconnect folder' : 'Link folder';
    for (const id of ['link', 'send', 'latest']) $(id).className = 'step' + (id === next ? ' primary' : '') + (state[id] && id !== next ? ' done' : '');
    $('link-hint').textContent = dir ? dir.name : 'Choose…';
    if (dir) document.title = 'prompt-fs: ' + dir.name;
    const tokens = inventory.reduce((sum, f) => sum + (f.check?.checked ? f.tokens || 0 : 0), 0);
    $('send-hint').textContent = !dir ? '' : selected ? `${selected} file${selected === 1 ? '' : 's'} · ~${formatTokens(tokens)} tok` : 'none selected';
    $('send-hint').title = selected ? `About ${tokens.toLocaleString()} tokens of file contents` : '';
    $('latest-hint').textContent = reviewing ? 'reviewing' : '';
    $('folder-name').textContent = dir ? '/ ' + dir.name : '';
  }
  async function parent(path, directory, create = false) {
    const parts = path.split('/'); let current = directory;
    for (const part of parts.slice(0, -1)) current = await current.getDirectoryHandle(part, { create });
    return [current, parts.at(-1)];
  }
  async function fileText(file, path) {
    if (file.size > FILE_LIMIT) throw Error('Existing file exceeds 500 KB: ' + path);
    let content;
    try { content = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(await file.arrayBuffer()); }
    catch { throw Error('Only UTF-8 text files are supported: ' + path); }
    if (content.includes('\0')) throw Error('Binary file blocked: ' + path);
    return content;
  }
  async function read(path, directory = dir) {
    try { const [p, name] = await parent(path, directory); return await fileText(await (await p.getFileHandle(name)).getFile(), path); }
    catch (e) { if (e.name === 'NotFoundError') return null; throw e; }
  }
  async function write(path, content, directory = dir) {
    const [p, name] = await parent(path, directory, true);
    const stream = await (await p.getFileHandle(name, { create: true })).createWritable();
    try { await stream.write(content); await stream.close(); }
    catch (e) { try { await stream.abort(); } catch {} throw e; }
  }
  async function permission(directory = dir) {
    if (!directory) throw Error('Link a folder first.');
    if (await directory.requestPermission({ mode: 'readwrite' }) !== 'granted') throw Error('Folder permission was not granted.');
  }
  function clearRequests() { requests = []; $('requests').replaceChildren(); $('requests-pane').hidden = true; }
  function clearReview() { clearRequests(); review = []; stagedReply = null; $('changes').replaceChildren(); $('review-pane').hidden = true; if ($('link-hint')) refreshSteps(); }
  $('cancel').onclick = clearReview;
  function updateSaveLabel() { const count = review.filter(f => f.check.checked && !f.check.disabled).length; $('write').textContent = count ? `Save ${count} file${count === 1 ? '' : 's'}` : 'Nothing to save'; }
  function latestBatch() { return [...history].reverse().find(batch => batch.state === 'applied' || batch.state === 'recovery'); }
  function updateUndoLabel() { const batch = latestBatch(); $('undo').textContent = batch ? 'Undo last batch: ' + batch.folder : 'Undo last batch'; }
  function action(id, fn) {
    $(id).onclick = async () => {
      if (busy) return;
      busy = true; $('source').disabled = true;
      root.querySelectorAll('button').forEach(b => { if (b.id !== 'allow-sites' && b.id !== 'auto-stop') b.disabled = true; });
      try { await fn(); } catch (e) { e.name === 'AbortError' ? say('Cancelled.', 'info') : say(e.message, 'error'); }
      finally { busy = false; $('source').disabled = false; root.querySelectorAll('button').forEach(b => b.disabled = false); updateUndoLabel(); refreshSteps(); }
    };
  }
  $('source').oninput = clearReview;
  async function pickFolder() {
    if (!window.showDirectoryPicker) throw Error(navigator.brave ? 'Brave turns off folder access by default. Open brave://flags/#file-system-access-api, set it to Enabled, then restart Brave.' : 'Folder access needs a desktop Chromium browser such as Chrome or Edge.');
    if (history.some(batch => batch.state === 'recovery')) throw Error('Finish recovery or download all backups before switching projects.');
    let next;
    try { next = await window.showDirectoryPicker({ mode: 'readwrite' }); }
    catch (e) { if (e.name === 'SecurityError' || /system|blocked/i.test(e.message)) throw Error("Chrome doesn't allow that folder (system folders and some WSL paths are blocked). Pick a folder inside your projects or home folder."); throw e; }
    dir = next; needsReconnect = false; baseline.clear(); inventory = []; clearReview(); $('files').replaceChildren(); $('source').value = '';
    sentFiles.clear(); deferredRequests = []; autoRounds = 0; seenRequestKeys = new Set(); lastTokenUsage = null; lastOriginalTask = ''; lastReplyText = ''; handledReplies.clear();
    $('handoff-pane').hidden = true; $('handoff-prompt').value = ''; updateAutoMeta();
    $('folder').textContent = 'Linked: ' + dir.name;
    const prefs = await loadPrefs(dir.name);
    $('opt-gitignore').checked = prefs.gitignore ?? true; $('opt-tree').checked = prefs.tree ?? true; $('opt-pxpipe').checked = prefs.pxpipe ?? false;
    restoreSelection = prefs.selected || null;
    await scanContext(); $('context-files').open = inventory.length > 0; await saveSession();
    say(inventory.length ? 'Folder linked. Tick the files to share, then press Send files to chat.' : 'Folder linked. It has no shareable text files, but Apply latest reply can create files here.', 'ok');
  }
  async function reconnect() {
    // requestPermission must run straight from the click, before any other await.
    if (await dir.requestPermission({ mode: 'readwrite' }) !== 'granted') throw Error('Folder access was not granted. Click Reconnect folder to try again, or link a different folder in More tools.');
    needsReconnect = false; await scanContext(); $('context-files').open = inventory.length > 0;
    say(`Reconnected to ${dir.name}.`, 'ok');
  }
  action('link', () => { stopAutoIfActive(); return needsReconnect && dir ? reconnect() : pickFolder(); });
  action('relink', () => { stopAutoIfActive(); return pickFolder(); });
  action('forget', async () => {
    if (history.length && !confirm('This removes the saved folder access and all undo history and backups from this browser. Download backups first if you may need them. Continue?')) return;
    stopAuto('idle');
    await promptFs.store.delete('session');
    dir = null; needsReconnect = false; baseline.clear(); history = []; inventory = []; clearReview();
    sentFiles.clear(); deferredRequests = []; autoRounds = 0; seenRequestKeys = new Set(); lastTokenUsage = null; lastOriginalTask = ''; lastReplyText = ''; handledReplies.clear();
    $('handoff-pane').hidden = true; $('handoff-prompt').value = '';
    $('files').replaceChildren(); $('source').value = ''; $('folder-name').textContent = '';
    updateAutoMeta(); updateContextLabel(); say('Folder and history forgotten. Link a folder to start again.', 'info');
  });

  // ---- Saved session -----------------------------------------------------------
  // Returns false if browser storage failed. Most callers can carry on; saving
  // files must not start without a stored backup.
  async function saveSession() {
    try {
      await promptFs.store.set('session', { version: 1, dir, baseline: [...baseline],
        history: history.map(({ directory, folder, created, files, state }) => ({ directory, folder, created, files, state })) });
      return true;
    } catch (e) { console.warn('prompt-fs could not save its session:', e); return false; }
  }
  async function loadSession() {
    let saved = null;
    try { saved = await promptFs.store.get('session'); } catch {}
    if (saved?.version === 1) {
      // A batch cut off mid-save (browser closed) needs checking before anything else is saved.
      history = (saved.history || []).map(batch => batch.state === 'applying' ? { ...batch, state: 'recovery' } : batch);
      baseline = new Map(saved.baseline || []);
      if (saved.dir) {
        dir = saved.dir;
        const prefs = await loadPrefs(dir.name);
        $('opt-gitignore').checked = prefs.gitignore ?? true; $('opt-tree').checked = prefs.tree ?? true; $('opt-pxpipe').checked = prefs.pxpipe ?? false;
        restoreSelection = prefs.selected || null;
        let access = 'prompt'; try { access = await dir.queryPermission({ mode: 'readwrite' }); } catch {}
        if (access === 'granted') { try { await scanContext(); say(`Reconnected to ${dir.name}.`, 'ok'); } catch (e) { say(e.message, 'error'); } }
        else { needsReconnect = true; say(`Click Reconnect folder to restore access to ${dir.name}. Your undo history was kept.`, 'info'); }
      }
      if (history.some(batch => batch.state === 'recovery')) say('A save was interrupted last time. Open More tools and use Undo last batch, or download backups.', 'warn');
    }
    updateUndoLabel(); refreshSteps(); updateChatState();
  }

  async function scanContext() {
    await permission(); const nextInventory = [], useGitignore = $('opt-gitignore').checked; let total = 0, count = 0, skipped = 0, ignored = 0;
    const selected = new Set((restoreSelection ?? inventory.filter(f => f.check?.checked).map(f => f.path)).map(pathKey)); restoreSelection = null;
    async function walk(handle, prefix = '', depth = 0, rules = []) {
      if (depth > 20) throw Error('Directory depth limit reached; link a smaller folder.');
      const entries = [];
      for await (const pair of handle.entries()) { if (++count > 10000) throw Error('Project exceeds 10,000 entries; link a smaller folder.'); entries.push(pair); }
      const gitignore = useGitignore && entries.find(([name, entry]) => name === '.gitignore' && entry.kind === 'file');
      if (gitignore) { try { rules = [...rules, compileIgnore(await (await gitignore[1].getFile()).text(), prefix)]; } catch {} }
      for (const [name, entry] of entries) {
        const path = prefix + name;
        if (excluded.test(name) || sensitive.test(path)) { skipped++; continue; }
        if (rules.length && isIgnored(path, entry.kind === 'directory', rules)) { ignored++; continue; }
        if (entry.kind === 'directory') { await walk(entry, path + '/', depth + 1, rules); continue; }
        if (!extension.test(name)) { skipped++; continue; }
        const file = await entry.getFile();
        if (file.size > FILE_LIMIT || total + file.size > SCAN_LIMIT) { skipped++; continue; }
        let content; try { content = await fileText(file, path); } catch { skipped++; continue; }
        total += file.size; nextInventory.push({ path, content, flag: secret.test(content) });
      }
    }
    await walk(dir); inventory = nextInventory; $('files').replaceChildren();
    for (const f of inventory) {
      const check = h('input', { type: 'checkbox', 'aria-label': 'Share ' + f.path }); check.checked = selected.has(pathKey(f.path)) && !f.flag; f.check = check;
      check.onclick = event => event.stopPropagation();
      check.onchange = updateContextLabel;
      f.tokens = estimateTokens(f.content);
      f.row = h('details', { className: 'row' }, h('summary', { title: 'Click to preview' }, check, h('span', { className: 'path', text: f.path }),
        f.flag ? h('span', { className: 'chip secret', text: 'possible secret', title: 'Looks like it contains a key or password. Review before sharing.' }) : null,
        h('span', { className: 'stat', text: formatTokens(f.tokens), title: 'Estimated tokens' })),
        h('pre', { className: 'plain', text: f.content }));
      $('files').append(f.row);
    }
    applyFilter(); updateContextLabel();
    const notes = [skipped && `${skipped} skipped`, ignored && `${ignored} in .gitignore`].filter(Boolean).join(', ');
    say(`${inventory.length} files found${notes ? ` (${notes})` : ''}. Tick the ones to share.${inventory.some(f => f.flag) ? ' Possible secrets start unticked.' : ''}`);
  }
  function updateContextLabel() {
    const n = inventory.filter(f => f.check?.checked).length;
    $('context-summary').textContent = inventory.length ? `Files to share (${n} of ${inventory.length})` : 'Files to share';
    refreshSteps(); if (dir) savePrefs(dir.name);
  }
  function applyFilter() {
    const q = ($('filter').value || '').trim().toLowerCase();
    for (const f of inventory) if (f.row) f.row.hidden = !!q && !f.path.toLowerCase().includes(q);
  }
  $('filter').oninput = applyFilter;
  $('select-all').onclick = () => { for (const f of inventory) if (!f.row?.hidden && !f.flag) f.check.checked = true; updateContextLabel(); };
  $('select-none').onclick = () => { for (const f of inventory) if (!f.row?.hidden) f.check.checked = false; updateContextLabel(); };
  action('scan', scanContext);
  action('changed', async () => {
    if (!baseline.size) throw Error('Send files first. Changed then ticks the files you have edited since that send.');
    await scanContext();
    const edited = inventory.filter(f => baseline.has(pathKey(f.path)) && baseline.get(pathKey(f.path)) !== f.content);
    for (const f of inventory) f.check.checked = edited.includes(f) && !f.flag;
    updateContextLabel();
    say(edited.length ? `Ticked ${edited.length} file${edited.length === 1 ? '' : 's'} edited since your last send.` : 'No shared files have changed since your last send.', edited.length ? 'ok' : 'info');
  });
  $('opt-gitignore').onchange = () => { if (dir) { savePrefs(dir.name); $('scan').click(); } };
  $('opt-tree').onchange = () => { if (dir) savePrefs(dir.name); refreshSteps(); };
  $('opt-pxpipe').onchange = () => { if (dir) savePrefs(dir.name); refreshSteps(); };
  async function pxpipeExport(files) {
    let res;
    try {
      res = await fetch(PXPIPE_BRIDGE_URL + '/export', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ files: files.map(f => ({ path: f.path, content: f.content })) })
      });
    } catch {
      throw Error('pxpipe bridge is not running. Start it with "npm run pxpipe-bridge" (or untick Compress with pxpipe).');
    }
    let data = null;
    try { data = await res.json(); } catch {}
    if (!res.ok || !data?.ok) throw Error('pxpipe export failed: ' + (data?.error || `HTTP ${res.status}`));
    return data;
  }
  async function prepareContext() {
    const chosen = inventory.filter(f => f.check.checked);
    if (!chosen.length) throw Error('Review context and select at least one file first.');
    for (const f of chosen) if (await read(f.path) !== f.content) throw Error('Context changed: ' + f.path + '. Review context again before sharing.');
    const tree = $('opt-tree').checked ? folderTree(dir.name, inventory.map(f => f.path)) : null;
    const prompt = buildContext({ folder: dir.name, files: chosen, tree });
    if (bytes(prompt) > LIMIT) throw Error('Context including formatting exceeds 2 MB. Select fewer files.');
    return { chosen, prompt };
  }
  function rememberContext(chosen) {
    for (const f of chosen) baseline.set(pathKey(f.path), f.content);
    clearReview();
  }
  action('copy', async () => {
    const { chosen, prompt } = await prepareContext();
    await navigator.clipboard.writeText(prompt); rememberContext(chosen); await saveSession();
    say(`Copied ${chosen.length} file${chosen.length === 1 ? '' : 's'}. Paste them into your chat when ready.`, 'ok');
  });
  // ---- Talking to the chat tab -------------------------------------------------
  // The panel targets the active tab in its own window. For testing, ?tab=<id>
  // pins a specific tab.
  const pinnedTab = Number(new URLSearchParams(location.search).get('tab')) || null;
  async function chatTab() {
    if (pinnedTab) return chrome.tabs.get(pinnedTab);
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    return tab;
  }
  const noAccess = () => Object.assign(Error("prompt-fs can't reach this tab. Click the prompt-fs icon while on your AI chat, or press Allow on AI chats above."), { access: true });
  async function ensureAgent(tab) {
    if (!tab?.id) throw Error('Open your AI chat in this window first.');
    if (tab.url && !sites.isSupported(tab.url)) throw Error('This tab is not a supported AI chat. Switch to ChatGPT, Claude, Gemini, AI Studio or another supported chat.');
    try { const pong = await chrome.tabs.sendMessage(tab.id, { to: 'prompt-fs-agent', type: 'ping' }); if (pong?.ok) return; } catch {}
    try { await chrome.scripting.executeScript({ target: { tabId: tab.id }, files: [...sites.agentFiles] }); }
    catch (e) { throw /permission|cannot access|must request/i.test(e.message) ? noAccess() : e; }
  }
  async function agentOnTab(tabId, type, payload = {}, knownTab = null) {
    let tab = knownTab;
    if (!tab) {
      if (!tabId) throw Error('Open your AI chat in this window first.');
      try { tab = await chrome.tabs.get(tabId); } catch { tab = null; }
      if (!tab?.id) throw Object.assign(Error('The pinned chat tab was closed.'), { tabGone: true });
    }
    await ensureAgent(tab);
    let reply;
    try { reply = await chrome.tabs.sendMessage(tab.id, { to: 'prompt-fs-agent', type, ...payload }); }
    catch (e) {
      const msg = e?.message || '';
      if (/length|exceeded|too large|memory/i.test(msg)) throw Error('Attachment payload exceeded Chrome IPC limit: ' + msg);
      throw Error('The chat tab did not answer. Reload it, then try again.');
    }
    if (reply?.error) throw Error(reply.error);
    return reply;
  }
  async function agent(type, payload = {}) {
    const tab = await chatTab();
    return agentOnTab(tab?.id, type, payload, tab);
  }
  async function updateChatState() {
    let text = 'Open your AI chat in this window.', allow = false;
    try {
      const tab = await chatTab();
      if (tab?.url) text = sites.isSupported(tab.url) ? 'Chat: ' + new URL(tab.url).hostname : 'This tab is not a supported AI chat.';
      else if (tab) { text = 'Chat tab not connected yet. Click the prompt-fs icon on it, or allow access.'; allow = true; }
      if (allow && await chrome.permissions.contains({ origins: sites.origins() })) allow = false;
    } catch {}
    $('chat-state').textContent = text; $('allow-sites').hidden = !allow;
  }
  $('allow-sites').onclick = async () => {
    // Must be called straight from the click so Chrome shows its permission prompt.
    const granted = await chrome.permissions.request({ origins: sites.origins() }).catch(() => false);
    say(granted ? 'prompt-fs can now reach supported AI chat tabs, including after reloads.' : 'Access not granted. You can still click the prompt-fs icon on your chat tab each time.', granted ? 'ok' : 'info');
    updateChatState();
  };
  if (globalThis.chrome?.tabs?.onActivated) {
    chrome.tabs.onActivated.addListener(updateChatState);
    chrome.tabs.onUpdated.addListener((id, change) => {
      if (change.url || change.status === 'complete') updateChatState();
      if (id === autoTabId && change.url && !sites.isSupported(change.url) && (autoState === 'polling' || autoState === 'awaiting_wrap_up')) {
        stopAuto('paused', 'Auto-serve stopped: pinned chat tab left supported AI chat.', 'warn');
      }
    });
  }
  if (globalThis.chrome?.tabs?.onRemoved) {
    chrome.tabs.onRemoved.addListener(id => {
      if (id === autoTabId && (autoState === 'polling' || autoState === 'awaiting_wrap_up')) {
        stopAuto('paused', 'Auto-serve stopped: pinned chat tab was closed.', 'warn');
      }
    });
  }

  action('target', async () => {
    say('Click your message box in the chat. Press Escape there to cancel.', 'info');
    const result = await agent('choose');
    if (result.cancelled) { say('Chat box selection cancelled.', 'info'); return; }
    $('target-state').textContent = 'Chat box chosen. Send appends to its current draft.';
    say('Chat box chosen. Tick your files, then press Send files to chat.', 'ok');
  });
  async function fillChat() {
    if ($('opt-pxpipe').checked) {
      const chosen = inventory.filter(f => f.check.checked);
      if (!chosen.length) throw Error('Review context and select at least one file first.');
      for (const f of chosen) if (await read(f.path) !== f.content) throw Error('Context changed: ' + f.path + '. Review context again before sharing.');
      say(`Compressing ${chosen.length} file${chosen.length === 1 ? '' : 's'} with pxpipe…`, 'info');
      const exported = await pxpipeExport(chosen);
      const tree = $('opt-tree').checked ? folderTree(dir.name, inventory.map(f => f.path)) : null;
      const prompt = buildPxpipeContext({
        folder: dir.name,
        filePaths: chosen.map(f => f.path),
        tree,
        factsheet: exported.factsheet || '',
        pageCount: exported.pages?.length || 0,
        factsheetDropped: exported.stats?.factsheetDropped || 0
      });
      if (bytes(prompt) > LIMIT) throw Error('Context header exceeds 2 MB. Select fewer files or disable folder tree.');
      const pages = exported.pages || [];
      const MAX_IPC_CHUNK_BYTES = 8 * 1024 * 1024;
      const totalB64 = pages.reduce((sum, p) => sum + (p.base64?.length || 0), 0);
      if (totalB64 <= MAX_IPC_CHUNK_BYTES) {
        await agent('fill', { prompt, images: pages });
      } else {
        await agent('fill', { prompt });
        let chunk = [], chunkBytes = 0;
        for (const p of pages) {
          const sz = p.base64?.length || 0;
          if (chunk.length && chunkBytes + sz > MAX_IPC_CHUNK_BYTES) {
            await agent('attach', { images: chunk });
            chunk = []; chunkBytes = 0;
          }
          chunk.push(p); chunkBytes += sz;
        }
        if (chunk.length) await agent('attach', { images: chunk });
      }
      rememberContext(chosen); await saveSession();
      const s = exported.stats || {};
      const savedMsg = s.percentSaved ? ` (${s.percentSaved}% saved: ${formatTokens(s.textTokens || 0)} -> ${formatTokens(s.imageTokens || 0)} tok)` : '';
      say(`Attached ${exported.pages?.length || 0} pxpipe PNG page${exported.pages?.length === 1 ? '' : 's'} for ${chosen.length} file${chosen.length === 1 ? '' : 's'}${savedMsg}. Spot-checks via READ_FILE: will send exact text.`, 'ok');
      return;
    }
    const { chosen, prompt } = await prepareContext();
    const result = await agent('fill', { prompt });
    if (result.already) { say('These files are already in the chat draft. Nothing added.', 'info'); return; }
    rememberContext(chosen); await saveSession();
    say(`Added ${chosen.length} file${chosen.length === 1 ? '' : 's'} to your chat draft. Type your request and send it, then come back for step 3.`, 'ok');
  }
  action('fill', fillChat);
  action('send', async () => {
    stopAutoIfActive();
    await scanContext();
    if (!inventory.some(f => f.check.checked)) { $('context-files').open = true; say('Tick the files you want to share, then press Send files to chat.'); return; }
    await fillChat();
  });
  async function runPreview(preparsed = null) {
    await permission(); clearReview(); const parsed = preparsed || parse($('source').value), rows = [];
    for (const f of parsed) {
      const before = await read(f.path), key = pathKey(f.path), conflict = baseline.has(key) && baseline.get(key) !== before;
      let content = f.content, error = null, edit = false;
      if (f.delete) content = null;
      else if (isEditScript(f.content)) {
        edit = true;
        try { content = applyEdits(before, f.content); if (bytes(content) > FILE_LIMIT) throw Error('the edited file would exceed 500 KB'); }
        catch (e) { error = e.message; content = before; }
      }
      rows.push({ path: f.path, content, before, conflict, error, edit });
    }
    review = rows;
    for (const f of review) {
      const check = h('input', { type: 'checkbox', 'aria-label': 'Apply ' + f.path });
      check.checked = false; check.disabled = f.conflict || !!f.error || f.before === f.content;
      check.onchange = updateSaveLabel;
      check.onclick = event => event.stopPropagation(); f.check = check;
      const kind = f.conflict ? 'conflict' : f.error ? 'failed' : f.before === f.content ? 'unchanged' : f.content === null ? 'delete' : f.before === null ? 'new' : 'modified';
      const label = { conflict: 'edited since sharing', failed: 'edit failed', unchanged: f.content === null ? 'already gone' : 'unchanged', delete: 'delete', new: 'new file', modified: f.edit ? 'edited' : 'modified' }[kind];
      const diff = ['unchanged', 'failed'].includes(kind) ? null : lineDiff(f.before ?? '', f.content ?? '');
      f.row = h('details', { className: 'row' },
        h('summary', { title: 'Click to see the changes' }, check, h('span', { className: 'path', text: f.path }),
          diff ? h('span', { className: 'stat', text: `+${diff.added} −${diff.removed}` }) : null,
          h('span', { className: 'chip ' + kind, text: label })),
        diff ? renderDiff(diff) : h('pre', { className: 'plain', text: f.error ? f.error + ' Ask the AI to resend this file with an exact SEARCH, or as a complete file.' : 'No changes.' }));
      $('changes').append(f.row);
    }
    $('review-pane').hidden = false; updateSaveLabel(); refreshSteps();
    say('Check the changes below, untick anything you don\'t want, then save.', 'info');
  }


  async function stageReplyFiles(files, replyId, tabId = null) {
    if (!files?.length) return;
    await runPreview(files);
    stagedReply = { replyId, fingerprint: JSON.stringify(files), tabId };
    for (const f of review) f.check.checked = !f.check.disabled;
    updateSaveLabel();
  }

  action('latest', async () => {
    stopAutoIfActive();
    await permission(); clearReview();
    const { files, replyId, requests: asked = [] } = await agent('latest', { inventoryPaths: inventory.map(f => f.path) });
    await stageReplyFiles(files, replyId);
    if (asked.length) await showRequests(asked);
    const count = review.filter(f => f.check.checked).length, conflicts = review.filter(f => f.conflict).length, failed = review.filter(f => f.error).length;
    const askedNote = asked.length ? ` The AI also asked to see ${asked.length} file${asked.length === 1 ? '' : 's'}; send them below.` : '';
    if (failed) say(`${failed} edit${failed === 1 ? '' : 's'} couldn't be matched to the current file${count ? `; ${count} other change${count === 1 ? ' is' : 's are'} ready to save` : ''}. Open the file marked "edit failed" for details.` + askedNote, 'warn');
    else if (conflicts) say(`${conflicts} file(s) changed since you shared context. Those files are blocked; send fresh context for them.` + askedNote);
    else if (count) say(`Found ${count} changed file${count === 1 ? '' : 's'} in the latest reply. Check them below, then save.` + askedNote, 'ok');
    else if (asked.length) say(`The AI asked to see ${asked.length} file${asked.length === 1 ? '' : 's'}. Check the list below, then press Send requested files.`, 'ok');
    else say('The latest AI files already match your folder. Nothing to save.');
  });

  // ---- READ_FILE requests -----------------------------------------------------
  // Each requested path is checked against the same safety rules as saving:
  // sensitive files (keys, .env and so on) are never offered, and possible
  // secrets start unticked. Nothing is sent until you press the button.
  async function classifyRequests(asked) {
    const items = [];
    for (const rawSpec of asked) {
      const parsed = parseRequestSpec(rawSpec);
      const row = { spec: parsed.spec, path: parsed.path, startLine: parsed.startLine, endLine: parsed.endLine, content: null, fullContent: null, state: 'found', note: '' };
      try {
        pathCheck(parsed.path);
        const full = await read(parsed.path);
        if (full === null) { row.state = 'missing'; row.note = 'not in folder'; }
        else {
          row.fullContent = full;
          const sliced = parsed.startLine ? sliceLines(full, parsed.startLine, parsed.endLine) : null;
          row.content = sliced ? sliced.text : full;
          if (sliced) row.note = `L${sliced.start}-${sliced.end}`;
          if (secret.test(full)) { row.state = 'secret'; row.note = 'possible secret'; }
        }
      } catch (e) {
        row.state = 'blocked'; row.note = /Sensitive/.test(e.message) ? 'sensitive, not sent' : /exceeds|UTF-8|Binary/.test(e.message) ? 'not a small text file' : 'unsafe path';
      }
      items.push(row);
    }
    return items;
  }

  async function showRequests(asked, preclassified = null) {
    clearRequests();
    const items = preclassified || await classifyRequests(asked);
    for (const row of items) {
      row.check = h('input', { type: 'checkbox', 'aria-label': 'Send ' + row.path });
      row.check.checked = row.state === 'found'; row.check.disabled = row.state === 'missing' || row.state === 'blocked';
      row.check.onchange = updateRequestLabel;
      const tokens = row.content ? estimateTokens(row.content) : 0;
      $('requests').append(h('div', { className: 'row' }, h('label', { className: 'request' }, row.check, h('span', { className: 'path', text: row.path }),
        row.note ? h('span', { className: 'chip ' + (row.state === 'missing' || row.state === 'found' ? 'unchanged' : 'secret'), text: row.note }) : null,
        tokens ? h('span', { className: 'stat', text: formatTokens(tokens), title: 'Estimated tokens' }) : null)));
      requests.push(row);
    }
    $('requests-pane').hidden = false; updateRequestLabel(); refreshSteps();
  }
  function updateRequestLabel() {
    const n = requests.filter(r => r.check.checked && !r.check.disabled).length;
    $('send-requests').textContent = n ? `Send ${n} requested file${n === 1 ? '' : 's'}` : 'Nothing to send';
  }
  $('skip-requests').onclick = () => { if (busy) return; stopAutoIfActive(); clearRequests(); refreshSteps(); say('Requested files skipped.', 'info'); };
  action('send-requests', async () => {
    await permission();
    const chosen = [];
    for (const r of requests) {
      if (!r.check.checked || r.check.disabled) continue;
      const full = await read(r.path); // Fresh copy, in case the file changed since the list was shown.
      if (full === null) throw Error(r.path + ' no longer exists. Click Apply latest reply again.');
      const sliced = r.startLine ? sliceLines(full, r.startLine, r.endLine) : null;
      chosen.push({
        path: sliced ? `${r.path}:${sliced.start}-${sliced.end}` : r.path,
        filePath: r.path,
        fullContent: full,
        isSlice: !!sliced,
        content: sliced ? sliced.text : full
      });
    }
    if (!chosen.length) throw Error('Tick at least one requested file, or press Skip.');
    const prompt = buildContext({ folder: dir.name, files: chosen, followUp: true });
    if (bytes(prompt) > LIMIT) throw Error('The requested files exceed 2 MB. Untick some of them.');
    const result = await agent('fill', { prompt });
    if (result.already) { say('These files are already in the chat draft. Nothing added.', 'info'); return; }
    // Remember them as shared (for conflict checks and Changed) and tick them for next time.
    for (const f of chosen) {
      baseline.set(pathKey(f.filePath), f.fullContent);
      sentFiles.set(pathKey(f.filePath), f.filePath);
      const listed = inventory.find(item => pathKey(item.path) === pathKey(f.filePath)); if (listed?.check) listed.check.checked = true;
    }
    clearRequests(); updateContextLabel(); await saveSession();
    say(`Added ${chosen.length} requested file${chosen.length === 1 ? '' : 's'} to your chat draft. Send the message, then use Apply latest reply again.`, 'ok');
  });
  action('grab', async () => {
    clearReview(); const { files } = await agent('selectedFiles');
    const manifest = JSON.stringify({ version: 1, files }, null, 2);
    if (bytes(manifest) > LIMIT) throw Error('Selected response including formatting exceeds 2 MB. Select fewer files.');
    $('source').value = manifest;
    if (dir) await runPreview(); else say(`Imported ${files.length} selected file(s). Link a folder, then paste this manifest again for that project.`);
  });
  action('selection', async () => {
    const { text } = await agent('selectedText');
    if (bytes(text) > LIMIT) throw Error('Selection exceeds 2 MB.');
    $('source').value = text; clearReview(); say('Selection loaded. Click Preview pasted reply to check it.', 'info');
  });
  action('preview', runPreview);
  function recoverySnapshot() {
    return { version: 2, created: new Date().toISOString(), batches: history.map(batch => ({
      folder: batch.folder, created: batch.created, state: batch.state,
      files: batch.files.map(({ path, before, content, attempted, restored }) => ({ path, before, after: content, attempted, restored }))
    })) };
  }
  action('export', async () => {
    if (!history.length) throw Error('No recovery backups yet.');
    const blob = new Blob([JSON.stringify(recoverySnapshot(), null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob), anchor = h('a', { href: url, download: 'prompt-fs-recovery-' + new Date().toISOString().replace(/[:.]/g, '-') + '.json' });
    root.append(anchor); anchor.click(); anchor.remove();
    setTimeout(() => URL.revokeObjectURL(url), 10000);
    say(`Recovery download requested for ${history.length} batch(es). Verify the saved file before closing. It contains original contents; store it privately.`);
  });
  async function restoreChecked(file, directory) {
    const current = await read(file.path, directory);
    if (current === file.before) { file.restored = true; return; }
    if (current !== file.content) throw Error('contents changed; manual recovery required');
    if (file.before === null) { const [p, name] = await parent(file.path, directory); await p.removeEntry(name); }
    else await write(file.path, file.before, directory);
    if (await read(file.path, directory) !== file.before) throw Error('restore verification failed');
    file.restored = true;
  }
  async function applyFiles() {
    await permission();
    if (history.some(batch => batch.state === 'recovery')) throw Error('An earlier batch needs recovery. Use Undo last batch or download all recovery backups.');
    const files = review.filter(f => f.check.checked && !f.check.disabled).map(({ path, before, content }) => ({ path, before, content, attempted: false, restored: false }));
    if (!files.length) throw Error('Preview, inspect and select changed files first.');
    const used = history.reduce((sum, batch) => sum + batch.files.reduce((n, f) => n + bytes(f.before ?? '') + bytes(f.content ?? ''), 0), 0);
    const needed = files.reduce((sum, f) => sum + bytes(f.before ?? '') + bytes(f.content ?? ''), 0);
    if (used + needed > BACKUP_LIMIT || history.length >= 20) throw Error('Recovery history limit reached. Download all backups, then close and reopen to start a new session.');
    for (const f of files) if (await read(f.path) !== f.before) throw Error('File changed after preview: ' + f.path + '. Preview again.');
    const batch = { directory: dir, folder: dir.name, created: new Date().toISOString(), files, state: 'applying' };
    // The backup must be stored before any file is touched, so an interrupted save can be undone.
    history.push(batch);
    if (!await saveSession()) { history.pop(); throw Error("Couldn't store the backup needed for undo (browser storage failed). No files were changed. Free some disk space, then press Save again."); }
    const unsaved = '\nThe files changed, but the final status could not be saved (browser storage failed). If the panel closes before the next save, this batch is treated as an interrupted save: Undo last batch still checks each file and restores it.';
    try {
      for (const f of files) {
        if (await read(f.path, batch.directory) !== f.before) throw Error('File changed during apply: ' + f.path);
        f.attempted = true;
        if (f.content === null) { const [p, name] = await parent(f.path, batch.directory); await p.removeEntry(name); }
        else await write(f.path, f.content, batch.directory);
        if (await read(f.path, batch.directory) !== f.content) throw Error('Write verification failed: ' + f.path);
      }
    } catch (e) {
      const failures = [];
      for (const f of [...files].reverse().filter(f => f.attempted)) {
        try { await restoreChecked(f, batch.directory); } catch (r) { failures.push(f.path + ': ' + r.message); }
      }
      batch.state = failures.length ? 'recovery' : 'rolled-back'; const stored = await saveSession(); clearReview();
      say('Apply failed: ' + e.message + '\n' + (failures.length ? 'Recovery incomplete:\n' + failures.join('\n') + '\nOriginal snapshots are retained. Download all recovery backups.' : 'Attempted writes restored to their original contents. Backups retained; empty created directories may remain.') + (stored ? '' : unsaved));
      return;
    }
    batch.state = 'applied';
    for (const f of files) { if (f.content === null) baseline.delete(pathKey(f.path)); else baseline.set(pathKey(f.path), f.content); }
    const stored = await saveSession(); clearReview();
    if (!stored) { say(`Applied ${files.length} file${files.length === 1 ? '' : 's'} to ${batch.folder}.` + unsaved, 'warn'); return; }
    say(`Applied ${files.length} file${files.length === 1 ? '' : 's'} to ${batch.folder}. Undo and backups are in More tools. Undo history is kept even if you close the panel or restart the browser.`, 'ok');
  }
  action('apply', applyFiles);
  action('write', async () => {
    if (stagedReply) {
      const payload = { inventoryPaths: inventory.map(f => f.path) };
      const { files, replyId } = stagedReply.tabId
        ? await agentOnTab(stagedReply.tabId, 'latest', payload)
        : await agent('latest', payload);
      if (replyId !== stagedReply.replyId || JSON.stringify(files) !== stagedReply.fingerprint) { clearReview(); throw Error('The AI reply changed after preview. Click Apply latest reply again.'); }
    }
    await applyFiles();
  });
  action('undo', async () => {
    const batch = latestBatch(); if (!batch) throw Error('Nothing to undo. Earlier recovery snapshots remain downloadable.');
    await permission(batch.directory);
    // The saved copy of a batch cut off mid-save can list written files as
    // not attempted (the flags were only updated in memory), so for recovery
    // every file is checked on disk: restoreChecked leaves originals alone,
    // restores the AI's version and refuses anything else.
    const files = batch.files.filter(f => !f.restored && (f.attempted || batch.state === 'recovery'));
    for (const f of files) {
      const current = await read(f.path, batch.directory);
      if (current !== f.content && current !== f.before) throw Error('Undo blocked: ' + batch.folder + '/' + f.path + ' changed after apply. Download recovery backups.');
    }
    const failures = [];
    for (const f of [...files].reverse()) {
      try {
        await restoreChecked(f, batch.directory);
        if (dir === batch.directory) { if (f.before === null) baseline.delete(pathKey(f.path)); else baseline.set(pathKey(f.path), f.before); }
      } catch (e) { failures.push(f.path + ': ' + e.message); }
    }
    batch.state = failures.length ? 'recovery' : 'undone'; await saveSession(); clearReview();
    say(failures.length ? 'Undo incomplete in ' + batch.folder + ':\n' + failures.join('\n') + '\nAll recovery snapshots retained. Download backups.' : 'Original file contents restored in ' + batch.folder + '. New files removed; empty directories may remain. Recovery history retained.');
  });
  // ---- Auto-serve READ_FILE loop & 1M-token handoff -------------------------
  const SETTLE_POLLS = 2; // require 2 extra consecutive unchanged polls (~3s) before concluding a reply is finished
  let pendingDoneFingerprint = null, pendingDonePolls = 0;
  function resetPendingDone() {
    pendingDoneFingerprint = null;
    pendingDonePolls = 0;
  }
  function clearAutoTimer() {
    if (autoTimer != null) {
      clearTimeout(autoTimer);
      autoTimer = null;
    }
  }
  function updateAutoMeta() {
    const parts = [];
    if (autoState === 'idle') parts.push('Auto-serve off');
    else if (autoState === 'polling') parts.push(`Auto-serving (round ${autoRounds}/${MAX_AUTO_ROUNDS})`);
    else if (autoState === 'awaiting_wrap_up') parts.push(`Waiting for wrap-up reply (round ${autoRounds})`);
    else if (autoState === 'paused') parts.push(`Paused (round ${autoRounds})`);
    else if (autoState === 'done') parts.push(`Done (round ${autoRounds})`);
    if (lastTokenUsage) {
      const limit = lastTokenUsage.limit || DEFAULT_TOKEN_LIMIT;
      const src = lastTokenUsage.source === 'page' ? 'live' : 'est.';
      parts.push(`${formatTokens(lastTokenUsage.used)} / ${formatTokens(limit)} tok (${src})`);
    }
    $('auto-meta').textContent = parts.join(' · ');
    $('auto-stop').hidden = !(autoState === 'polling' || autoState === 'awaiting_wrap_up');
  }
  function stopAuto(nextState = 'idle', message = null, tone = 'info') {
    autoRunId++;
    clearAutoTimer();
    resetPendingDone();
    autoState = nextState;
    autoTabId = null;
    $('auto-toggle').checked = false;
    updateAutoMeta();
    if (message) say(message, tone);
  }
  function stopAutoIfActive() {
    if (autoState === 'polling' || autoState === 'awaiting_wrap_up') stopAuto('idle');
  }
  function scheduleAutoPoll(runId = autoRunId) {
    clearAutoTimer();
    if (runId !== autoRunId || (autoState !== 'polling' && autoState !== 'awaiting_wrap_up')) return;
    autoTimer = setTimeout(() => {
      autoTimer = null;
      if (runId === autoRunId) pollAutoStep();
    }, AUTO_POLL_MS);
  }
  function pathDisplay(key) {
    return inventory.find(item => pathKey(item.path) === key)?.path || key;
  }
  function seedSentFilesFromBaseline() {
    sentFiles.clear();
    for (const key of baseline.keys()) sentFiles.set(key, pathDisplay(key));
  }
  function getAllSentFiles() {
    const merged = new Map(sentFiles);
    for (const key of baseline.keys()) {
      if (!merged.has(key)) merged.set(key, pathDisplay(key));
    }
    return [...merged.values()];
  }
  function openHandoffPane({ folder, originalTask, sentFiles: filesList, pendingRequests, latestReplyText, usedTokens, limitTokens }) {
    $('handoff-prompt').value = buildContinuationPrompt({
      folder,
      originalTask,
      sentFiles: filesList,
      pendingRequests,
      latestReplyText,
      usedTokens,
      limitTokens
    });
    $('handoff-pane').hidden = false;
  }
  function getThresholdTokens() {
    const raw = Number($('auto-threshold').value || 850);
    return (Number.isFinite(raw) && raw > 0 ? raw : DEFAULT_TOKEN_THRESHOLD / 1000) * 1000;
  }

  async function pollAutoStep() {
    clearAutoTimer();
    if (busy || autoInFlight) return;
    if (autoState !== 'polling' && autoState !== 'awaiting_wrap_up') return;
    if (!dir || needsReconnect || !autoTabId) {
      stopAuto('paused', needsReconnect ? 'Auto-serve paused: reconnect folder.' : 'Auto-serve paused: no folder or pinned tab.', 'warn');
      return;
    }
    const runId = autoRunId, tabId = autoTabId;
    const stale = () => runId !== autoRunId || (autoState !== 'polling' && autoState !== 'awaiting_wrap_up');
    autoInFlight = true;
    try {
      const st = await agentOnTab(tabId, 'status', { inventoryPaths: inventory.map(f => f.path) });
      if (stale()) return;
      if (busy) { scheduleAutoPoll(runId); return; }

      const tokenUsage = st.tokenUsage || { used: 0, limit: DEFAULT_TOKEN_LIMIT, source: 'estimated' };
      lastTokenUsage = tokenUsage;
      if (st.originalTask) lastOriginalTask = st.originalTask;
      if (st.replyText) lastReplyText = st.replyText;
      updateAutoMeta();

      const fingerprint = st.replyFingerprint || `${st.replyId ?? ''}:${st.requests?.length || 0}:${(st.replyText || '').length}`;
      if (st.generating || !st.hasReply || handledReplies.has(fingerprint)) {
        resetPendingDone();
        scheduleAutoPoll(runId);
        return;
      }

      if (autoState === 'awaiting_wrap_up') {
        if (st.replyError) {
          handledReplies.add(fingerprint);
          stopAuto('paused', `Auto-serve paused: wrap-up failed (${st.replyError}).`, 'warn');
          return;
        }
        if (pendingDoneFingerprint !== fingerprint) {
          pendingDoneFingerprint = fingerprint;
          pendingDonePolls = 1;
          scheduleAutoPoll(runId);
          return;
        }
        if (pendingDonePolls < SETTLE_POLLS) {
          pendingDonePolls += 1;
          scheduleAutoPoll(runId);
          return;
        }
        resetPendingDone();
        if (st.files?.length) {
          await stageReplyFiles(st.files, st.replyId, tabId);
          if (stale()) return;
        }
        handledReplies.add(fingerprint);
        openHandoffPane({
          folder: dir.name,
          originalTask: st.originalTask || lastOriginalTask,
          sentFiles: getAllSentFiles(),
          pendingRequests: deferredRequests,
          latestReplyText: st.replyText || lastReplyText,
          usedTokens: tokenUsage.used,
          limitTokens: tokenUsage.limit || DEFAULT_TOKEN_LIMIT
        });
        stopAuto('done', st.files?.length
          ? 'Wrap-up reply received and staged for review. Continuation prompt is ready below.'
          : 'Wrap-up reply received. Continuation prompt is ready below.', 'ok');
        return;
      }

      const reqs = st.requests || [];
      if (reqs.length === 0) {
        if (st.replyError) {
          handledReplies.add(fingerprint);
          stopAuto('paused', `Auto-serve paused: chat returned an error (${st.replyError}).`, 'warn');
          return;
        }
        if (pendingDoneFingerprint !== fingerprint) {
          pendingDoneFingerprint = fingerprint;
          pendingDonePolls = 1;
          scheduleAutoPoll(runId);
          return;
        }
        if (pendingDonePolls < SETTLE_POLLS) {
          pendingDonePolls += 1;
          scheduleAutoPoll(runId);
          return;
        }
        resetPendingDone();
        if (st.files?.length) {
          await stageReplyFiles(st.files, st.replyId, tabId);
          if (stale()) return;
        }
        handledReplies.add(fingerprint);
        stopAuto('done', 'Auto-serve complete: chat stopped requesting files.' + (st.files?.length ? ' Review staged changes below.' : ''), 'ok');
        return;
      }
      resetPendingDone();

      if (autoRounds >= MAX_AUTO_ROUNDS) {
        stopAuto('paused', `Auto-serve paused: reached maximum of ${MAX_AUTO_ROUNDS} rounds.`, 'warn');
        return;
      }
      const reqKey = JSON.stringify([...new Set(reqs.map(p => pathKey(p)))].sort());
      if (seenRequestKeys.has(reqKey)) {
        stopAuto('paused', 'Auto-serve paused: AI repeated a previous file request batch.', 'warn');
        return;
      }

      const classified = await classifyRequests(reqs);
      if (stale()) return;
      if (busy) { scheduleAutoPoll(runId); return; }

      if (classified.some(r => r.state === 'secret')) {
        await showRequests(reqs, classified);
        if (stale()) return;
        stopAuto('paused', 'Auto-serve paused: requested file may contain a secret. Review and send manually below.', 'warn');
        return;
      }
      if (st.draftNonEmpty) {
        stopAuto('paused', 'Auto-serve paused: chat box has unsent draft text.', 'warn');
        return;
      }

      const foundFiles = classified.filter(r => r.state === 'found').map(r => ({
        path: r.startLine ? `${r.path}:${r.startLine}-${r.endLine}` : r.path,
        filePath: r.path,
        fullContent: r.fullContent,
        isSlice: !!r.startLine,
        content: r.content
      }));
      const unavailable = classified.filter(r => r.state === 'missing' || r.state === 'blocked').map(r => ({ path: r.spec || r.path, reason: r.note }));
      if (foundFiles.length === 0 && unavailable.length === 0) {
        stopAuto('paused', 'Auto-serve paused: no sendable files in request.', 'warn');
        return;
      }

      const prompt = buildContext({ folder: dir.name, files: foundFiles, followUp: true, unavailable });
      if (bytes(prompt) > LIMIT) {
        await showRequests(reqs, classified);
        if (stale()) return;
        stopAuto('paused', 'Auto-serve paused: requested files exceed 2 MB. Select fewer files manually below.', 'warn');
        return;
      }

      const thresholdTokens = getThresholdTokens();
      const projectedTokens = tokenUsage.used + estimateTokens(prompt);
      if (projectedTokens >= thresholdTokens) {
        deferredRequests = [...reqs];
        const wrapUp = buildWrapUpPrompt({
          usedTokens: tokenUsage.used,
          limitTokens: tokenUsage.limit || DEFAULT_TOKEN_LIMIT,
          pendingRequests: reqs,
          originalTask: lastOriginalTask
        });
        if (stale()) return;
        if (busy) { scheduleAutoPoll(runId); return; }
        const fillRes = await agentOnTab(tabId, 'fill', { prompt: wrapUp, autoSend: true, rejectNonEmptyDraft: true });
        if (stale()) return;
        if (fillRes?.draftBlocked) { stopAuto('paused', 'Auto-serve paused: chat box has unsent draft text.', 'warn'); return; }
        if (fillRes?.sendFailed || !fillRes?.ok) { stopAuto('paused', 'Auto-serve paused: ' + (fillRes?.error || 'could not submit wrap-up prompt.'), 'warn'); return; }
        handledReplies.add(fingerprint);
        autoState = 'awaiting_wrap_up';
        updateAutoMeta();
        say('Near token limit — sent wrap-up prompt; waiting for final reply...', 'info');
        scheduleAutoPoll(runId);
        return;
      }

      if (stale()) return;
      if (busy) { scheduleAutoPoll(runId); return; }
      const fillRes = await agentOnTab(tabId, 'fill', { prompt, autoSend: true, rejectNonEmptyDraft: true });
      if (stale()) return;
      if (fillRes?.draftBlocked) { stopAuto('paused', 'Auto-serve paused: chat box has unsent draft text.', 'warn'); return; }
      if (fillRes?.sendFailed || !fillRes?.ok) { stopAuto('paused', 'Auto-serve paused: ' + (fillRes?.error || 'could not submit requested files.'), 'warn'); return; }

      handledReplies.add(fingerprint);
      seenRequestKeys.add(reqKey);
      autoRounds += 1;
      for (const f of foundFiles) {
        baseline.set(pathKey(f.filePath), f.fullContent);
        sentFiles.set(pathKey(f.filePath), f.filePath);
        const listed = inventory.find(item => pathKey(item.path) === pathKey(f.filePath));
        if (listed?.check) listed.check.checked = true;
      }
      updateContextLabel();
      await saveSession();
      if (stale()) return;
      updateAutoMeta();
      say(foundFiles.length
        ? `Auto-sent ${foundFiles.length} requested file${foundFiles.length === 1 ? '' : 's'} (round ${autoRounds}). Waiting for reply…`
        : `Auto-sent unavailable notice for ${unavailable.length} file${unavailable.length === 1 ? '' : 's'} (round ${autoRounds}). Waiting for reply…`, 'ok');
      scheduleAutoPoll(runId);
    } catch (e) {
      if (stale()) return;
      const tone = e.tabGone || /not a supported AI chat|closed/i.test(e.message) ? 'warn' : 'error';
      stopAuto('paused', (e.tabGone || /not a supported AI chat/i.test(e.message) ? 'Auto-serve stopped: ' : 'Auto-serve paused: ') + e.message, tone);
    } finally {
      autoInFlight = false;
    }
  }

  $('auto-toggle').onchange = async () => {
    if (!$('auto-toggle').checked) {
      stopAuto('paused', 'Auto-serve stopped.', 'info');
      return;
    }
    if (busy || autoInFlight) {
      $('auto-toggle').checked = false;
      say('Wait for the current action to finish before starting Auto-serve.', 'warn');
      return;
    }
    if (!dir || needsReconnect) {
      $('auto-toggle').checked = false;
      say(needsReconnect ? 'Reconnect your folder before starting Auto-serve.' : 'Link a folder before starting Auto-serve.', 'warn');
      return;
    }
    try {
      await permission();
      const tab = await chatTab();
      await ensureAgent(tab);
      if (!$('auto-toggle').checked) return;
      autoRunId++;
      clearAutoTimer();
      autoTabId = tab.id;
      autoState = 'polling';
      autoRounds = 0;
      handledReplies = new Set();
      deferredRequests = [];
      seenRequestKeys = new Set();
      lastTokenUsage = null;
      lastOriginalTask = '';
      lastReplyText = '';
      seedSentFilesFromBaseline();
      updateAutoMeta();
      say(`Auto-serve started on ${tab.url ? new URL(tab.url).hostname : 'chat tab'}. Watching for READ_FILE requests…`, 'info');
      await pollAutoStep();
    } catch (e) {
      stopAuto('idle', e.message, 'error');
    }
  };
  $('auto-stop').onclick = () => { stopAuto('paused', 'Auto-serve stopped.', 'info'); };
  action('build-handoff', async () => {
    if (!dir) throw Error('Link a folder first.');
    let st = null;
    try {
      const payload = { inventoryPaths: inventory.map(f => f.path) };
      st = autoTabId ? await agentOnTab(autoTabId, 'status', payload) : await agent('status', payload);
    } catch {}
    const tokenUsage = st?.tokenUsage || lastTokenUsage || { used: 0, limit: DEFAULT_TOKEN_LIMIT, source: 'estimated' };
    if (st?.tokenUsage) lastTokenUsage = st.tokenUsage;
    if (st?.originalTask) lastOriginalTask = st.originalTask;
    if (st?.replyText) lastReplyText = st.replyText;
    const pending = deferredRequests.length ? deferredRequests : (st?.requests || []);
    openHandoffPane({
      folder: dir.name,
      originalTask: st?.originalTask || lastOriginalTask,
      sentFiles: getAllSentFiles(),
      pendingRequests: pending,
      latestReplyText: st?.replyText || lastReplyText || $('source').value || '',
      usedTokens: tokenUsage.used,
      limitTokens: tokenUsage.limit || DEFAULT_TOKEN_LIMIT
    });
    updateAutoMeta();
    say('Fresh-chat continuation prompt ready below.', 'ok');
  });
  action('copy-handoff', async () => {
    const text = $('handoff-prompt').value;
    if (!text.trim()) throw Error('Nothing to copy.');
    await navigator.clipboard.writeText(text);
    say('Copied continuation prompt.', 'ok');
  });
  $('close-handoff').onclick = () => { $('handoff-pane').hidden = true; };

  promptFs.autoStep = pollAutoStep;
  loadSession();
})();
