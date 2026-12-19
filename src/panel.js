// The side panel: folder access, file selection, review, saving, undo and
// backups. It runs on the extension's own page, so chat sites never get access
// to your folder. It asks the helper in the chat tab (agent.js) to fill the
// message box and read replies.
(() => {
  'use strict';
  const promptFs = globalThis.promptFs, sites = globalThis.promptFsSites;
  const { LIMIT, FILE_LIMIT, SCAN_LIMIT, excluded, sensitive, secret, extension, bytes, pathKey, pathCheck, dirPathCheck, parse, parseRequestSpec, sliceLines, buildExecResultPrompt } = promptFs;
  const BACKUP_LIMIT = 20_000_000, AUTO_POLL_MS = 1500, MAX_AUTO_ROUNDS = 100, MAX_ERROR_RETRIES = 10, RESUME_PROMPT = 'continue where you left off', PXPIPE_BRIDGE_URL = 'http://127.0.0.1:47822', NATIVE_HOST_NAME = 'com.prompt_fs.host';
  const EAGER_FILE_LIMIT = 400, MAX_INDEX_FILES = 3000, MAX_SCAN_DIRS = 3000, MAX_SCAN_ENTRIES = 50000, MAX_DEPTH = 20, SELECT_ALL_HYDRATE_LIMIT = 300, DIR_LIST_LIMIT = 200;
  let dir = null, busy = false, review = [], inventory = [], inventoryByKey = new Map(), cachedInventoryPaths = [], baseline = new Map(), history = [];
  let workspaceMode = 'eager', scanTruncated = false, truncatedDirs = [];
  let stagedReply = null, needsReconnect = false, requests = [];
  let requestsTabId = null, handoffTabId = null, viewedTabId = null, myWindowId = null;
  let execItems = [], execTabId = null, hostPort = null, hostNextId = 1, hostRoots = {}, hostInstalled = null;
  const hostPending = new Map();
  const sessions = new Map();
  function createSession(tabId, tabHost = '') {
    return {
      tabId,
      tabHost,
      serveFiles: false,
      recoverErrors: false,
      state: 'idle', // idle | polling | awaiting_wrap_up | retry_countdown | paused | done
      phase: '',
      justStarted: false,
      runId: 0,
      timer: null,
      inFlight: false,
      rounds: 0,
      sentCount: 0,
      errorRetries: 0,
      retryAt: 0,
      retryErrorMsg: '',
      pendingErrorFp: '',
      handledReplies: new Set(),
      deferredRequests: [],
      sentFiles: new Map(),
      seenRequestKeys: new Set(),
      lastTokenUsage: null,
      lastOriginalTask: '',
      lastReplyText: '',
      pendingDoneFingerprint: null,
      pendingDonePolls: 0,
      pendingReqFingerprint: null,
      autoSawGenerating: false,
      stagedData: null,
      requestsData: null,
      handoffData: null,
      statusMsg: null,
      attention: null
    };
  }
  const activeSession = () => (viewedTabId != null ? sessions.get(viewedTabId) || null : null);
  const isViewing = tabId => tabId != null && tabId === viewedTabId;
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
    store.set({ ['folder:' + folder]: { selected, gitignore: $('opt-gitignore').checked, tree: $('opt-tree').checked, pxpipe: $('opt-pxpipe').checked, exec: $('opt-exec').checked } }).catch(() => {}); };
  let restoreSelection = null;
  const step = (id, n, label, hint) => h('button', { id, className: 'step' },
    h('span', { className: 'num', 'aria-hidden': 'true' }, h('span', { text: String(n) })),
    h('span', { id: id + '-label', className: 'label', text: label }), h('span', { id: id + '-hint', className: 'hint', text: hint }));
  const group = (title, ...kids) => h('div', { className: 'group' }, h('h3', { text: title }), ...kids);
  const autoToggleInput = h('input', { id: 'auto-toggle', type: 'checkbox' });
  autoToggleInput.checked = false;
  const thresholdInput = h('input', { id: 'auto-threshold', type: 'number', min: '100', max: '2000', step: '50', value: '850', 'aria-label': 'Wrap-up threshold in thousands of tokens' });
  thresholdInput.value = '850';
  const autoRecoverInput = h('input', { id: 'auto-recover', type: 'checkbox' });
  autoRecoverInput.checked = false;
  const recoverDelayInput = h('input', { id: 'auto-recover-delay', type: 'number', min: '2', max: '300', step: '1', value: '20', 'aria-label': 'Error retry delay in seconds' });
  recoverDelayInput.value = '20';
  const autoStopBtn = h('button', { id: 'auto-stop', className: 'small', hidden: '', text: 'Stop auto' });
  autoStopBtn.hidden = true;
  const autoSessionsEl = h('div', { id: 'auto-sessions', className: 'auto-sessions', hidden: '' });
  autoSessionsEl.hidden = true;
  const handoffPaneEl = h('div', { id: 'handoff-pane', hidden: '' },
    h('h2', { text: 'Fresh-chat continuation prompt' }),
    h('textarea', { id: 'handoff-prompt', 'aria-label': 'Fresh-chat continuation prompt' }),
    h('div', { className: 'review-actions' },
      h('button', { id: 'copy-handoff', className: 'primary', text: 'Copy continuation prompt' }),
      h('button', { id: 'fill-handoff', className: 'small', text: 'Fill into chat' }),
      h('button', { id: 'close-handoff', text: 'Dismiss' })));
  handoffPaneEl.hidden = true;
  const quickUndoBtn = h('button', { id: 'quick-undo', className: 'small', hidden: '', text: 'Undo' });
  quickUndoBtn.hidden = true;
  const pxpipeStatusEl = h('span', { id: 'pxpipe-status', className: 'pxpipe-status', hidden: '' });
  pxpipeStatusEl.hidden = true;
  const hostStatusEl = h('span', { id: 'host-status', className: 'pxpipe-status', hidden: '' });
  hostStatusEl.hidden = true;
  const execPaneEl = h('div', { id: 'exec-pane', hidden: '' },
    h('div', { className: 'exec-head' },
      h('h2', { text: 'The AI asked to run commands / code' }),
      h('button', { id: 'exec-dismiss', className: 'small', text: 'Dismiss all' })),
    h('div', { className: 'exec-root-row' },
      h('input', { id: 'exec-root', type: 'text', placeholder: 'Project folder path (e.g. E:\\projects\\my-app)', 'aria-label': 'Project folder path for local execution' }),
      h('button', { id: 'exec-save-root', className: 'small', text: 'Save path' })),
    h('p', { id: 'exec-root-note', className: 'exec-note', text: 'Saved locally per folder name. Optional for RUN_CODE snippets; required for RUN_CMD.' }),
    h('div', { id: 'exec-list' }));
  execPaneEl.hidden = true;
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
        h('div', { className: 'auto-row' },
          h('label', { className: 'auto-toggle-label', title: 'If AI Studio stops with a red (!) error, wait and auto-send "continue where you left off". Works with or without a linked folder.' }, autoRecoverInput, 'Auto-recover errors'),
          h('label', { className: 'auto-threshold-label' }, 'Retry in', recoverDelayInput, 's')),
        h('div', { className: 'auto-actions' },
          autoStopBtn,
          h('button', { id: 'build-handoff', className: 'small', text: 'Fresh-chat prompt' })),
        h('div', { id: 'auto-meta', className: 'auto-meta', text: 'Auto-serve off' }),
        autoSessionsEl),
      h('div', { className: 'status-bar' },
        h('div', { id: 'status', role: 'status', 'aria-live': 'polite', text: 'Link your project folder to start.' }),
        quickUndoBtn),
      h('div', { id: 'requests-pane', hidden: '' }, h('h2', { text: 'The AI asked to see these files' }), h('div', { id: 'requests' }),
        h('div', { className: 'review-actions' },
          h('button', { id: 'send-requests', className: 'primary', text: 'Send requested files' }),
          h('button', { id: 'send-requests-auto', className: 'small', text: 'Send & resume auto' }),
          h('button', { id: 'skip-requests', text: 'Skip' }))),
      execPaneEl,
      h('div', { id: 'review-pane', hidden: '' }, h('h2', { text: 'Changes in the latest reply' }), h('div', { id: 'changes' }),
        h('div', { className: 'review-actions' },
          h('button', { id: 'write', className: 'primary', text: 'Save files' }), h('button', { id: 'cancel', text: 'Discard' }))),
      handoffPaneEl,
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
          h('label', { title: 'Render selected files to PNG pages via Native Messaging host (or local pxpipe-bridge fallback). READ_FILE spot-checks still send exact text.' },
            h('input', { id: 'opt-pxpipe', type: 'checkbox' }), 'Compress with pxpipe (PNG)'),
          pxpipeStatusEl,
          h('label', { title: 'Tell the AI it can request RUN_CMD / RUN_CODE blocks. Runs locally via scripts/prompt-fs-host.cjs (scripts/install-host.bat) only when you click Run.' },
            h('input', { id: 'opt-exec', type: 'checkbox' }), 'Allow RUN_CMD / RUN_CODE'),
          hostStatusEl),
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
  const say = (text, tone, { showUndo = false } = {}) => {
    tone ??= /^(Applied|Added|Copied|Original file contents restored|Found \d)/.test(text) ? 'ok'
      : /failed|incomplete|blocked|conflict|changed since|refused|exceeds|Cannot|No supported|still generating|newest message is your prompt/i.test(text) ? 'warn' : 'info';
    $('status').textContent = text; $('status').setAttribute('data-tone', tone);
    quickUndoBtn.hidden = !showUndo;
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
    const checkedLazy = inventory.some(f => f.check?.checked && f.tokens == null);
    const pxTag = $('opt-pxpipe').checked ? ' (pxpipe PNG)' : '';
    const tokText = tokens === 0 && checkedLazy ? '' : ` · ~${formatTokens(tokens)} tok`;
    $('send-hint').textContent = !dir ? '' : selected ? `${selected} file${selected === 1 ? '' : 's'}${tokText}${pxTag}` : 'none selected';
    $('send-hint').title = selected ? (tokens === 0 && checkedLazy ? `${selected} file(s) selected (lazy mode)${pxTag}` : `About ${tokens.toLocaleString()} raw tokens of file contents${pxTag}`) : '';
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
  function clearRequests() { requests = []; requestsTabId = null; $('requests').replaceChildren(); $('requests-pane').hidden = true; }
  function clearReview() { clearRequests(); review = []; stagedReply = null; $('changes').replaceChildren(); $('review-pane').hidden = true; if ($('link-hint')) refreshSteps(); }
  $('cancel').onclick = clearReview;
  function updateSaveLabel() { const count = review.filter(f => f.check.checked && !f.check.disabled).length; $('write').textContent = count ? `Save ${count} file${count === 1 ? '' : 's'}` : 'Nothing to save'; }
  function latestBatch() { return [...history].reverse().find(batch => batch.state === 'applied' || batch.state === 'recovery'); }
  function updateUndoLabel() { const batch = latestBatch(); $('undo').textContent = batch ? 'Undo last batch: ' + batch.folder : 'Undo last batch'; }
  function action(id, fn) {
    $(id).onclick = async () => {
      if (busy) return;
      busy = true; $('source').disabled = true;
      root.querySelectorAll('button').forEach(b => { if (b.id !== 'allow-sites' && b.id !== 'auto-stop' && !b.className?.includes?.('auto-pill-stop')) b.disabled = true; });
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
    clearAllSessions();
    handoffTabId = null; $('handoff-pane').hidden = true; $('handoff-prompt').value = ''; updateAutoMeta(); renderSessionStrip();
    $('folder').textContent = 'Linked: ' + dir.name;
    const prefs = await loadPrefs(dir.name);
    $('opt-gitignore').checked = prefs.gitignore ?? true; $('opt-tree').checked = prefs.tree ?? true; $('opt-pxpipe').checked = prefs.pxpipe ?? false; $('opt-exec').checked = prefs.exec ?? false;
    if ($('opt-exec').checked) checkHostHealth();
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
  action('link', () => { stopAllSessions('idle'); return needsReconnect && dir ? reconnect() : pickFolder(); });
  action('relink', () => { stopAllSessions('idle'); return pickFolder(); });
  action('forget', async () => {
    if (history.length && !confirm('This removes the saved folder access and all undo history and backups from this browser. Download backups first if you may need them. Continue?')) return;
    clearAllSessions();
    await promptFs.store.delete('session');
    dir = null; needsReconnect = false; baseline.clear(); history = []; inventory = []; clearReview();
    handoffTabId = null; $('handoff-pane').hidden = true; $('handoff-prompt').value = '';
    $('files').replaceChildren(); $('source').value = ''; $('folder-name').textContent = '';
    updateAutoMeta(); renderSessionStrip(); updateContextLabel(); say('Folder and history forgotten. Link a folder to start again.', 'info');
  });

  // ---- Saved session -----------------------------------------------------------
  // Returns false if browser storage failed. Most callers can carry on; saving
  // files must not start without a stored backup.
  let saveQueue = Promise.resolve();
  function saveSession() {
    const run = async () => {
      try {
        await promptFs.store.set('session', { version: 1, dir, baseline: [...baseline],
          history: history.map(({ directory, folder, created, files, state }) => ({ directory, folder, created, files, state })) });
        return true;
      } catch (e) { console.warn('prompt-fs could not save its session:', e); return false; }
    };
    const next = saveQueue.then(run, run);
    saveQueue = next.catch(() => false);
    return next;
  }
  function getHostPort() {
    if (hostPort) return hostPort;
    if (typeof chrome?.runtime?.connectNative !== 'function') {
      const err = Error('Native Messaging API is unavailable. Reload the extension after updating permissions.');
      err.notInstalled = true;
      throw err;
    }
    const port = chrome.runtime.connectNative(NATIVE_HOST_NAME);
    port.onMessage.addListener(msg => {
      if (!msg || typeof msg !== 'object') return;
      const entry = hostPending.get(msg.id);
      if (!entry) return;
      if (msg.event) { entry.onEvent?.(msg); return; }
      hostPending.delete(msg.id);
      if (msg.ok === false) entry.reject(Error(msg.error || 'Local host error.'));
      else entry.resolve(msg);
    });
    port.onDisconnect.addListener(() => {
      const lastErr = chrome.runtime?.lastError?.message || 'Native host disconnected.';
      hostPort = null;
      const notInstalled = /not found|forbidden|unknown host/i.test(lastErr);
      if (notInstalled) hostInstalled = false;
      for (const [, entry] of hostPending) {
        const err = Error(lastErr);
        if (notInstalled) err.notInstalled = true;
        entry.reject(err);
      }
      hostPending.clear();
    });
    hostPort = port;
    return port;
  }
  function hostRequest(actionName, payload = {}, { onEvent = null, timeoutMs = 0 } = {}) {
    return new Promise((resolve, reject) => {
      let port;
      try { port = getHostPort(); } catch (e) { return reject(e); }
      const id = hostNextId++;
      let timer = null;
      if (timeoutMs > 0) {
        timer = setTimeout(() => {
          if (hostPending.has(id)) {
            hostPending.delete(id);
            reject(Error(`Local host request "${actionName}" timed out.`));
          }
        }, timeoutMs);
      }
      hostPending.set(id, {
        onEvent,
        resolve: val => { if (timer) clearTimeout(timer); resolve(val); },
        reject: err => { if (timer) clearTimeout(timer); reject(err); }
      });
      try {
        port.postMessage({ id, action: actionName, ...payload });
      } catch (e) {
        if (timer) clearTimeout(timer);
        hostPending.delete(id);
        reject(e);
      }
    });
  }
  async function checkHostHealth() {
    if (!$('opt-exec').checked) {
      hostStatusEl.hidden = true;
      return false;
    }
    hostStatusEl.hidden = false;
    hostStatusEl.textContent = 'checking host…';
    hostStatusEl.removeAttribute('data-state');
    try {
      const data = await hostRequest('ping', {}, { timeoutMs: 8000 });
      hostInstalled = true;
      hostRoots = data.roots || {};
      if (dir && hostRoots[dir.name] && !$('exec-root').value.trim()) $('exec-root').value = hostRoots[dir.name];
      hostStatusEl.textContent = `host ready · ${data.node || 'node'}`;
      hostStatusEl.setAttribute('data-state', 'ready');
      hostStatusEl.title = `Native host ${data.version || ''} (${data.configPath || ''})`;
      return true;
    } catch (e) {
      hostStatusEl.textContent = 'host offline';
      hostStatusEl.setAttribute('data-state', 'offline');
      hostStatusEl.title = 'Run scripts/install-host.bat once with your Chrome extension ID to enable local execution & server-free pxpipe.';
      return false;
    }
  }
  async function checkPxpipeHealth() {
    if (!$('opt-pxpipe').checked) {
      pxpipeStatusEl.hidden = true;
      return false;
    }
    pxpipeStatusEl.hidden = false;
    pxpipeStatusEl.textContent = 'checking…';
    pxpipeStatusEl.removeAttribute('data-state');
    if (typeof chrome?.runtime?.connectNative === 'function') {
      try {
        const data = await hostRequest('ping', {}, { timeoutMs: 8000 });
        hostInstalled = true;
        hostRoots = data.roots || {};
        if (data.pxpipe) {
          pxpipeStatusEl.textContent = `ready · ${data.model || 'pxpipe'} (native)`;
          pxpipeStatusEl.setAttribute('data-state', 'ready');
          pxpipeStatusEl.title = `Native Messaging host ${data.version || ''} (no server needed)`;
          return true;
        }
      } catch {}
    }
    try {
      const res = await fetch(PXPIPE_BRIDGE_URL + '/health');
      const data = await res.json();
      if (res.ok && data?.ok) {
        pxpipeStatusEl.textContent = `ready · ${data.model || 'pxpipe'}`;
        pxpipeStatusEl.setAttribute('data-state', 'ready');
        pxpipeStatusEl.title = `pxpipe-bridge ${data.version || ''} running on ${PXPIPE_BRIDGE_URL}`;
        return true;
      }
    } catch {}
    pxpipeStatusEl.textContent = 'offline';
    pxpipeStatusEl.setAttribute('data-state', 'offline');
    pxpipeStatusEl.title = 'Run scripts/install-host.bat (no server needed) or start pxpipe-bridge via npm run pxpipe-bridge.';
    return false;
  }
  async function loadSession() {
    try {
      const savedPrefs = await store?.get(['prefs:auto-threshold', 'prefs:auto-recover-delay']);
      const savedThreshold = savedPrefs?.['prefs:auto-threshold'];
      if (Number.isFinite(Number(savedThreshold)) && Number(savedThreshold) > 0) $('auto-threshold').value = String(savedThreshold);
      const savedDelay = savedPrefs?.['prefs:auto-recover-delay'];
      if (Number.isFinite(Number(savedDelay)) && Number(savedDelay) >= 2) $('auto-recover-delay').value = String(savedDelay);
    } catch {}
    let saved = null;
    try { saved = await promptFs.store.get('session'); } catch {}
    if (saved?.version === 1) {
      // A batch cut off mid-save (browser closed) needs checking before anything else is saved.
      history = (saved.history || []).map(batch => batch.state === 'applying' ? { ...batch, state: 'recovery' } : batch);
      baseline = new Map(saved.baseline || []);
      if (saved.dir) {
        dir = saved.dir;
        const prefs = await loadPrefs(dir.name);
        $('opt-gitignore').checked = prefs.gitignore ?? true; $('opt-tree').checked = prefs.tree ?? true; $('opt-pxpipe').checked = prefs.pxpipe ?? false; $('opt-exec').checked = prefs.exec ?? false;
        if ($('opt-pxpipe').checked) checkPxpipeHealth();
        if ($('opt-exec').checked) checkHostHealth();
        restoreSelection = prefs.selected || null;
        let access = 'prompt'; try { access = await dir.queryPermission({ mode: 'readwrite' }); } catch {}
        if (access === 'granted') {
          try {
            await scanContext();
            $('context-files').open = inventory.length > 0;
            say(`Reconnected to ${dir.name}.${inventory.some(f => f.flag) ? ' Possible secrets start unticked.' : ''}`, 'ok');
          } catch (e) { say(e.message, 'error'); }
        } else { needsReconnect = true; say(`Click Reconnect folder to restore access to ${dir.name}. Your undo history was kept.`, 'info'); }
      }
      if (history.some(batch => batch.state === 'recovery')) say('A save was interrupted last time. Open More tools and use Undo last batch, or download backups.', 'warn');
    }
    updateUndoLabel(); refreshSteps(); updateChatState();
  }

  async function hydrateFile(f) {
    if (f.content !== null) return f.content;
    const file = f.handle ? await f.handle.getFile() : null;
    let content;
    if (file) content = await fileText(file, f.path);
    else {
      content = await read(f.path);
      if (content === null) throw Error('File no longer exists: ' + f.path);
    }
    f.content = content;
    f.flag = secret.test(content);
    f.tokens = estimateTokens(content);
    if (f.statEl) f.statEl.textContent = formatTokens(f.tokens);
    if (f.flag && f.summaryEl && !f.secretChipEl) {
      f.secretChipEl = h('span', { className: 'chip secret', text: 'possible secret', title: 'Looks like it contains a key or password. Review before sharing.' });
      if (f.statEl && f.summaryEl.insertBefore) f.summaryEl.insertBefore(f.secretChipEl, f.statEl);
      else f.summaryEl.append(f.secretChipEl);
    }
    return content;
  }

  async function scanContext() {
    await permission();
    const useGitignore = $('opt-gitignore').checked;
    let count = 0, skipped = 0, ignored = 0, dirsEnqueued = 1;
    scanTruncated = false;
    truncatedDirs = [];
    const selected = new Set((restoreSelection ?? inventory.filter(f => f.check?.checked).map(f => f.path)).map(pathKey));
    restoreSelection = null;

    // Phase 1: Bounded Breadth-First Search (discovers all top-level project folders first; never throws at 10k entries).
    const discovered = [];
    const queue = [{ handle: dir, prefix: '', depth: 0, rules: [] }];
    let head = 0;
    while (head < queue.length) {
      const { handle, prefix, depth, rules: parentRules } = queue[head++];
      let rules = parentRules;
      const dirFiles = [], dirSubdirs = [];
      let gitignoreHandle = null;
      try {
        for await (const [name, entry] of handle.entries()) {
          if (++count > MAX_SCAN_ENTRIES) { scanTruncated = true; break; }
          if (useGitignore && name === '.gitignore' && entry.kind === 'file') {
            gitignoreHandle = entry;
            continue;
          }
          const relPath = prefix + name;
          if (excluded.test(name) || sensitive.test(relPath)) { skipped++; continue; }
          if (entry.kind === 'directory') {
            dirSubdirs.push({ name, path: relPath, entry });
          } else {
            if (!extension.test(name)) { skipped++; continue; }
            dirFiles.push({ name, path: relPath, entry });
          }
        }
      } catch {
        continue;
      }
      if (gitignoreHandle) {
        try { rules = [...rules, compileIgnore(await (await gitignoreHandle.getFile()).text(), prefix)]; } catch {}
      }
      dirFiles.sort((a, b) => a.name.localeCompare(b.name));
      dirSubdirs.sort((a, b) => a.name.localeCompare(b.name));

      for (const f of dirFiles) {
        if (rules.length && isIgnored(f.path, false, rules)) { ignored++; continue; }
        if (discovered.length >= MAX_INDEX_FILES) { scanTruncated = true; continue; }
        discovered.push({ path: f.path, handle: f.entry, content: null, flag: null, tokens: null, invalid: false, _secretWarned: false });
      }
      for (const d of dirSubdirs) {
        if (rules.length && isIgnored(d.path, true, rules)) { ignored++; continue; }
        if (depth + 1 > MAX_DEPTH || dirsEnqueued >= MAX_SCAN_DIRS || scanTruncated || discovered.length >= MAX_INDEX_FILES) {
          scanTruncated = true;
          if (truncatedDirs.length < 200) truncatedDirs.push(d.path);
          continue;
        }
        dirsEnqueued++;
        queue.push({ handle: d.entry, prefix: d.path + '/', depth: depth + 1, rules });
      }
    }

    // Phase 2: Eager hydration for normal repos (<= 400 files), lazy hydration for huge multi-project roots.
    const nextInventory = [];
    if (discovered.length <= EAGER_FILE_LIMIT && !scanTruncated) {
      workspaceMode = 'eager';
      let total = 0;
      for (const item of discovered) {
        try {
          const file = await item.handle.getFile();
          if (file.size > FILE_LIMIT || total + file.size > SCAN_LIMIT) { skipped++; continue; }
          const content = await fileText(file, item.path);
          total += file.size;
          item.content = content;
          item.flag = secret.test(content);
          item.tokens = estimateTokens(content);
          nextInventory.push(item);
        } catch {
          skipped++;
        }
      }
    } else {
      workspaceMode = 'lazy';
      for (const item of discovered) {
        if (selected.has(pathKey(item.path))) {
          try { await hydrateFile(item); } catch { item.invalid = true; }
        }
        nextInventory.push(item);
      }
    }

    inventory = nextInventory;
    inventoryByKey = new Map(inventory.map(f => [pathKey(f.path), f]));
    cachedInventoryPaths = inventory.map(f => f.path);
    $('files').replaceChildren();
    const frag = document.createDocumentFragment ? document.createDocumentFragment() : null;
    const container = frag || $('files');
    for (const f of inventory) {
      const check = h('input', { type: 'checkbox', 'aria-label': 'Share ' + f.path });
      check.checked = selected.has(pathKey(f.path)) && !f.flag && !f.invalid;
      check.disabled = !!f.invalid;
      f.check = check;
      check.onclick = event => event.stopPropagation();
      check.onchange = async () => {
        if (check.checked && f.content === null) {
          try {
            await hydrateFile(f);
            if (f.flag && !f._secretWarned) {
              f._secretWarned = true;
              check.checked = false;
              say(`Possible secret in ${f.path}. Click again if you are sure you want to share it.`, 'warn');
            }
          } catch (e) {
            f.invalid = true;
            check.checked = false;
            check.disabled = true;
            say(e.message, 'warn');
          }
        }
        updateContextLabel();
      };
      f.statEl = h('span', { className: 'stat', text: f.tokens != null ? formatTokens(f.tokens) : 'lazy', title: f.tokens != null ? 'Estimated tokens' : 'Click to inspect or tick to load' });
      f.secretChipEl = f.flag ? h('span', { className: 'chip secret', text: 'possible secret', title: 'Looks like it contains a key or password. Review before sharing.' }) : null;
      f.summaryEl = h('summary', { title: 'Click to preview' }, check, h('span', { className: 'path', text: f.path }), f.secretChipEl, f.statEl);
      f.row = h('details', { className: 'row' }, f.summaryEl);
      f.row.ontoggle = async () => {
        if (f.row.open) {
          if (!f._pre) {
            f._pre = h('pre', { className: 'plain', text: f.content !== null ? f.content : 'Loading…' });
            f.row.append(f._pre);
          }
          if (f.content === null) {
            try {
              await hydrateFile(f);
              f._pre.textContent = f.content;
            } catch (e) {
              f.invalid = true;
              f.check.checked = false;
              f.check.disabled = true;
              f._pre.textContent = e.message;
            }
          }
        } else if (workspaceMode === 'lazy' && f._pre) {
          f._pre.remove();
          f._pre = null;
        }
      };
      container.append(f.row);
    }
    if (frag) $('files').append(frag);
    applyFilter(); updateContextLabel();
    const notes = [skipped && `${skipped} skipped`, ignored && `${ignored} in .gitignore`, scanTruncated && 'large workspace: lazy mode'].filter(Boolean).join(', ');
    const extra = scanTruncated
      ? ' Use Filter to pick files, or let the AI explore any subfolder with LIST_DIR: / READ_FILE:.'
      : (inventory.some(f => f.flag) ? ' Possible secrets start unticked.' : '');
    say(`${inventory.length} files indexed${notes ? ` (${notes})` : ''}. Tick the ones to share.${extra}`);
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
  action('select-all', async () => {
    const visible = inventory.filter(f => !f.row?.hidden && !f.invalid && !f.check?.disabled);
    const unhydrated = visible.filter(f => f.content === null);
    if (unhydrated.length > SELECT_ALL_HYDRATE_LIMIT) {
      say(`Too many uninspected files (${unhydrated.length}) to Select All safely. Narrow the list with Filter first.`, 'warn');
      return;
    }
    for (const f of unhydrated) {
      try { await hydrateFile(f); } catch { f.invalid = true; f.check.disabled = true; }
    }
    for (const f of visible) if (!f.invalid && !f.flag) f.check.checked = true;
    updateContextLabel();
  });
  $('select-none').onclick = () => { for (const f of inventory) if (!f.row?.hidden) f.check.checked = false; updateContextLabel(); };
  action('scan', scanContext);
  action('changed', async () => {
    if (!baseline.size) throw Error('Send files first. Changed then ticks the files you have edited since that send.');
    await scanContext();
    const edited = [];
    for (const f of inventory) {
      const key = pathKey(f.path);
      if (!baseline.has(key)) continue;
      if (f.content === null) { try { await hydrateFile(f); } catch { continue; } }
      if (baseline.get(key) !== f.content) edited.push(f);
    }
    for (const f of inventory) f.check.checked = edited.includes(f) && !f.flag;
    updateContextLabel();
    say(edited.length ? `Ticked ${edited.length} file${edited.length === 1 ? '' : 's'} edited since your last send.` : 'No shared files have changed since your last send.', edited.length ? 'ok' : 'info');
  });
  $('opt-gitignore').onchange = () => { if (dir) { savePrefs(dir.name); $('scan').click(); } };
  $('opt-tree').onchange = () => { if (dir) savePrefs(dir.name); refreshSteps(); };
  $('opt-pxpipe').onchange = () => { if (dir) savePrefs(dir.name); refreshSteps(); checkPxpipeHealth(); };
  $('opt-exec').onchange = () => { if (dir) savePrefs(dir.name); checkHostHealth(); };
  $('auto-threshold').onchange = () => {
    const val = Number($('auto-threshold').value);
    if (store && Number.isFinite(val) && val > 0) store.set({ 'prefs:auto-threshold': val }).catch(() => {});
  };
  $('auto-recover-delay').onchange = () => {
    const val = Number($('auto-recover-delay').value);
    if (store && Number.isFinite(val) && val >= 2) store.set({ 'prefs:auto-recover-delay': val }).catch(() => {});
  };
  async function pxpipeExport(files) {
    // Prefer zero-server Native Messaging host when installed; fall back to HTTP bridge.
    if (typeof chrome?.runtime?.connectNative === 'function' && hostInstalled !== false) {
      const pageBuckets = [];
      try {
        const data = await hostRequest('export', { files: files.map(f => ({ path: f.path, content: f.content })) }, {
          onEvent: ev => {
            if (ev.event !== 'pageChunk') return;
            const bucket = pageBuckets[ev.pageIndex] || (pageBuckets[ev.pageIndex] = {
              name: ev.name, mimeType: ev.mimeType || 'image/png', parts: []
            });
            bucket.parts[ev.chunkIndex] = ev.data || '';
          }
        });
        hostInstalled = true;
        const pages = pageBuckets.filter(Boolean).map(b => ({
          name: b.name, mimeType: b.mimeType, base64: b.parts.join('')
        }));
        return { ok: true, pages, factsheet: data.factsheet || '', stats: data.stats || {} };
      } catch (e) {
        if (!e.notInstalled && !/pxpipe/i.test(e.message)) throw e;
      }
    }
    let res;
    try {
      res = await fetch(PXPIPE_BRIDGE_URL + '/export', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ files: files.map(f => ({ path: f.path, content: f.content })) })
      });
    } catch {
      throw Error('pxpipe bridge is not running. Start it with "npm run pxpipe-bridge" (or install the Native host via scripts/install-host.bat).');
    }
    let data = null;
    try { data = await res.json(); } catch {}
    if (!res.ok || !data?.ok) throw Error('pxpipe export failed: ' + (data?.error || `HTTP ${res.status}`));
    return data;
  }
  async function loadAndVerifyChosen() {
    const chosen = inventory.filter(f => f.check.checked);
    if (!chosen.length) throw Error('Review context and select at least one file first.');
    for (const f of chosen) {
      if (f.content === null) {
        await hydrateFile(f);
        if (f.flag && !f._secretWarned) {
          f._secretWarned = true;
          f.check.checked = false;
          updateContextLabel();
          throw Error('Possible secret detected in ' + f.path + '. Review and tick it again if you really want to share it.');
        }
      } else if (await read(f.path) !== f.content) {
        throw Error('Context changed: ' + f.path + '. Review context again before sharing.');
      }
    }
    return chosen;
  }
  function buildWorkspaceTree() {
    return $('opt-tree').checked ? folderTree(dir.name, cachedInventoryPaths, 2000, { extraDirs: truncatedDirs, truncated: scanTruncated }) : null;
  }
  async function prepareContext() {
    const chosen = await loadAndVerifyChosen();
    const tree = buildWorkspaceTree();
    const prompt = buildContext({ folder: dir.name, files: chosen, tree, execEnabled: $('opt-exec').checked });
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
      if (tab?.id && (viewedTabId == null || pinnedTab)) viewedTabId = tab.id;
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
  if (globalThis.chrome?.windows?.getCurrent) {
    chrome.windows.getCurrent().then(w => { myWindowId = w?.id ?? null; }).catch(() => {});
  }
  if (globalThis.chrome?.tabs?.onActivated) {
    chrome.tabs.onActivated.addListener(info => {
      if (pinnedTab) return;
      if (myWindowId != null && info?.windowId != null && info.windowId !== myWindowId) return;
      updateChatState();
      if (info?.tabId != null) syncPanelToTab(info.tabId);
    });
    chrome.tabs.onUpdated.addListener((id, change) => {
      if (change.url || change.status === 'complete') updateChatState();
      const s = sessions.get(id);
      if (s && (s.state === 'polling' || s.state === 'awaiting_wrap_up' || s.state === 'retry_countdown')) {
        if (change.url && !sites.isSupported(change.url)) {
          stopSession(id, 'paused', 'Auto-serve stopped: pinned chat tab left supported AI chat.', 'warn', { attention: 'paused' });
        } else if (change.status === 'complete' && !change.url) {
          scheduleAutoPoll(s, s.runId, 200);
        }
      }
    });
  }
  if (globalThis.chrome?.tabs?.onRemoved) {
    chrome.tabs.onRemoved.addListener(id => {
      const s = sessions.get(id);
      if (s) {
        s.runId++;
        clearSessionTimer(s);
        sessions.delete(id);
      }
      if (requestsTabId === id) clearRequests();
      if (stagedReply?.tabId === id) clearReview();
      if (handoffTabId === id) { handoffTabId = null; $('handoff-pane').hidden = true; }
      if (isViewing(id)) {
        $('auto-toggle').checked = false;
        $('auto-recover').checked = false;
        updateAutoMeta();
        if (s && (s.state === 'polling' || s.state === 'awaiting_wrap_up' || s.state === 'retry_countdown')) {
          say('Auto-serve stopped: pinned chat tab was closed.', 'warn');
        }
      }
      renderSessionStrip();
    });
  }
  if (typeof document.addEventListener === 'function') {
    document.addEventListener('visibilitychange', () => {
      if (document.hidden) return;
      for (const s of sessions.values()) {
        if ((s.state === 'polling' || s.state === 'awaiting_wrap_up' || s.state === 'retry_countdown') && !s.inFlight) {
          scheduleAutoPoll(s, s.runId, 50);
        }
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
      const chosen = await loadAndVerifyChosen();
      say(`Compressing ${chosen.length} file${chosen.length === 1 ? '' : 's'} with pxpipe…`, 'info');
      const exported = await pxpipeExport(chosen);
      const tree = buildWorkspaceTree();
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
    try { const tab = await chatTab(); if (tab?.id) stopActiveIfRunning(tab.id); } catch {}
    if (!inventory.length) await scanContext();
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
      if (f.error || f.conflict) {
        const resendBtn = h('button', { className: 'small resend-btn', text: 'Ask AI to resend' });
        resendBtn.onclick = async () => {
          try {
            await agent('fill', {
              prompt: `Please resend FILE: ${f.path} with exact SEARCH/REPLACE blocks matching the current file (or the complete file).`,
              appendTaskMarker: false
            });
            say(`Filled resend request for ${f.path} into chat draft.`, 'ok');
          } catch (e) { say(e.message, 'error'); }
        };
        f.row.append(resendBtn);
      }
      if (review.length <= 2 || f.error) f.row.open = true;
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
    let tab = null;
    try { tab = await chatTab(); if (tab?.id) stopActiveIfRunning(tab.id); } catch {}
    await permission(); clearReview();
    const { files, replyId, requests: asked = [], dirRequests: askedDirs = [], execRequests: askedExec = [] } = await agent('latest', { inventoryPaths: cachedInventoryPaths });
    await stageReplyFiles(files, replyId, tab?.id ?? null);
    const totalAsked = asked.length + askedDirs.length;
    if (totalAsked) await showRequests(asked, null, askedDirs, tab?.id ?? null);
    if (askedExec.length) await showExecRequests(askedExec, tab?.id ?? null);
    const count = review.filter(f => f.check.checked).length, conflicts = review.filter(f => f.conflict).length, failed = review.filter(f => f.error).length;
    const askedLabel = askedDirs.length
      ? `${totalAsked} item${totalAsked === 1 ? '' : 's'}`
      : `${asked.length} file${asked.length === 1 ? '' : 's'}`;
    const askedNote = totalAsked ? ` The AI also asked to see ${askedLabel}; send them below.` : '';
    const execNote = askedExec.length ? ` The AI also asked to run ${askedExec.length} command/code block${askedExec.length === 1 ? '' : 's'} below.` : '';
    if (failed) say(`${failed} edit${failed === 1 ? '' : 's'} couldn't be matched to the current file${count ? `; ${count} other change${count === 1 ? ' is' : 's are'} ready to save` : ''}. Open the file marked "edit failed" for details.` + askedNote + execNote, 'warn');
    else if (conflicts) say(`${conflicts} file(s) changed since you shared context. Those files are blocked; send fresh context for them.` + askedNote + execNote);
    else if (count) say(`Found ${count} changed file${count === 1 ? '' : 's'} in the latest reply. Check them below, then save.` + askedNote + execNote, 'ok');
    else if (totalAsked) say(`The AI asked to see ${askedLabel}. Check the list below, then press Send requested files.` + execNote, 'ok');
    else if (askedExec.length) say(`The AI asked to run ${askedExec.length} command/code block${askedExec.length === 1 ? '' : 's'}. Review and click Run below.`, 'ok');
    else say('The latest AI files already match your folder. Nothing to save.');
  });

  // ---- READ_FILE & LIST_DIR requests -----------------------------------------
  async function listDirectory(relPath, { maxEntries = DIR_LIST_LIMIT, maxScan = 10000 } = {}) {
    const useGitignore = $('opt-gitignore').checked;
    let rules = [];
    const readIgnore = async (handle, prefix) => {
      if (!useGitignore) return;
      try {
        const fh = await handle.getFileHandle('.gitignore');
        rules = [...rules, compileIgnore(await (await fh.getFile()).text(), prefix)];
      } catch {}
    };
    let current = dir;
    await readIgnore(current, '');
    if (relPath !== '.') {
      let prefix = '';
      for (const part of relPath.split('/')) {
        const nextPath = prefix + part;
        if (excluded.test(part) || sensitive.test(nextPath)) throw Error('Blocked directory: ' + relPath);
        if (rules.length && isIgnored(nextPath, true, rules)) throw Error('Ignored by .gitignore: ' + relPath);
        current = await current.getDirectoryHandle(part);
        prefix = nextPath + '/';
        await readIgnore(current, prefix);
      }
    }
    const basePrefix = relPath === '.' ? '' : relPath + '/';
    const dirs = [], files = [];
    let scanned = 0, total = 0;
    for await (const [name, entry] of current.entries()) {
      if (++scanned > maxScan) break;
      const entryPath = basePrefix + name;
      if (excluded.test(name) || sensitive.test(entryPath)) continue;
      if (rules.length && isIgnored(entryPath, entry.kind === 'directory', rules)) continue;
      total++;
      if (entry.kind === 'directory') dirs.push({ name, kind: 'directory' });
      else files.push({ name, kind: 'file', entry });
    }
    dirs.sort((a, b) => a.name.localeCompare(b.name));
    files.sort((a, b) => a.name.localeCompare(b.name));
    const combined = [...dirs, ...files].slice(0, maxEntries);
    const entries = [];
    for (const item of combined) {
      if (item.kind === 'directory') { entries.push({ name: item.name, kind: 'directory' }); continue; }
      let size = null;
      try { size = (await item.entry.getFile()).size; } catch {}
      entries.push({ name: item.name, kind: 'file', size });
    }
    return { path: relPath, entries, total, truncated: total > entries.length || scanned > maxScan };
  }

  async function classifyRequests(asked, askedDirs = []) {
    const items = [];
    for (const rawDir of askedDirs) {
      const row = { kind: 'dir', spec: rawDir, path: rawDir, dirListing: null, state: 'found', note: '' };
      try {
        const norm = dirPathCheck(rawDir);
        row.path = norm;
        const listing = await listDirectory(norm);
        row.dirListing = listing;
        row.note = `${listing.total} entr${listing.total === 1 ? 'y' : 'ies'}`;
      } catch (e) {
        if (e.name === 'NotFoundError') { row.state = 'missing'; row.note = 'not in folder'; }
        else if (e.name === 'TypeMismatchError') { row.state = 'missing'; row.note = 'not a directory'; }
        else if (/Ignored by \.gitignore/.test(e.message)) { row.state = 'blocked'; row.note = 'in .gitignore'; }
        else { row.state = 'blocked'; row.note = /Sensitive/.test(e.message) ? 'sensitive, not sent' : 'unsafe path'; }
      }
      items.push(row);
    }
    for (const rawSpec of asked) {
      const parsed = parseRequestSpec(rawSpec);
      const row = { kind: 'file', spec: parsed.spec, path: parsed.path, startLine: parsed.startLine, endLine: parsed.endLine, content: null, fullContent: null, state: 'found', note: '' };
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

  async function showRequests(asked, preclassified = null, askedDirs = [], tabId = null) {
    clearRequests();
    requestsTabId = tabId;
    const items = preclassified || await classifyRequests(asked, askedDirs);
    for (const row of items) {
      const labelText = row.kind === 'dir' ? `LIST_DIR: ${row.path}` : row.path;
      row.check = h('input', { type: 'checkbox', 'aria-label': 'Send ' + labelText });
      row.check.checked = row.state === 'found'; row.check.disabled = row.state === 'missing' || row.state === 'blocked';
      row.check.onchange = updateRequestLabel;
      const tokens = row.content ? estimateTokens(row.content) : 0;
      $('requests').append(h('div', { className: 'row' }, h('label', { className: 'request' }, row.check, h('span', { className: 'path', text: labelText }),
        row.note ? h('span', { className: 'chip ' + (row.state === 'missing' || row.state === 'found' ? 'unchanged' : 'secret'), text: row.note }) : null,
        tokens ? h('span', { className: 'stat', text: formatTokens(tokens), title: 'Estimated tokens' }) : null)));
      requests.push(row);
    }
    $('requests-pane').hidden = false; updateRequestLabel(); refreshSteps();
  }
  function updateRequestLabel() {
    const checked = requests.filter(r => r.check.checked && !r.check.disabled);
    const hasDir = checked.some(r => r.kind === 'dir');
    const noun = hasDir ? 'item' : 'file';
    $('send-requests').textContent = checked.length ? `Send ${checked.length} requested ${noun}${checked.length === 1 ? '' : 's'}` : 'Nothing to send';
  }
  $('skip-requests').onclick = () => {
    if (busy) return;
    const targetId = requestsTabId ?? viewedTabId;
    const s = targetId != null ? sessions.get(targetId) : null;
    if (s) s.requestsData = null;
    if (targetId != null) stopActiveIfRunning(targetId);
    clearRequests(); refreshSteps(); say('Requested files skipped.', 'info');
  };
  async function sendCheckedRequests({ autoResume = false } = {}) {
    await permission();
    const targetTabId = requestsTabId;
    const chosenFiles = [], chosenDirs = [];
    for (const r of requests) {
      if (!r.check.checked || r.check.disabled) continue;
      if (r.kind === 'dir') {
        chosenDirs.push(await listDirectory(r.path));
        continue;
      }
      const full = await read(r.path); // Fresh copy, in case the file changed since the list was shown.
      if (full === null) throw Error(r.path + ' no longer exists. Click Apply latest reply again.');
      const sliced = r.startLine ? sliceLines(full, r.startLine, r.endLine) : null;
      chosenFiles.push({
        path: sliced ? `${r.path}:${sliced.start}-${sliced.end}` : r.path,
        filePath: r.path,
        fullContent: full,
        isSlice: !!sliced,
        content: sliced ? sliced.text : full
      });
    }
    const totalCount = chosenFiles.length + chosenDirs.length;
    if (!totalCount) throw Error('Tick at least one requested item, or press Skip.');
    const prompt = buildContext({ folder: dir.name, files: chosenFiles, dirs: chosenDirs, followUp: true, execEnabled: $('opt-exec').checked });
    if (bytes(prompt) > LIMIT) throw Error('The requested items exceed 2 MB. Untick some of them.');
    const result = targetTabId != null
      ? await agentOnTab(targetTabId, 'fill', { prompt, autoSend: autoResume })
      : await agent('fill', { prompt, autoSend: autoResume });
    if (result.already) { say('These items are already in the chat draft. Nothing added.', 'info'); return; }
    if (autoResume && result.sendFailed) throw Error(result.error || 'Could not submit requested items.');
    const s = targetTabId != null ? sessions.get(targetTabId) : null;
    for (const f of chosenFiles) {
      baseline.set(pathKey(f.filePath), f.fullContent);
      s?.sentFiles.set(pathKey(f.filePath), f.filePath);
      const listed = inventoryByKey.get(pathKey(f.filePath));
      if (listed) {
        if (listed.tokens == null && f.fullContent != null) {
          listed.tokens = estimateTokens(f.fullContent);
          if (listed.statEl) listed.statEl.textContent = formatTokens(listed.tokens);
        }
        if (listed.check) listed.check.checked = true;
      }
    }
    if (s) s.requestsData = null;
    clearRequests(); updateContextLabel(); await saveSession();
    if (autoResume && targetTabId != null) {
      await startSessionOnTab(targetTabId, { serveFiles: true, recoverErrors: s?.recoverErrors || $('auto-recover').checked, preserveCounters: true });
    } else {
      const noun = chosenDirs.length ? 'item' : 'file';
      say(`Added ${totalCount} requested ${noun}${totalCount === 1 ? '' : 's'} to your chat draft. Send the message, then use Apply latest reply again.`, 'ok');
    }
  }
  // ---- RUN_CMD / RUN_CODE execution requests -------------------------------
  function clearExecRequests() {
    execItems = [];
    execTabId = null;
    $('exec-list').replaceChildren();
    $('exec-pane').hidden = true;
  }
  $('exec-dismiss').onclick = clearExecRequests;
  $('exec-save-root').onclick = async () => {
    if (!dir) return say('Link a project folder first.', 'warn');
    const p = $('exec-root').value.trim();
    try {
      const data = await hostRequest('setRoot', { folder: dir.name, path: p });
      hostInstalled = true;
      hostRoots = data.roots || {};
      say(p ? `Saved local path for "${dir.name}".` : `Cleared saved path for "${dir.name}".`, 'ok');
    } catch (e) {
      say(e.notInstalled ? 'Native host not installed. Run scripts/install-host.bat once.' : e.message, 'error');
    }
  };
  async function showExecRequests(items = [], tabId = null) {
    execItems = items.map(it => ({ ...it, running: false, result: null }));
    execTabId = tabId;
    if (dir && hostRoots[dir.name]) $('exec-root').value = hostRoots[dir.name];
    else if (dir && hostInstalled !== false && typeof chrome?.runtime?.connectNative === 'function') {
      try {
        const data = await hostRequest('listRoots', {}, { timeoutMs: 4000 });
        hostInstalled = true;
        hostRoots = data.roots || {};
        if (hostRoots[dir.name]) $('exec-root').value = hostRoots[dir.name];
      } catch {}
    }
    const list = $('exec-list');
    list.replaceChildren();
    for (const item of execItems) {
      const badge = h('span', { className: 'exec-badge', text: item.kind === 'code' ? item.lang.toUpperCase() : 'CMD' });
      const titleText = item.kind === 'code'
        ? `${item.code.split('\n')[0].slice(0, 72)}${item.code.includes('\n') ? ' …' : ''}`
        : item.code;
      const runBtn = h('button', { className: 'primary small', text: 'Run' });
      const skipBtn = h('button', { className: 'small', text: 'Skip' });
      const statusBadge = h('span', { className: 'exec-status', hidden: '' });
      statusBadge.hidden = true;
      const secretWarn = h('div', { className: 'exec-secret-warn', hidden: '', text: 'Warning: output matched a possible secret pattern. Review or redact before sending.' });
      secretWarn.hidden = true;
      const outArea = h('textarea', { className: 'exec-output', rows: 6, hidden: '', 'aria-label': 'Execution output preview' });
      outArea.hidden = true;
      const sendOutBtn = h('button', { className: 'primary small', hidden: '', text: 'Send output' });
      sendOutBtn.hidden = true;
      const sendResumeBtn = h('button', { className: 'small', hidden: '', text: 'Send & resume auto' });
      sendResumeBtn.hidden = true;
      const codePreview = h('pre', { className: 'exec-code', text: item.code });
      const card = h('div', { className: 'exec-card' },
        h('div', { className: 'exec-card-head' }, badge, h('code', { className: 'exec-summary', text: titleText }), statusBadge),
        codePreview,
        h('div', { className: 'exec-actions' }, runBtn, skipBtn),
        secretWarn,
        outArea,
        h('div', { className: 'exec-actions' }, sendOutBtn, sendResumeBtn));

      skipBtn.onclick = () => {
        card.remove();
        execItems = execItems.filter(x => x !== item);
        if (!execItems.length) clearExecRequests();
      };
      runBtn.onclick = async () => {
        if (item.running) {
          try { await hostRequest('kill'); } catch {}
          return;
        }
        const cwd = $('exec-root').value.trim();
        if (dir && cwd && cwd !== hostRoots[dir.name]) {
          try {
            const saved = await hostRequest('setRoot', { folder: dir.name, path: cwd });
            hostRoots = saved.roots || {};
          } catch (e) {
            say(e.notInstalled ? 'Native host not installed. Run scripts/install-host.bat once with your Chrome extension ID.' : e.message, 'error');
            return;
          }
        }
        item.running = true;
        runBtn.textContent = 'Kill';
        runBtn.className = 'small';
        statusBadge.hidden = false;
        statusBadge.textContent = 'running…';
        statusBadge.removeAttribute('data-state');
        try {
          const res = await hostRequest('exec', {
            kind: item.kind,
            lang: item.lang,
            command: item.kind === 'cmd' ? item.code : undefined,
            code: item.kind === 'code' ? item.code : undefined,
            folder: dir?.name || '',
            cwd: cwd || undefined
          });
          hostInstalled = true;
          item.result = res;
          const ok = !res.timedOut && !res.killed && res.exitCode === 0;
          statusBadge.textContent = res.timedOut ? `timed out · ${res.durationMs}ms`
            : res.killed ? `killed · ${res.durationMs}ms`
            : `exit ${res.exitCode} · ${res.durationMs}ms`;
          statusBadge.setAttribute('data-state', ok ? 'ok' : 'fail');
          const combined = buildExecResultPrompt({
            kind: item.kind,
            lang: item.lang,
            code: item.code,
            exitCode: res.exitCode,
            durationMs: res.durationMs,
            timedOut: res.timedOut,
            killed: res.killed,
            cwd: res.cwd,
            stdout: res.stdout,
            stderr: res.stderr,
            truncated: res.truncated
          });
          outArea.value = combined;
          outArea.hidden = false;
          secretWarn.hidden = !secret.test(combined);
          sendOutBtn.hidden = false;
          sendResumeBtn.hidden = false;
          say(`Command finished (${statusBadge.textContent}). Review output below before sending.`, ok ? 'ok' : 'warn');
        } catch (e) {
          statusBadge.textContent = 'error';
          statusBadge.setAttribute('data-state', 'fail');
          say(e.notInstalled ? 'Native host not installed. Run scripts/install-host.bat once with your Chrome extension ID.' : e.message, 'error');
        } finally {
          item.running = false;
          runBtn.textContent = 'Run again';
          runBtn.className = 'primary small';
        }
      };
      const sendOutput = async autoResume => {
        const promptText = outArea.value.trim();
        if (!promptText) return say('Output is empty.', 'warn');
        if (bytes(promptText) > LIMIT) return say('Output exceeds 2 MB limit. Trim it first.', 'error');
        try {
          const targetTabId = execTabId ?? viewedTabId;
          const fillRes = targetTabId != null
            ? await agentOnTab(targetTabId, 'fill', { prompt: promptText, autoSend: autoResume, appendTaskMarker: false })
            : await agent('fill', { prompt: promptText, autoSend: autoResume, appendTaskMarker: false });
          if (autoResume && (fillRes?.sendFailed || !fillRes?.ok)) {
            return say(fillRes?.error || 'Could not submit execution output.', 'error');
          }
          if (autoResume && targetTabId != null) {
            await startSessionOnTab(targetTabId, { serveFiles: true, recoverErrors: $('auto-recover').checked, preserveCounters: true });
          } else {
            say('Added execution output to your chat draft.', 'ok');
          }
        } catch (e) {
          say(e.message, 'error');
        }
      };
      sendOutBtn.onclick = () => sendOutput(false);
      sendResumeBtn.onclick = () => sendOutput(true);
      list.append(card);
    }
    $('exec-pane').hidden = execItems.length === 0;
  }

  action('send-requests', () => sendCheckedRequests({ autoResume: false }));
  action('send-requests-auto', () => sendCheckedRequests({ autoResume: true }));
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
    say(`Applied ${files.length} file${files.length === 1 ? '' : 's'} to ${batch.folder}.`, 'ok', { showUndo: true });
  }
  action('apply', applyFiles);
  action('write', async () => {
    const ownerTabId = stagedReply?.tabId ?? null;
    if (stagedReply) {
      const payload = { inventoryPaths: cachedInventoryPaths };
      const { files, replyId } = stagedReply.tabId
        ? await agentOnTab(stagedReply.tabId, 'latest', payload)
        : await agent('latest', payload);
      if (replyId !== stagedReply.replyId || JSON.stringify(files) !== stagedReply.fingerprint) { clearReview(); throw Error('The AI reply changed after preview. Click Apply latest reply again.'); }
    }
    await applyFiles();
    if (ownerTabId != null) {
      const s = sessions.get(ownerTabId);
      if (s) {
        s.stagedData = null;
        if (s.attention === 'edits') s.attention = null;
        renderSessionStrip();
      }
    }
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
  quickUndoBtn.onclick = () => $('undo').click();
  const SETTLE_POLLS = 2; // require 2 extra consecutive unchanged polls (~3s) before concluding a reply is finished
  const isActiveState = st => st === 'polling' || st === 'awaiting_wrap_up' || st === 'retry_countdown';
  function resetPendingDone(s) {
    if (!s) return;
    s.pendingDoneFingerprint = null;
    s.pendingDonePolls = 0;
  }
  function resetPendingReq(s) {
    if (s) s.pendingReqFingerprint = null;
  }
  function clearSessionTimer(s) {
    if (s?.timer != null) {
      clearTimeout(s.timer);
      s.timer = null;
    }
  }
  function notifyView(tabId, text, tone = 'info', attention = null) {
    const s = sessions.get(tabId);
    if (s) s.statusMsg = text ? { text, tone, showUndo: false } : null;
    if (isViewing(tabId) || viewedTabId == null) {
      if (s) s.attention = null;
      if (text) say(text, tone);
    } else if (s && attention) {
      s.attention = attention;
    }
    renderSessionStrip();
  }
  function updateAutoMeta() {
    const s = activeSession();
    const parts = [];
    const st = s?.state || 'idle';
    if (st === 'idle') parts.push('Auto-serve off');
    else if (st === 'polling') parts.push(s.serveFiles ? `Auto-serving (round ${s.rounds}/${MAX_AUTO_ROUNDS})` : 'Auto-recovering errors');
    else if (st === 'awaiting_wrap_up') parts.push(`Waiting for wrap-up reply (round ${s.rounds})`);
    else if (st === 'retry_countdown') parts.push(`Retrying after error (${s.errorRetries + 1}/${MAX_ERROR_RETRIES})`);
    else if (st === 'paused') parts.push(`Paused (round ${s.rounds})`);
    else if (st === 'done') parts.push(`Done (round ${s.rounds})`);
    if (isActiveState(st) && s.tabHost) parts.push(s.tabHost);
    if (isActiveState(st) && s.phase) parts.push(s.phase);
    if (s?.sentCount > 0) parts.push(`${s.sentCount} sent`);
    if (s?.lastTokenUsage) {
      const limit = s.lastTokenUsage.limit || DEFAULT_TOKEN_LIMIT;
      const src = s.lastTokenUsage.source === 'page' ? 'live' : 'est.';
      parts.push(`${formatTokens(s.lastTokenUsage.used)} / ${formatTokens(limit)} tok (${src})`);
    }
    $('auto-meta').textContent = parts.join(' · ');
    $('auto-stop').hidden = !isActiveState(st);
  }
  function renderSessionStrip() {
    const list = [...sessions.values()].filter(s => s.state !== 'idle');
    if (!list.length || (list.length === 1 && list[0].tabId === viewedTabId)) {
      autoSessionsEl.replaceChildren();
      autoSessionsEl.hidden = true;
      return;
    }
    autoSessionsEl.replaceChildren();
    for (const s of list) {
      const labelHost = (s.tabHost || `tab ${s.tabId}`).replace(/^www\./, '').split('.')[0];
      let detail = '';
      if (s.attention === 'edits') detail = `${s.stagedData?.files?.length || 0} edits`;
      else if (s.attention === 'handoff') detail = 'handoff';
      else if (s.state === 'retry_countdown') detail = s.phase || 'retrying';
      else if (s.state === 'paused') detail = 'paused';
      else if (s.state === 'done') detail = 'done';
      else detail = s.serveFiles ? `r${s.rounds}` : 'err-watch';
      const pillState = s.attention || (isActiveState(s.state) ? 'active' : s.state);
      const stopBtn = h('button', { className: 'auto-pill-stop', text: '×', title: 'Stop / dismiss session', 'aria-label': 'Stop session' });
      stopBtn.onclick = ev => {
        ev.stopPropagation();
        if (isActiveState(s.state)) stopSession(s.tabId, 'paused', 'Auto-serve stopped.', 'info');
        else {
          s.runId++;
          clearSessionTimer(s);
          sessions.delete(s.tabId);
          renderSessionStrip();
        }
      };
      const pill = h('div', { className: 'auto-pill', 'data-state': pillState, title: `${s.tabHost || 'Tab ' + s.tabId}${s.statusMsg?.text ? ' — ' + s.statusMsg.text : ''}` },
        h('span', { text: `${labelHost} · ${detail}` }), stopBtn);
      pill.onclick = () => {
        chrome.tabs?.update?.(s.tabId, { active: true })?.catch?.(() => {});
        syncPanelToTab(s.tabId);
      };
      autoSessionsEl.append(pill);
    }
    autoSessionsEl.hidden = false;
  }
  function stopSession(tabId, nextState = 'idle', message = null, tone = 'info', { attention = null } = {}) {
    const s = sessions.get(tabId);
    if (!s) return;
    s.runId++;
    clearSessionTimer(s);
    resetPendingDone(s);
    resetPendingReq(s);
    s.autoSawGenerating = false;
    s.justStarted = false;
    s.retryAt = 0;
    s.pendingErrorFp = '';
    s.serveFiles = false;
    s.recoverErrors = false;
    s.state = nextState;
    s.phase = '';
    chrome.tabs?.update?.(tabId, { autoDiscardable: true })?.catch?.(() => {});
    if (nextState === 'idle') sessions.delete(tabId);
    else s.statusMsg = message ? { text: message, tone, showUndo: false } : null;
    if (isViewing(tabId) || viewedTabId == null) {
      $('auto-toggle').checked = false;
      $('auto-recover').checked = false;
      if (s) s.attention = null;
      updateAutoMeta();
      if (message) say(message, tone);
    } else if (s && attention) {
      s.attention = attention;
    }
    renderSessionStrip();
  }
  function stopActiveIfRunning(tabId) {
    const s = tabId != null ? sessions.get(tabId) : null;
    if (s && isActiveState(s.state)) stopSession(tabId, 'idle');
  }
  function stopAllSessions(nextState = 'idle') {
    for (const tabId of [...sessions.keys()]) stopSession(tabId, nextState);
  }
  function clearAllSessions() {
    for (const [tabId, s] of [...sessions.entries()]) {
      s.runId++;
      clearSessionTimer(s);
      chrome.tabs?.update?.(tabId, { autoDiscardable: true })?.catch?.(() => {});
    }
    sessions.clear();
    $('auto-toggle').checked = false;
    $('auto-recover').checked = false;
    updateAutoMeta();
    renderSessionStrip();
  }
  function scheduleAutoPoll(s, runId = s?.runId, delayMs = AUTO_POLL_MS) {
    if (!s) return;
    clearSessionTimer(s);
    if (runId !== s.runId || !isActiveState(s.state)) return;
    s.timer = setTimeout(() => {
      s.timer = null;
      if (runId === s.runId) pollAutoStep(s.tabId);
    }, Math.max(50, delayMs));
  }
  function pathDisplay(key) {
    return inventoryByKey.get(key)?.path || key;
  }
  function seedSentFilesFromBaseline(s) {
    if (!s) return;
    s.sentFiles.clear();
    for (const key of baseline.keys()) s.sentFiles.set(key, pathDisplay(key));
  }
  function getAllSentFiles(s) {
    const merged = new Map(s?.sentFiles || []);
    for (const key of baseline.keys()) {
      if (!merged.has(key)) merged.set(key, pathDisplay(key));
    }
    return [...merged.values()];
  }
  function openHandoffPane({ folder, originalTask, sentFiles: filesList, pendingRequests, latestReplyText, usedTokens, limitTokens }, tabId = null) {
    const promptText = buildContinuationPrompt({
      folder,
      originalTask,
      sentFiles: filesList,
      pendingRequests,
      latestReplyText,
      usedTokens,
      limitTokens
    });
    const s = tabId != null ? sessions.get(tabId) : null;
    if (s) s.handoffData = { promptText };
    if (tabId == null || isViewing(tabId) || viewedTabId == null) {
      $('handoff-prompt').value = promptText;
      $('handoff-pane').hidden = false;
      handoffTabId = tabId;
    }
    return promptText;
  }
  function getThresholdTokens() {
    const raw = Number($('auto-threshold').value || 850);
    return (Number.isFinite(raw) && raw > 0 ? raw : DEFAULT_TOKEN_THRESHOLD / 1000) * 1000;
  }
  function getRecoverDelayMs() {
    const raw = Number($('auto-recover-delay').value || 20);
    return Math.max(2, Number.isFinite(raw) ? raw : 20) * 1000;
  }
  async function syncPanelToTab(nextTabId) {
    if (nextTabId == null || nextTabId === viewedTabId) return;
    const prev = activeSession();
    if (prev && handoffTabId === viewedTabId && !$('handoff-pane').hidden) {
      prev.handoffData = { promptText: $('handoff-prompt').value };
    }
    viewedTabId = nextTabId;
    if (requestsTabId != null) clearRequests();
    if (stagedReply?.tabId != null) clearReview();
    if (handoffTabId != null) { handoffTabId = null; $('handoff-pane').hidden = true; }
    const next = sessions.get(nextTabId) || null;
    $('auto-toggle').checked = !!(next && next.serveFiles && isActiveState(next.state));
    $('auto-recover').checked = !!(next && next.recoverErrors && isActiveState(next.state));
    updateAutoMeta();
    if (next?.requestsData) {
      await showRequests(next.requestsData.asked, next.requestsData.classified, next.requestsData.askedDirs, nextTabId);
    }
    if (next?.stagedData) {
      await stageReplyFiles(next.stagedData.files, next.stagedData.replyId, nextTabId);
    }
    if (next?.handoffData) {
      $('handoff-prompt').value = next.handoffData.promptText || '';
      $('handoff-pane').hidden = false;
      handoffTabId = nextTabId;
    }
    if (next?.attention && next?.statusMsg) {
      say(next.statusMsg.text, next.statusMsg.tone);
      next.attention = null;
    }
    renderSessionStrip();
  }

  async function pollAutoStep(targetTabId = null) {
    const tabId = targetTabId ?? viewedTabId ?? [...sessions.keys()][0];
    const session = tabId != null ? sessions.get(tabId) : null;
    if (!session) return;
    clearSessionTimer(session);
    if (session.inFlight) return;
    if (!isActiveState(session.state)) return;
    if (busy) { scheduleAutoPoll(session, session.runId); return; }
    if (session.serveFiles && (!dir || needsReconnect)) {
      stopSession(tabId, 'paused', needsReconnect ? 'Auto-serve paused: reconnect folder.' : 'Auto-serve paused: no folder linked.', 'warn', { attention: 'paused' });
      return;
    }
    const runId = session.runId;
    const stale = () => runId !== session.runId || !isActiveState(session.state);
    session.inFlight = true;
    try {
      const st = await agentOnTab(tabId, 'status', { inventoryPaths: cachedInventoryPaths, sawGeneration: session.autoSawGenerating });
      if (stale()) return;
      if (busy) { scheduleAutoPoll(session, runId); return; }

      const tokenUsage = st.tokenUsage || { used: 0, limit: DEFAULT_TOKEN_LIMIT, source: 'estimated' };
      session.lastTokenUsage = tokenUsage;
      if (st.originalTask) session.lastOriginalTask = st.originalTask;
      if (st.replyText) session.lastReplyText = st.replyText;
      if (isViewing(tabId)) updateAutoMeta();

      const reqs = st.requests || [], dirReqs = st.dirRequests || [];
      const fingerprint = st.replyFingerprint || `${st.replyId ?? ''}:${reqs.length}:${dirReqs.length}:${(st.replyText || '').length}`;
      // Pre-send grace: if user enabled Auto-serve while still composing a draft (with no active requests to serve yet),
      // ignore the stale prior reply and wait for them to send their draft.
      if (session.justStarted && st.draftNonEmpty && !st.generating && st.hasReply && !reqs.length && !dirReqs.length && !st.replyError) {
        session.justStarted = false;
        session.handledReplies.add(fingerprint);
        session.phase = 'Waiting for draft send…';
        if (isViewing(tabId)) updateAutoMeta();
        scheduleAutoPoll(session, runId);
        return;
      }
      session.justStarted = false;

      if (st.generating) {
        resetPendingDone(session);
        resetPendingReq(session);
        session.retryAt = 0;
        session.pendingErrorFp = '';
        if (session.state === 'retry_countdown') session.state = 'polling';
        session.autoSawGenerating = true;
        session.phase = 'AI generating…';
        if (isViewing(tabId)) updateAutoMeta();
        renderSessionStrip();
        scheduleAutoPoll(session, runId);
        return;
      }

      // Error detection & Auto-recovery (works for both Auto-serve and standalone Error-recover)
      if (st.replyError && !reqs.length && !dirReqs.length) {
        const errType = st.replyErrorType || 'retryable';
        if (!session.recoverErrors || errType === 'fatal' || session.errorRetries >= MAX_ERROR_RETRIES) {
          if (fingerprint) session.handledReplies.add(fingerprint);
          let errMsg;
          if (errType === 'fatal') errMsg = `Auto-serve paused: fatal chat error (${st.replyError}).`;
          else if (session.recoverErrors && session.errorRetries >= MAX_ERROR_RETRIES) errMsg = `Auto-recover paused: max retries (${MAX_ERROR_RETRIES}) reached (${st.replyError}).`;
          else if (session.state === 'awaiting_wrap_up') errMsg = `Auto-serve paused: wrap-up failed (${st.replyError}).`;
          else errMsg = `Auto-serve paused: chat returned an error (${st.replyError}).`;
          stopSession(tabId, 'paused', errMsg, 'warn', { attention: 'paused' });
          return;
        }
        const draftIsResume = String(st.draftText || '').replace(/\s+/g, ' ').trim() === RESUME_PROMPT;
        if (st.draftNonEmpty && !draftIsResume) {
          session.retryAt = 0;
          session.phase = 'Error — holding (unsent draft)';
          notifyView(tabId, `Error detected (${st.replyError}) — holding because chat box has unsent draft.`, 'warn', 'paused');
          if (isViewing(tabId)) updateAutoMeta();
          scheduleAutoPoll(session, runId);
          return;
        }
        const delayMs = getRecoverDelayMs();
        const errFp = fingerprint || ('err:' + st.replyError);
        if (!session.retryAt || session.pendingErrorFp !== errFp) {
          session.retryAt = Date.now() + delayMs;
          session.pendingErrorFp = errFp;
          session.retryErrorMsg = st.replyError;
        }
        session.state = 'retry_countdown';
        const remMs = session.retryAt - Date.now();
        if (remMs > 0) {
          const remSec = Math.ceil(remMs / 1000);
          session.phase = `Error! Continuing in ${remSec}s (${session.errorRetries + 1}/${MAX_ERROR_RETRIES})`;
          notifyView(tabId, `Error detected (${st.replyError}) — sending "${RESUME_PROMPT}" in ${remSec}s…`, 'warn', 'retrying');
          if (isViewing(tabId)) updateAutoMeta();
          scheduleAutoPoll(session, runId, Math.min(1000, remMs));
          return;
        }
        if (busy) { scheduleAutoPoll(session, runId, 300); return; }
        const fillRes = await agentOnTab(tabId, 'fill', { prompt: RESUME_PROMPT, autoSend: true, rejectNonEmptyDraft: true, appendTaskMarker: false });
        if (stale()) return;
        if (fillRes?.draftBlocked) {
          stopSession(tabId, 'paused', 'Auto-recover paused: chat box has unsent draft text.', 'warn', { attention: 'paused' });
          return;
        }
        if (fillRes?.sendFailed || !fillRes?.ok) {
          stopSession(tabId, 'paused', 'Auto-recover paused: ' + (fillRes?.error || 'could not submit continue prompt.'), 'warn', { attention: 'paused' });
          return;
        }
        if (fingerprint) session.handledReplies.add(fingerprint);
        session.errorRetries += 1;
        session.retryAt = 0;
        session.pendingErrorFp = '';
        session.state = 'polling';
        session.autoSawGenerating = true;
        session.phase = `Resumed (${session.errorRetries}/${MAX_ERROR_RETRIES}) — waiting…`;
        notifyView(tabId, `Auto-recovered (${session.errorRetries}/${MAX_ERROR_RETRIES}): sent "${RESUME_PROMPT}".`, 'ok');
        if (isViewing(tabId)) updateAutoMeta();
        scheduleAutoPoll(session, runId);
        return;
      }

      // No error on this poll: a transient/stale error (e.g. tab in background, DOM mid-render) must not
      // leave an elapsed countdown behind that would fire "continue" instantly on the next flicker.
      if (session.retryAt || session.pendingErrorFp) {
        session.retryAt = 0;
        session.pendingErrorFp = '';
        if (session.state === 'retry_countdown') session.state = 'polling';
      }

      // Standalone Auto-recover mode (no READ_FILE serving)
      if (!session.serveFiles && session.recoverErrors) {
        if (!st.hasReply || session.handledReplies.has(fingerprint)) {
          resetPendingDone(session);
          session.phase = 'Armed — watching for run…';
          if (isViewing(tabId)) updateAutoMeta();
          scheduleAutoPoll(session, runId);
          return;
        }
        if (!session.autoSawGenerating) {
          session.phase = 'Armed — watching for run…';
          if (isViewing(tabId)) updateAutoMeta();
          scheduleAutoPoll(session, runId);
          return;
        }
        if (session.pendingDoneFingerprint !== fingerprint) {
          session.pendingDoneFingerprint = fingerprint;
          session.pendingDonePolls = 1;
          session.phase = 'Checking result…';
          if (isViewing(tabId)) updateAutoMeta();
          scheduleAutoPoll(session, runId);
          return;
        }
        if (session.pendingDonePolls < SETTLE_POLLS) {
          session.pendingDonePolls += 1;
          session.phase = 'Checking result…';
          if (isViewing(tabId)) updateAutoMeta();
          scheduleAutoPoll(session, runId);
          return;
        }
        resetPendingDone(session);
        session.errorRetries = 0;
        session.handledReplies.add(fingerprint);
        stopSession(tabId, 'done', 'Run finished cleanly with no errors.', 'ok', { attention: 'done' });
        return;
      }

      if (!st.hasReply || session.handledReplies.has(fingerprint)) {
        resetPendingDone(session);
        resetPendingReq(session);
        session.phase = !st.hasReply ? 'Waiting for reply…' : 'Watching…';
        if (isViewing(tabId)) updateAutoMeta();
        scheduleAutoPoll(session, runId);
        return;
      }

      if (session.state === 'awaiting_wrap_up') {
        if (session.pendingDoneFingerprint !== fingerprint) {
          session.pendingDoneFingerprint = fingerprint;
          session.pendingDonePolls = 1;
          session.phase = 'Settling…';
          if (isViewing(tabId)) updateAutoMeta();
          scheduleAutoPoll(session, runId);
          return;
        }
        if (session.pendingDonePolls < SETTLE_POLLS) {
          session.pendingDonePolls += 1;
          session.phase = 'Settling…';
          if (isViewing(tabId)) updateAutoMeta();
          scheduleAutoPoll(session, runId);
          return;
        }
        resetPendingDone(session);
        session.errorRetries = 0;
        if (st.files?.length) {
          session.stagedData = { files: st.files, replyId: st.replyId };
          if (isViewing(tabId)) {
            await stageReplyFiles(st.files, st.replyId, tabId);
            if (stale()) return;
          }
        }
        session.handledReplies.add(fingerprint);
        openHandoffPane({
          folder: dir.name,
          originalTask: st.originalTask || session.lastOriginalTask,
          sentFiles: getAllSentFiles(session),
          pendingRequests: session.deferredRequests,
          latestReplyText: st.replyText || session.lastReplyText,
          usedTokens: tokenUsage.used,
          limitTokens: tokenUsage.limit || DEFAULT_TOKEN_LIMIT
        }, tabId);
        stopSession(tabId, 'done', st.files?.length
          ? 'Wrap-up reply received and staged for review. Continuation prompt is ready below.'
          : 'Wrap-up reply received. Continuation prompt is ready below.', 'ok', { attention: 'handoff' });
        return;
      }

      const execReqs = Array.isArray(st.execRequests) ? st.execRequests : [];
      if (execReqs.length > 0) {
        resetPendingDone(session);
        resetPendingReq(session);
        if (reqs.length > 0 || dirReqs.length > 0) {
          const execClassified = await classifyRequests(reqs, dirReqs);
          if (stale()) return;
          session.requestsData = { asked: reqs, classified: execClassified, askedDirs: dirReqs };
          if (isViewing(tabId)) await showRequests(reqs, execClassified, dirReqs, tabId);
        }
        if (isViewing(tabId)) await showExecRequests(execReqs, tabId);
        session.handledReplies.add(fingerprint);
        stopSession(tabId, 'paused', `Auto-serve paused: AI requested running ${execReqs.length} command/code block${execReqs.length === 1 ? '' : 's'}. Review and click Run below.`, 'warn', { attention: 'paused' });
        return;
      }

      if (reqs.length === 0 && dirReqs.length === 0) {
        if (session.pendingDoneFingerprint !== fingerprint) {
          session.pendingDoneFingerprint = fingerprint;
          session.pendingDonePolls = 1;
          session.phase = 'Settling…';
          if (isViewing(tabId)) updateAutoMeta();
          scheduleAutoPoll(session, runId);
          return;
        }
        if (session.pendingDonePolls < SETTLE_POLLS) {
          session.pendingDonePolls += 1;
          session.phase = 'Settling…';
          if (isViewing(tabId)) updateAutoMeta();
          scheduleAutoPoll(session, runId);
          return;
        }
        resetPendingDone(session);
        session.errorRetries = 0;
        if (st.files?.length) {
          session.stagedData = { files: st.files, replyId: st.replyId };
          if (isViewing(tabId)) {
            await stageReplyFiles(st.files, st.replyId, tabId);
            if (stale()) return;
          }
        }
        session.handledReplies.add(fingerprint);
        stopSession(tabId, 'done', 'Auto-serve complete: chat stopped requesting files.' + (st.files?.length ? ' Review staged changes below.' : ''), 'ok', { attention: st.files?.length ? 'edits' : 'done' });
        return;
      }
      resetPendingDone(session);
      // If the reply just finished generating, require 1 unchanged poll (~1.5s) before
      // acting on READ_FILE/LIST_DIR so a still-flushing last line (e.g. "deadlock-cu") is never truncated.
      if (session.autoSawGenerating && session.pendingReqFingerprint !== fingerprint) {
        session.pendingReqFingerprint = fingerprint;
        session.phase = 'Settling requests…';
        if (isViewing(tabId)) updateAutoMeta();
        scheduleAutoPoll(session, runId);
        return;
      }
      session.autoSawGenerating = false;

      if (session.rounds >= MAX_AUTO_ROUNDS) {
        stopSession(tabId, 'paused', `Auto-serve paused: reached maximum of ${MAX_AUTO_ROUNDS} rounds.`, 'warn', { attention: 'paused' });
        return;
      }
      const reqKey = JSON.stringify([
        ...[...new Set(reqs.map(p => 'F:' + pathKey(p)))].sort(),
        ...[...new Set(dirReqs.map(d => 'D:' + pathKey(d)))].sort()
      ]);
      if (session.seenRequestKeys.has(reqKey)) {
        const dupClassified = await classifyRequests(reqs, dirReqs);
        if (stale()) return;
        session.requestsData = { asked: reqs, classified: dupClassified, askedDirs: dirReqs };
        if (isViewing(tabId)) await showRequests(reqs, dupClassified, dirReqs, tabId);
        stopSession(tabId, 'paused', 'Auto-serve paused: AI repeated a previous request batch.', 'warn', { attention: 'paused' });
        return;
      }

      const classified = await classifyRequests(reqs, dirReqs);
      if (stale()) return;
      if (busy) { scheduleAutoPoll(session, runId); return; }

      if (session.rounds > 0 && classified.some(r => r.state === 'missing') && session.pendingReqFingerprint !== fingerprint) {
        session.pendingReqFingerprint = fingerprint;
        session.phase = 'Settling requests…';
        if (isViewing(tabId)) updateAutoMeta();
        scheduleAutoPoll(session, runId);
        return;
      }
      resetPendingReq(session);

      if (classified.some(r => r.state === 'secret')) {
        session.requestsData = { asked: reqs, classified, askedDirs: dirReqs };
        if (isViewing(tabId)) await showRequests(reqs, classified, dirReqs, tabId);
        if (stale()) return;
        stopSession(tabId, 'paused', 'Auto-serve paused: requested file may contain a secret. Review and send manually below.', 'warn', { attention: 'paused' });
        return;
      }
      if (st.draftNonEmpty) {
        session.requestsData = { asked: reqs, classified, askedDirs: dirReqs };
        if (isViewing(tabId)) await showRequests(reqs, classified, dirReqs, tabId);
        if (stale()) return;
        stopSession(tabId, 'paused', 'Auto-serve paused: chat box has unsent draft text.', 'warn', { attention: 'paused' });
        return;
      }

      const foundFiles = classified.filter(r => r.kind === 'file' && r.state === 'found').map(r => ({
        path: r.startLine ? `${r.path}:${r.startLine}-${r.endLine}` : r.path,
        filePath: r.path,
        fullContent: r.fullContent,
        isSlice: !!r.startLine,
        content: r.content
      }));
      const foundDirs = classified.filter(r => r.kind === 'dir' && r.state === 'found').map(r => r.dirListing);
      const unavailable = classified.filter(r => r.kind === 'file' && (r.state === 'missing' || r.state === 'blocked')).map(r => ({ path: r.spec || r.path, reason: r.note }));
      const unavailableDirs = classified.filter(r => r.kind === 'dir' && (r.state === 'missing' || r.state === 'blocked')).map(r => ({ path: r.spec || r.path, reason: r.note }));
      if (foundFiles.length === 0 && foundDirs.length === 0 && unavailable.length === 0 && unavailableDirs.length === 0) {
        stopSession(tabId, 'paused', 'Auto-serve paused: no sendable files or folders in request.', 'warn', { attention: 'paused' });
        return;
      }

      const prompt = buildContext({ folder: dir.name, files: foundFiles, dirs: foundDirs, followUp: true, unavailable, unavailableDirs, execEnabled: $('opt-exec').checked });
      if (bytes(prompt) > LIMIT) {
        session.requestsData = { asked: reqs, classified, askedDirs: dirReqs };
        if (isViewing(tabId)) await showRequests(reqs, classified, dirReqs, tabId);
        if (stale()) return;
        stopSession(tabId, 'paused', 'Auto-serve paused: requested items exceed 2 MB. Select fewer items manually below.', 'warn', { attention: 'paused' });
        return;
      }

      const thresholdTokens = getThresholdTokens();
      const projectedTokens = tokenUsage.used + estimateTokens(prompt);
      if (projectedTokens >= thresholdTokens) {
        session.deferredRequests = [...reqs, ...dirReqs.map(d => 'LIST_DIR: ' + d)];
        const wrapUp = buildWrapUpPrompt({
          usedTokens: tokenUsage.used,
          limitTokens: tokenUsage.limit || DEFAULT_TOKEN_LIMIT,
          pendingRequests: session.deferredRequests,
          originalTask: session.lastOriginalTask
        });
        if (stale()) return;
        if (busy) { scheduleAutoPoll(session, runId); return; }
        const fillRes = await agentOnTab(tabId, 'fill', { prompt: wrapUp, autoSend: true, rejectNonEmptyDraft: true });
        if (stale()) return;
        if (fillRes?.draftBlocked) { stopSession(tabId, 'paused', 'Auto-serve paused: chat box has unsent draft text.', 'warn', { attention: 'paused' }); return; }
        if (fillRes?.sendFailed || !fillRes?.ok) { stopSession(tabId, 'paused', 'Auto-serve paused: ' + (fillRes?.error || 'could not submit wrap-up prompt.'), 'warn', { attention: 'paused' }); return; }
        session.handledReplies.add(fingerprint);
        session.state = 'awaiting_wrap_up';
        session.phase = 'Waiting for wrap-up…';
        notifyView(tabId, 'Near token limit — sent wrap-up prompt; waiting for final reply...', 'info');
        if (isViewing(tabId)) updateAutoMeta();
        scheduleAutoPoll(session, runId);
        return;
      }

      if (stale()) return;
      if (busy) { scheduleAutoPoll(session, runId); return; }
      const fillRes = await agentOnTab(tabId, 'fill', { prompt, autoSend: true, rejectNonEmptyDraft: true });
      if (stale()) return;
      if (fillRes?.draftBlocked) { stopSession(tabId, 'paused', 'Auto-serve paused: chat box has unsent draft text.', 'warn', { attention: 'paused' }); return; }
      if (fillRes?.sendFailed || !fillRes?.ok) { stopSession(tabId, 'paused', 'Auto-serve paused: ' + (fillRes?.error || 'could not submit requested items.'), 'warn', { attention: 'paused' }); return; }
      if (busy) { scheduleAutoPoll(session, runId); return; }

      session.handledReplies.add(fingerprint);
      session.seenRequestKeys.add(reqKey);
      session.rounds += 1;
      session.errorRetries = 0;
      session.sentCount += foundFiles.length + foundDirs.length;
      session.phase = 'Waiting for reply…';
      for (const f of foundFiles) {
        baseline.set(pathKey(f.filePath), f.fullContent);
        session.sentFiles.set(pathKey(f.filePath), f.filePath);
        const listed = inventoryByKey.get(pathKey(f.filePath));
        if (listed) {
          if (listed.tokens == null && f.fullContent != null) {
            listed.tokens = estimateTokens(f.fullContent);
            if (listed.statEl) listed.statEl.textContent = formatTokens(listed.tokens);
          }
          if (listed.check) listed.check.checked = true;
        }
      }
      updateContextLabel();
      await saveSession();
      if (stale()) return;
      if (isViewing(tabId)) updateAutoMeta();
      const summaryParts = [
        foundFiles.length && `${foundFiles.length} file${foundFiles.length === 1 ? '' : 's'}`,
        foundDirs.length && `${foundDirs.length} folder${foundDirs.length === 1 ? '' : 's'}`
      ].filter(Boolean);
      notifyView(tabId, summaryParts.length
        ? `Auto-sent ${summaryParts.join(' & ')} (round ${session.rounds}). Waiting for reply…`
        : `Auto-sent unavailable notice for ${unavailable.length + unavailableDirs.length} item${unavailable.length + unavailableDirs.length === 1 ? '' : 's'} (round ${session.rounds}). Waiting for reply…`, 'ok');
      scheduleAutoPoll(session, runId);
    } catch (e) {
      if (stale()) return;
      const tone = e.tabGone || /not a supported AI chat|closed/i.test(e.message) ? 'warn' : 'error';
      stopSession(tabId, 'paused', (e.tabGone || /not a supported AI chat/i.test(e.message) ? 'Auto-serve stopped: ' : 'Auto-serve paused: ') + e.message, tone, { attention: 'paused' });
    } finally {
      session.inFlight = false;
    }
  }

  async function startSessionOnTab(tabId, { serveFiles = false, recoverErrors = false, preserveCounters = false, knownTab = null } = {}) {
    if (serveFiles) await permission();
    const tab = knownTab || await chrome.tabs.get(tabId);
    await ensureAgent(tab);
    let s = sessions.get(tab.id);
    if (!s || !preserveCounters) {
      if (s) { s.runId++; clearSessionTimer(s); }
      s = createSession(tab.id, tab.url ? new URL(tab.url).hostname : 'chat tab');
      sessions.set(tab.id, s);
      seedSentFilesFromBaseline(s);
    } else {
      s.runId++;
      clearSessionTimer(s);
      resetPendingDone(s);
      resetPendingReq(s);
    }
    s.serveFiles = !!serveFiles;
    s.recoverErrors = !!recoverErrors;
    s.state = 'polling';
    s.phase = s.serveFiles ? 'Watching…' : 'Armed — watching for errors…';
    s.justStarted = s.serveFiles;
    s.attention = null;
    s.requestsData = null;
    if (!pinnedTab || tab.id === pinnedTab) viewedTabId = tab.id;
    chrome.tabs?.update?.(tab.id, { autoDiscardable: false })?.catch?.(() => {});
    if (isViewing(tab.id)) {
      $('auto-toggle').checked = s.serveFiles;
      $('auto-recover').checked = s.recoverErrors;
      updateAutoMeta();
      say(s.serveFiles
        ? `Auto-serve started on ${s.tabHost}. Watching for READ_FILE requests…`
        : `Error auto-recover armed on ${s.tabHost}. Watching for errors…`, 'info');
    }
    renderSessionStrip();
    await pollAutoStep(tab.id);
  }

  $('auto-toggle').onchange = async () => {
    const wantServe = $('auto-toggle').checked;
    const wantRecover = $('auto-recover').checked;
    if (!wantServe) {
      const s = activeSession();
      if (s && isActiveState(s.state) && wantRecover) {
        s.serveFiles = false;
        s.phase = 'Armed — watching for errors…';
        updateAutoMeta();
        renderSessionStrip();
        say('Auto-serve stopped (error auto-recover still active).', 'info');
      } else if (viewedTabId != null) {
        stopSession(viewedTabId, 'paused', 'Auto-serve stopped.', 'info');
      }
      return;
    }
    const existing = activeSession();
    if (busy || existing?.inFlight) {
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
      const tab = await chatTab();
      if (!$('auto-toggle').checked) return;
      if (existing && isActiveState(existing.state) && existing.tabId === tab?.id) {
        existing.serveFiles = true;
        existing.recoverErrors = wantRecover;
        existing.justStarted = true;
        seedSentFilesFromBaseline(existing);
        updateAutoMeta();
        renderSessionStrip();
        say(`Auto-serve enabled on ${existing.tabHost}. Watching for READ_FILE requests…`, 'info');
        await pollAutoStep(tab.id);
        return;
      }
      await startSessionOnTab(tab.id, { serveFiles: true, recoverErrors: wantRecover, knownTab: tab });
    } catch (e) {
      if (viewedTabId != null && sessions.has(viewedTabId)) stopSession(viewedTabId, 'idle', e.message, 'error');
      else { $('auto-toggle').checked = false; updateAutoMeta(); say(e.message, 'error'); }
    }
  };
  $('auto-recover').onchange = async () => {
    const wantRecover = $('auto-recover').checked;
    const s = activeSession();
    if (!wantRecover) {
      if (s && isActiveState(s.state)) {
        s.recoverErrors = false;
        s.retryAt = 0;
        s.pendingErrorFp = '';
        if (s.state === 'retry_countdown') s.state = 'polling';
        if (!s.serveFiles) stopSession(s.tabId, 'paused', 'Error auto-recover stopped.', 'info');
        else { updateAutoMeta(); renderSessionStrip(); say('Error auto-recover disabled (Auto-serve still active).', 'info'); }
      }
      return;
    }
    if (busy || s?.inFlight) {
      $('auto-recover').checked = false;
      say('Wait for the current action to finish before arming Error auto-recover.', 'warn');
      return;
    }
    if (s && isActiveState(s.state)) {
      s.recoverErrors = true;
      updateAutoMeta();
      renderSessionStrip();
      say('Error auto-recover enabled for this session.', 'info');
      return;
    }
    try {
      const tab = await chatTab();
      if (!$('auto-recover').checked) return;
      await startSessionOnTab(tab.id, { serveFiles: $('auto-toggle').checked, recoverErrors: true, knownTab: tab });
    } catch (e) {
      $('auto-recover').checked = false;
      updateAutoMeta();
      say(e.message, 'error');
    }
  };
  $('auto-stop').onclick = () => {
    if (viewedTabId != null && sessions.has(viewedTabId)) stopSession(viewedTabId, 'paused', 'Auto-serve stopped.', 'info');
    else { $('auto-toggle').checked = false; $('auto-recover').checked = false; updateAutoMeta(); }
  };
  action('build-handoff', async () => {
    if (!dir) throw Error('Link a folder first.');
    let st = null, targetId = viewedTabId;
    try {
      const payload = { inventoryPaths: cachedInventoryPaths };
      const tab = await chatTab();
      targetId = tab?.id ?? viewedTabId;
      st = targetId != null ? await agentOnTab(targetId, 'status', payload, tab) : await agent('status', payload);
    } catch {}
    const s = targetId != null ? sessions.get(targetId) : activeSession();
    const tokenUsage = st?.tokenUsage || s?.lastTokenUsage || { used: 0, limit: DEFAULT_TOKEN_LIMIT, source: 'estimated' };
    if (s) {
      if (st?.tokenUsage) s.lastTokenUsage = st.tokenUsage;
      if (st?.originalTask) s.lastOriginalTask = st.originalTask;
      if (st?.replyText) s.lastReplyText = st.replyText;
    }
    const pending = s?.deferredRequests?.length ? s.deferredRequests : (st?.requests || []);
    openHandoffPane({
      folder: dir.name,
      originalTask: st?.originalTask || s?.lastOriginalTask || '',
      sentFiles: getAllSentFiles(s),
      pendingRequests: pending,
      latestReplyText: st?.replyText || s?.lastReplyText || $('source').value || '',
      usedTokens: tokenUsage.used,
      limitTokens: tokenUsage.limit || DEFAULT_TOKEN_LIMIT
    }, targetId);
    updateAutoMeta();
    say('Fresh-chat continuation prompt ready below.' + (review.length ? ' Save staged changes above before switching chats.' : ''), 'ok');
  });
  action('copy-handoff', async () => {
    const text = $('handoff-prompt').value;
    if (!text.trim()) throw Error('Nothing to copy.');
    await navigator.clipboard.writeText(text);
    say('Copied continuation prompt.', 'ok');
  });
  action('fill-handoff', async () => {
    const text = $('handoff-prompt').value;
    if (!text.trim()) throw Error('Nothing to fill.');
    await agent('fill', { prompt: text, appendTaskMarker: false });
    say('Filled continuation prompt into the current chat draft.', 'ok');
  });
  $('close-handoff').onclick = () => {
    const s = handoffTabId != null ? sessions.get(handoffTabId) : activeSession();
    if (s) { s.handoffData = null; if (s.attention === 'handoff') s.attention = null; }
    handoffTabId = null;
    $('handoff-pane').hidden = true;
    renderSessionStrip();
  };

  promptFs.autoStep = async (tabId = null) => {
    if (tabId != null) return await pollAutoStep(tabId);
    const active = [...sessions.values()].filter(s => isActiveState(s.state));
    await Promise.all(active.map(s => pollAutoStep(s.tabId)));
  };
  loadSession();
})();
