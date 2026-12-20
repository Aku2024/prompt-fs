// The side panel: folder access, file selection, review, saving, undo and
// backups. It runs on the extension's own page, so chat sites never get access
// to your folder. It asks the helper in the chat tab (agent.js) to fill the
// message box and read replies.
(() => {
  'use strict';
  const promptFs = globalThis.promptFs, sites = globalThis.promptFsSites;
  const { LIMIT, FILE_LIMIT, SCAN_LIMIT, excluded, sensitive, secret, extension, bytes, pathKey, pathCheck, dirPathCheck, parse, parseRequestSpec, sliceLines, evaluateExecGuard, classifyExecRisk, execFingerprint, buildExecResultPrompt, buildExecBatchResultPrompt, buildAutoApplyResultPrompt } = promptFs;
  const BACKUP_LIMIT = 20_000_000, AUTO_POLL_MS = 1500, MAX_EXEC_NUDGES = 2, RESUME_PROMPT = 'continue where you left off', EXEC_NUDGE_PROMPT = 'Your last reply contained RUN_CODE: outside a valid fenced code block, so it was not executed. Put a blank line before ``` and put RUN_CODE: <lang> on line 1 inside the code block, then re-emit it.', PXPIPE_BRIDGE_URL = 'http://127.0.0.1:47822', NATIVE_HOST_NAME = 'com.prompt_fs.host';
  let MAX_AUTO_ROUNDS = 100, MAX_ERROR_RETRIES = 6, MAX_AUTO_APPLY_FAILURES = 3;
  const EAGER_FILE_LIMIT = 400, MAX_INDEX_FILES = 3000, MAX_SCAN_DIRS = 3000, MAX_SCAN_ENTRIES = 50000, MAX_DEPTH = 20, SELECT_ALL_HYDRATE_LIMIT = 300, DIR_LIST_LIMIT = 200;
  let dir = null, busy = false, review = [], inventory = [], inventoryByKey = new Map(), cachedInventoryPaths = [], baseline = new Map(), history = [];
  let workspaceMode = 'eager', scanTruncated = false, truncatedDirs = [];
  let stagedReply = null, needsReconnect = false, requests = [];
  let requestsTabId = null, handoffTabId = null, viewedTabId = null, myWindowId = null;
  let execItems = [], execTabId = null, execRenderGen = 0, execBatchRunning = false, execBatchAbort = false, execBatchPrefix = '', execBatchSuffix = '', hostPort = null, hostNextId = 1, hostRoots = {}, hostInstalled = null, hostPinged = false, hostDcg = false, hostLogDir = '', hostDisconnectAt = 0;
  let gitAutoState = null;
  let colabState = null, colabBusy = false, colabAction = '', colabPollTimer = null, colabProgress = null;
  let colabOpSeq = 0;
  const colabActiveOps = new Map(); // opId -> { action, progress }
  let colabStatusAt = null, colabStatusRevision = 0, colabOperations = 0;
  let colabLastSyncAt = null, colabDirtySinceSync = false, colabSyncedFolder = '', colabSyncedSession = '';
  const COLAB_POLL_MS = 30_000, COLAB_STATUS_MAX_AGE_MS = 45_000;
  const COLAB_GUIDANCE_HEADER = 'COLAB:';
  let lastDiagHostEntries = [];
  const hostPending = new Map();
  const sessions = new Map();
  const HOST_LOG_COOLDOWN_MS = 10_000;
  const diagLog = promptFs.createLogger({
    sink: entries => {
      if (typeof chrome?.runtime?.connectNative !== 'function' || hostInstalled === false) {
        return Promise.reject(Error('host unavailable'));
      }
      if (!hostPort && hostDisconnectAt && Date.now() - hostDisconnectAt < HOST_LOG_COOLDOWN_MS) {
        return Promise.reject(Error('host disconnect cooldown'));
      }
      return hostRequest('log', { entries }, { timeoutMs: 4000, silent: true });
    },
    onChange: () => { if ($('advanced')?.open) renderDiagnostics(); }
  });
  const nowMs = () => (typeof globalThis.performance?.now === 'function' ? globalThis.performance.now() : Date.now());
  if (typeof window?.addEventListener === 'function') {
    window.addEventListener('error', ev => {
      diagLog.error('panel.uncaught', { message: ev.message || 'script error', source: ev.filename ? ev.filename.split('/').pop() : '', line: ev.lineno || 0 });
    });
    window.addEventListener('unhandledrejection', ev => {
      const reason = ev.reason;
      diagLog.error('panel.unhandled_rejection', { message: reason?.message || String(reason || 'rejection') });
    });
  }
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
      lastResumePrompt: '',
      lastAutoSentPrompt: '',
      activeUsageTurn: null,
      lastUsageMeta: null,
      pendingErrorFp: '',
      handledReplies: new Set(),
      deferredRequests: [],
      sentFiles: new Map(),
      seenRequestKeys: new Set(),
      seenDeferredExecKeys: new Set(),
      execNudgeCount: 0,
      autoApplyFailures: 0,
      announcedDirtyFiles: false,
      lastTokenUsage: null,
      lastOriginalTask: '',
      lastReplyText: '',
      pendingDoneFingerprint: null,
      pendingDonePolls: 0,
      pendingReqFingerprint: null,
      pendingExecFingerprint: null,
      pendingExecPolls: 0,
      pendingEmptyKey: '',
      pendingEmptySince: 0,
      autoSawGenerating: false,
      sectorNum: 1,
      triedModels: new Set(),
      triedOverflowUrls: new Set(),
      currentModel: '',
      lastGenProgressKey: '',
      lastGenProgressAt: 0,
      genStallRecoveries: 0,
      tabReloadRetries: 0,
      tabErrorRetries: 0,
      waitingForTabAccess: false,
      quotaWaitUntil: 0,
      stagedData: null,
      requestsData: null,
      execData: null,
      handoffData: null,
      statusMsg: null,
      attention: null,
      colabStopState: null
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
  const getColabIdleMin = () => Number($('colab-idle-min')?.value) || gset.colabIdleMin;
  const loadPrefs = async folder => { try { const key = 'folder:' + folder; return (await store?.get(key))?.[key] || {}; } catch { return {}; } };
  const savePrefs = folder => { if (!store || !folder) return; const selected = inventory.filter(f => f.check?.checked).map(f => f.path);
    store.set({ ['folder:' + folder]: { selected, gitignore: $('opt-gitignore').checked, tree: $('opt-tree').checked, pxpipe: $('opt-pxpipe').checked, pxpipeModel: $('pxpipe-model')?.value?.trim() || '', exec: $('opt-exec').checked, execAuto: $('opt-exec-auto')?.checked ?? false, autoApply: $('opt-auto-apply')?.checked ?? false, rag: $('opt-rag').checked, execAutoSend: $('exec-auto-send')?.checked ?? false, autoSendSecrets: $('opt-auto-send-secrets')?.checked ?? false, colab: $('opt-colab')?.checked ?? false, colabMaxProfile: $('colab-max-profile')?.value || 't4', colabIdleMin: getColabIdleMin(), colabDailyCap: Number($('colab-daily-cap')?.value) || 15, colabSessionCap: Number($('colab-session-cap')?.value) || 5 } }).catch(() => {}); };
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
  const usageSummaryEl = h('span', { id: 'usage-summary', text: 'Usage · —' });
  const usageMetaEl = h('div', { id: 'usage-meta', className: 'usage-meta', text: 'No AI Studio turns recorded today yet.' });
  const usageListEl = h('div', { id: 'usage-list', className: 'usage-list' });
  const usageCapsEl = h('div', { id: 'usage-caps', className: 'usage-meta', text: 'No quota hit recorded yet.' });
  const usageDetailsEl = h('details', { id: 'usage-details', className: 'usage-details' },
    h('summary', {}, usageSummaryEl),
    h('div', { className: 'usage-body' },
      usageMetaEl,
      usageListEl,
      usageCapsEl,
      h('div', { className: 'actions' },
        h('button', { id: 'usage-refresh', className: 'small', text: 'Refresh' }))));
  const gitAutoInfoEl = h('div', { id: 'git-auto-info', className: 'git-auto-info', text: '' });
  const gitAutoBarEl = h('div', { id: 'git-auto-bar', className: 'git-auto-bar', hidden: '' },
    gitAutoInfoEl,
    h('button', { id: 'git-copy-diff', className: 'small', text: 'Copy diff cmd' }),
    h('button', { id: 'git-merge-branch', className: 'small', text: 'Merge' }),
    h('button', { id: 'git-discard-branch', className: 'small', text: 'Discard' }));
  gitAutoBarEl.hidden = true;
  const COLAB_PROFILE_LIST = ['cpu', 'cpu-highmem', 't4', 't4-highmem', 'l4', 'a100', 'h100'];
  // ---- Global settings (Settings page). Safety guards are intentionally NOT configurable here. ----
  const SETTINGS_KEY = 'settings:global';
  const SETTINGS_SPEC = {
    colabMinAttempts: { def: 5, min: 5, max: 10 },
    colabBudgetMin: { def: 18, min: 5, max: 30 },
    colabAttemptSec: { def: 180, min: 60, max: 600 },
    colabFallbackProfile: { def: 't4', profile: true },
    colabMinBalance: { def: 20, min: 0, max: 1000 },
    colabMaxProfile: { def: 't4', profile: true },
    colabIdleMin: { def: 45, min: 5, max: 120 },
    colabDailyCap: { def: 15, min: 1, max: 200 },
    colabSessionCap: { def: 5, min: 1, max: 100 },
    execTimeoutSec: { def: 240, min: 10, max: 600 },
    colabExecTimeoutMin: { def: 1440, min: 5, max: 2880 },
    colabStallMin: { def: 30, min: 1, max: 240 },
    maxAutoRounds: { def: 100, min: 1, max: 1000 },
    maxErrorRetries: { def: 6, min: 0, max: 20 },
    maxAutoApplyFailures: { def: 3, min: 1, max: 10 },
    autoRollover: { def: false, bool: true },
    sectorRolloverK: { def: 300, min: 50, max: 1000 },
    genStallMin: { def: 8, min: 0, max: 60 },
    tabAutoReload: { def: true, bool: true },
    quotaAutoSwitch: { def: true, bool: true },
    quotaAutoWaitReset: { def: false, bool: true },
    quotaFallbackModels: { def: 'Gemini 4 Neon, Gemini 4 Hydrogen, Gemini Neon, Gemini Hydrogen', text: true },
    quotaAutoOverflowUrl: { def: true, bool: true },
    overflowChatUrls: { def: '', textarea: true, maxLen: 2000, placeholder: 'https://aistudio.google.com/u/1/prompts/new_chat' }
  };
  const defaultSettings = () => Object.fromEntries(Object.entries(SETTINGS_SPEC).map(([k, s]) => [k, s.def]));
  function normalizeSettings(raw) {
    const out = defaultSettings();
    for (const [k, s] of Object.entries(SETTINGS_SPEC)) {
      const v = raw?.[k];
      if (s.profile) { if (COLAB_PROFILE_LIST.includes(v)) out[k] = v; continue; }
      if (s.bool) { if (typeof v === 'boolean') out[k] = v; continue; }
      if (s.text || s.textarea) { if (typeof v === 'string') out[k] = v.trim().slice(0, s.maxLen || 400); continue; }
      const n = Math.round(Number(v));
      if (v !== '' && v != null && Number.isFinite(n)) {
        // Legacy values (e.g. stored minAttempts=1 from earlier builds) are clamped up to new floor (5).
        out[k] = Math.max(s.min, Math.min(s.max, n));
      }
    }
    // Enforce at-least-5 floor even if persisted value predates spec change.
    if (out.colabMinAttempts < 5) out.colabMinAttempts = 5;
    return out;
  }
  let gset = defaultSettings();
  const settingInputs = {};
  const settingsSavedEl = h('span', { id: 'settings-saved', className: 'set-saved', text: '' });
  let settingsSavedTimer = null;
  function applySettings() {
    MAX_AUTO_ROUNDS = gset.maxAutoRounds; MAX_ERROR_RETRIES = gset.maxErrorRetries; MAX_AUTO_APPLY_FAILURES = gset.maxAutoApplyFailures;
    for (const [k, input] of Object.entries(settingInputs)) {
      if (SETTINGS_SPEC[k]?.bool) input.checked = Boolean(gset[k]);
      else input.value = String(gset[k]);
    }
    const quickRoll = $('opt-auto-rollover');
    if (quickRoll) quickRoll.checked = Boolean(gset.autoRollover);
  }
  function saveSettings() {
    try { Promise.resolve(store?.set({ [SETTINGS_KEY]: gset })).catch(() => {}); } catch {}
    settingsSavedEl.textContent = 'Saved ✓';
    clearTimeout(settingsSavedTimer);
    settingsSavedTimer = setTimeout(() => { settingsSavedEl.textContent = ''; }, 1800);
  }
  function updateSetting(key, value) {
    gset = normalizeSettings({ ...gset, [key]: value });
    applySettings();
    saveSettings();
  }
  async function loadGlobalSettings() {
    try { const r = await store?.get(SETTINGS_KEY); gset = normalizeSettings(r?.[SETTINGS_KEY]); } catch { gset = defaultSettings(); }
    applySettings();
  }
  const COLAB_SYNC_TIMEOUT_MS = 600_000; // must cover archive 60s + python 180s + upload 180s + extract 150s + margin
  const colabStartTimeoutMs = () => Math.max(gset.colabBudgetMin * 60_000, gset.colabMinAttempts * (gset.colabAttemptSec + 30) * 1000) + 180_000;
  function settingRow(key, label, unit, title) {
    const spec = SETTINGS_SPEC[key];
    const input = spec.profile
      ? h('select', {}, ...COLAB_PROFILE_LIST.map(p => h('option', { value: p, text: p })))
      : spec.bool
      ? h('input', { type: 'checkbox' })
      : spec.textarea
      ? h('textarea', { rows: '3', placeholder: spec.placeholder || '' })
      : spec.text
      ? h('input', { type: 'text' })
      : h('input', { type: 'number', min: String(spec.min), max: String(spec.max), step: '1' });
    input.id = 'set-' + key;
    input.setAttribute('aria-label', label);
    if (spec.bool) {
      input.checked = Boolean(gset[key]);
      input.onchange = () => updateSetting(key, input.checked);
    } else {
      input.value = String(gset[key]);
      input.onchange = () => updateSetting(key, input.value);
    }
    settingInputs[key] = input;
    if (spec.textarea) {
      return h('label', { className: 'set-row set-row-stack', title: title || '' }, h('span', { className: 'set-label', text: label }), input);
    }
    return h('label', { className: 'set-row', title: title || '' }, h('span', { className: 'set-label', text: label }), input, h('span', { className: 'set-unit', text: unit || '' }));
  }
  const colabDotEl = h('span', { id: 'colab-dot', className: 'colab-dot', 'data-state': 'gray', 'aria-hidden': 'true' });
  const colabInfoTextEl = h('span', { id: 'colab-info-text', text: 'Colab: idle' });
  const colabProgressFillEl = h('div', { id: 'colab-progress-fill', className: 'colab-progress-fill' });
  const colabProgressTextEl = h('span', { id: 'colab-progress-text', className: 'colab-progress-text', text: '' });
  const colabProgressMsgEl = h('div', { id: 'colab-progress-msg', className: 'colab-progress-msg', text: '' });
  const colabProgressDetailEl = h('div', { id: 'colab-progress-detail', className: 'colab-progress-detail', text: '' });
  const colabProgressLabelEl = h('span', { id: 'colab-progress-label', className: 'colab-progress-label', text: 'Colab start' });
  const colabProgressEl = h('div', { id: 'colab-progress', className: 'colab-progress', hidden: '' },
    h('div', { className: 'colab-progress-head' },
      colabProgressLabelEl,
      colabProgressTextEl),
    h('div', { className: 'colab-progress-track' }, colabProgressFillEl),
    colabProgressMsgEl,
    colabProgressDetailEl);
  const colabProfileSel = h('select', { id: 'colab-profile', 'aria-label': 'Colab profile' },
    ...COLAB_PROFILE_LIST.map(p => h('option', { value: p, text: p })));
  colabProfileSel.value = 't4';
  const colabBarEl = h('div', { id: 'colab-bar', className: 'colab-bar', hidden: '' },
    h('div', { className: 'colab-info' }, colabDotEl, colabInfoTextEl),
    colabProfileSel,
    h('button', { id: 'colab-start', className: 'small', text: 'Start' }),
    h('button', { id: 'colab-sync', className: 'small', text: 'Sync' }),
    h('button', { id: 'colab-stop', className: 'small', text: 'Stop' }),
    h('button', { id: 'colab-stop-all', className: 'small', text: 'Stop all' }),
    colabProgressEl);
  colabBarEl.hidden = true;
  const handoffPaneEl = h('div', { id: 'handoff-pane', hidden: '' },
    h('h2', { text: 'Fresh-chat continuation prompt' }),
    h('input', {
      id: 'handoff-target-url',
      type: 'url',
      placeholder: 'Optional target chat URL (e.g. another AI Studio account /u/1/ or chat tab)',
      'aria-label': 'Target chat URL'
    }),
    h('textarea', { id: 'handoff-prompt', 'aria-label': 'Fresh-chat continuation prompt' }),
    h('div', { className: 'review-actions' },
      h('button', { id: 'launch-fresh-chat', className: 'primary', text: 'Open URL & resume' }),
      h('button', { id: 'resume-here-handoff', className: 'small', text: 'Fill & start auto here' }),
      h('button', { id: 'copy-handoff', className: 'small', text: 'Copy continuation prompt' }),
      h('button', { id: 'fill-handoff', className: 'small', text: 'Fill into chat' }),
      h('button', { id: 'close-handoff', text: 'Dismiss' })));
  handoffPaneEl.hidden = true;
  const resumeSectorBtn = h('button', { id: 'resume-sector', className: 'small', hidden: '', text: 'Resume saved sector' });
  resumeSectorBtn.hidden = true;
  const quickUndoBtn = h('button', { id: 'quick-undo', className: 'small', hidden: '', text: 'Undo' });
  quickUndoBtn.hidden = true;
  const pxpipeStatusEl = h('span', { id: 'pxpipe-status', className: 'pxpipe-status', hidden: '' });
  pxpipeStatusEl.hidden = true;
  const hostStatusEl = h('span', { id: 'host-status', className: 'pxpipe-status', hidden: '' });
  hostStatusEl.hidden = true;
  const ragStatusEl = h('span', { id: 'rag-status', className: 'pxpipe-status', hidden: '' });
  ragStatusEl.hidden = true;
  const execAutoSendInput = h('input', { id: 'exec-auto-send', type: 'checkbox' });
  execAutoSendInput.checked = false;
  const execBatchSecretEl = h('div', { id: 'exec-batch-secret', className: 'exec-secret-warn', hidden: '', text: 'Warning: combined output matched a possible secret pattern. Review or redact before sending.' });
  execBatchSecretEl.hidden = true;
  const execBatchOutputEl = h('textarea', { id: 'exec-batch-output', className: 'exec-output', rows: 8, hidden: '', 'aria-label': 'Combined execution output preview' });
  execBatchOutputEl.hidden = true;
  const execBatchSendEl = h('div', { id: 'exec-batch-send', className: 'exec-actions', hidden: '' },
    h('button', { id: 'exec-send-all', className: 'primary small', text: 'Send results' }),
    h('button', { id: 'exec-send-all-auto', className: 'small', text: 'Send all & resume auto' }));
  execBatchSendEl.hidden = true;
  const diagMetaEl = h('div', { id: 'diag-meta', className: 'diag-meta', text: 'Diagnostics ready.' });
  const diagDebugInput = h('input', { id: 'diag-debug', type: 'checkbox' });
  diagDebugInput.checked = false;
  const diagErrOnlyInput = h('input', { id: 'diag-err-only', type: 'checkbox' });
  diagErrOnlyInput.checked = false;
  const diagPerfEl = h('div', { id: 'diag-perf', className: 'diag-perf' });
  const diagLogEl = h('pre', { id: 'diag-log', className: 'diag-log', text: 'No events yet.' });
  const diagGroupEl = group('Diagnostics & logs',
    diagMetaEl,
    h('div', { className: 'options' },
      h('label', { title: 'Also record high-frequency polling heartbeats and status checks.' }, diagDebugInput, 'Verbose polling'),
      h('label', { title: 'Show only warnings and errors in the log viewer below.' }, diagErrOnlyInput, 'Warnings/errors only')),
    h('div', { className: 'actions' },
      h('button', { id: 'diag-refresh', className: 'small', text: 'Refresh' }),
      h('button', { id: 'diag-copy', className: 'small', text: 'Copy report' }),
      h('button', { id: 'diag-export', className: 'small', text: 'Export JSONL' }),
      h('button', { id: 'diag-path', className: 'small', text: 'Copy log path' }),
      h('button', { id: 'diag-clear', className: 'small', text: 'Clear' })),
    diagPerfEl,
    diagLogEl);
  const execPaneEl = h('div', { id: 'exec-pane', hidden: '' },
    h('div', { className: 'exec-head' },
      h('h2', { text: 'The AI asked to run commands / code' }),
      h('button', { id: 'exec-dismiss', className: 'small', text: 'Dismiss all' })),
    h('div', { className: 'exec-root-row' },
      h('input', { id: 'exec-root', type: 'text', placeholder: 'Project folder path (e.g. E:\\projects\\my-app)', 'aria-label': 'Project folder path for local execution' }),
      h('button', { id: 'exec-save-root', className: 'small', text: 'Save path' })),
    h('p', { id: 'exec-root-note', className: 'exec-note', text: 'Saved locally per folder name. Risky commands start unticked.' }),
    h('div', { className: 'exec-batch-bar' },
      h('button', { id: 'exec-select-all', className: 'small', text: 'All' }),
      h('button', { id: 'exec-select-none', className: 'small', text: 'None' }),
      h('button', { id: 'exec-run-selected', className: 'primary small', text: 'Run selected' })),
    h('label', { className: 'exec-autosend-label', title: 'When Run selected finishes cleanly with no secret match, auto-submit combined output and resume auto-serve.' },
      execAutoSendInput, 'Auto-send batch if no secret match'),
    h('div', { id: 'exec-list' }),
    execBatchSecretEl,
    execBatchOutputEl,
    execBatchSendEl);
  execPaneEl.hidden = true;
  const advancedEl = h('details', { id: 'advanced' }, h('summary', {}, h('span', { text: 'Tools, backups & diagnostics' })),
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
          h('button', { id: 'forget', text: 'Forget folder and history', title: 'Remove the saved folder access, undo history and backups from this browser' }))),
        diagGroupEl);

  const profileHelp = 'Colab profiles in cost order: cpu < cpu-highmem < t4 < t4-highmem < l4 < a100 < h100.';
  const settingsViewEl = h('section', { id: 'settings-view', className: 'body settings-view', hidden: '' },
    h('div', { className: 'settings-head' },
      h('button', { id: 'settings-back', className: 'small', text: '← Back' }),
      h('h2', { text: 'Settings' }),
      settingsSavedEl),
    h('p', { className: 'set-note', text: 'Changes save instantly. Hard safety guards (destructive-command guard, Colab remote guard, protected/sensitive paths like .env & keys) stay on and cannot be disabled here; possible-secret warning chips always remain visible.' }),
    group('Colab: getting a GPU',
      h('p', { className: 'set-note', text: 'L4/A100 GPUs are often busy and a request can fail several times. The extension keeps retrying and only tells the chat after all tries fail, so the run never gives up early.' }),
      settingRow('colabMinAttempts', 'Tries before giving up', 'tries', 'Always attempt at least this many times before reporting failure.'),
      settingRow('colabBudgetMin', 'Keep trying for up to', 'min', 'Soft total time. The minimum number of tries always wins over this.'),
      settingRow('colabAttemptSec', 'Wait per try', 's', 'How long one "colab new" request may wait for a GPU.'),
      settingRow('colabFallbackProfile', 'Suggest to the chat if no GPU', '', 'Profile the AI is told to try next when the GPU never arrives.')),
    group('Colab: safety limits',
      h('p', { className: 'set-note', text: profileHelp }),
      settingRow('colabMinBalance', 'Block start below', 'CU', 'Refuse to start a runtime when your balance is under this many compute units.')),
    group('Colab: this folder',
      h('p', { className: 'set-note', text: 'Applies to the linked folder. New folders start from the defaults below.' }),
      h('div', { id: 'colab-opts', className: 'colab-opts' },
        h('label', {}, 'max ', h('select', { id: 'colab-max-profile', 'aria-label': 'Colab max auto-start profile' },
          ...COLAB_PROFILE_LIST.map(p => h('option', { value: p, text: p })))),
        h('label', {}, 'idle ', h('input', { id: 'colab-idle-min', type: 'number', min: '5', max: '120', value: String(gset.colabIdleMin) }), 'm'),
        h('label', {}, 'day ', h('input', { id: 'colab-daily-cap', type: 'number', min: '1', max: '200', value: '15' }), 'CU'),
        h('label', {}, 'sess ', h('input', { id: 'colab-session-cap', type: 'number', min: '1', max: '100', value: '5' }), 'CU'))),
    group('Colab: defaults for new folders',
      settingRow('colabMaxProfile', 'Max auto-start profile', '', 'Highest runtime the AI may start by itself.'),
      settingRow('colabIdleMin', 'Auto-stop after idle', 'min'),
      settingRow('colabDailyCap', 'Daily compute cap', 'CU'),
      settingRow('colabSessionCap', 'Per-session cap', 'CU')),
    group('Commands',
      settingRow('execTimeoutSec', 'Script timeout', 's', 'Default time a RUN_CMD / RUN_CODE may run (max 600 s).'),
      settingRow('colabExecTimeoutMin', 'Colab max runtime', 'min', 'Absolute hard ceiling for RUN_CMD@colab / RUN_CODE@colab (safety backstop). The idle watchdog normally stops inactive jobs much sooner.'),
      settingRow('colabStallMin', 'Colab idle watchdog', 'min', 'Stop the script and runtime when there is no output AND no GPU/CPU/memory activity for this long. Busy multi-hour training is not interrupted.')),
    group('Auto-serve & recovery',
      h('label', { className: 'set-row', title: 'Send the wrap-up prompt when the chat reaches this many thousand tokens.' }, h('span', { className: 'set-label', text: 'Wrap up at' }), thresholdInput, h('span', { className: 'set-unit', text: 'k tokens' })),
      settingRow('autoRollover', 'Auto sector rollover (fresh chat)', '', 'Automatically wrap up, open a fresh chat on the same site, paste the Sector N+1 handoff, and keep Auto-serve + Auto-recover running (saves quota and prevents renderer hangs).'),
      settingRow('sectorRolloverK', 'Sector rollover threshold', 'k tok', 'Token budget per sector when Auto sector rollover is enabled (default 300k).'),
      h('label', { className: 'set-row', title: 'Wait this long after a red (!) error before sending "continue where you left off".' }, h('span', { className: 'set-label', text: 'Retry after an error in' }), recoverDelayInput, h('span', { className: 'set-unit', text: 's' })),
      settingRow('genStallMin', 'Hung generation timeout', 'min', 'If generation makes zero text/token progress for this many minutes while Auto-recover is on, click Stop or reload the tab (0 = disabled).'),
      settingRow('tabAutoReload', 'Auto-reload crashed/hung tab', '', 'Automatically reload a crashed (RESULT_CODE_HUNG) or unresponsive chat tab and resume without replaying already-executed commands.'),
      settingRow('quotaAutoSwitch', 'Auto-switch model on daily quota', '', 'On AI Studio daily quota errors, switch to the next untried non-paid fallback model instead of looping on an exhausted model.'),
      settingRow('quotaFallbackModels', 'Quota fallback models', '', 'Comma-separated non-paid model names to try in order on AI Studio (Paid/API-key options are always skipped).'),
      settingRow('quotaAutoOverflowUrl', 'Auto-rotate overflow URL on quota', '', 'When in-page fallback models hit daily quota, automatically open the next untried URL from the overflow queue below and keep Colab alive.'),
      settingRow('overflowChatUrls', 'Overflow fresh-quota chat URLs (newline or comma separated)', '', 'Supported HTTPS chat URLs (e.g. another AI Studio account /u/1/ or ?authuser=2, or another chat provider). Tried in order when daily quota is exhausted.'),
      settingRow('quotaAutoWaitReset', 'Wait & resume when quota resets', '', 'If all fallback models hit daily quota and a reset duration is shown, hold in quota_wait and auto-resume after reset.'),
      settingRow('maxErrorRetries', 'Max error retries', 'times'),
      settingRow('maxAutoRounds', 'Max auto-serve rounds', 'rounds'),
      settingRow('maxAutoApplyFailures', 'Pause after failed edit turns', 'turns'),
      h('label', { className: 'set-row', title: 'Risky: lets Auto-serve send files and command outputs matching the possible-secret heuristic without pausing (useful for repos with regex rules or test fixtures). Sensitive files (.env, *.pem, *.key, id_rsa, credentials.*, secrets.*) stay ALWAYS blocked, and warning chips remain visible.' },
        h('span', { className: 'set-label', text: 'Auto-send "possible secret" matches (this folder)' }),
        h('input', { id: 'opt-auto-send-secrets', type: 'checkbox', 'aria-label': 'Auto-send possible secret matches for this folder' }),
        h('span', { className: 'set-unit', text: 'folder' }))),
    h('div', { className: 'actions' }, h('button', { id: 'settings-reset', className: 'small', text: 'Reset settings to defaults' })),
    advancedEl);
  document.body.append(
    h('header', { id: 'drag' },
      h('h1', { text: 'prompt-fs' }), h('span', { id: 'folder-name' }),
      h('button', { id: 'open-settings', className: 'icon-btn', title: 'Settings', 'aria-label': 'Settings', 'aria-pressed': 'false', text: '⚙' })),
    h('main', { id: 'main-view', className: 'body' },
      h('p', { id: 'folder', hidden: '', text: 'No folder linked' }),
      h('div', { id: 'chat', className: 'chat-line' },
        h('span', { id: 'chat-state', text: 'Checking this tab…' }),
        h('button', { id: 'allow-sites', className: 'small', hidden: '', text: 'Allow on AI chats', title: 'Let prompt-fs reach supported AI chat tabs without clicking its icon after every reload' })),
      h('div', { className: 'steps' },
        step('link', 1, 'Link folder', 'Choose…'),
        step('send', 2, 'Send files to chat', 'none selected'),
        step('latest', 3, 'Apply latest reply', '')),
      h('div', { id: 'auto-pane', className: 'auto-pane' },
        h('div', { className: 'quick-grid' },
          h('label', { className: 'auto-toggle-label', title: 'Keep answering READ_FILE / LIST_DIR / RAG requests and run guarded commands automatically.' }, autoToggleInput, 'Auto-serve'),
          h('label', { className: 'auto-toggle-label', title: 'If AI Studio stops with a red (!) error, wait and auto-send "continue where you left off". Works with or without a linked folder.' }, autoRecoverInput, 'Auto-recover'),
          h('label', { title: 'Tell the AI it can request RUN_CMD / RUN_CODE blocks. Runs locally via scripts/prompt-fs-host.cjs (scripts/install-host.bat) only when you click Run.' },
            h('input', { id: 'opt-exec', type: 'checkbox' }), 'Allow commands'),
          h('label', { title: 'Guard mode: auto-run & auto-send commands that pass the destructive-command guard (dcg if installed + built-in rules). Pauses on flagged commands or secret hits.' },
            h('input', { id: 'opt-exec-auto', type: 'checkbox' }), 'Auto-run guarded'),
          h('label', { title: 'Automatically create/use an in-place prompt-fs/auto-* git branch (keeping existing uncommitted changes intact), auto-apply clean FILE: edits, commit each turn, and reply APPLIED/FAILED to the chat.' },
            h('input', { id: 'opt-auto-apply', type: 'checkbox' }), 'Auto-apply edits'),
          h('label', { title: 'Allow AI Studio to start and use a remote Google Colab runtime via the official Colab CLI.' },
            h('input', { id: 'opt-colab', type: 'checkbox' }), 'Colab sandbox'),
          h('label', { title: 'Enable first-class RAG_SEARCH: using local RepoRAG (.rag_index/) with pplx-embed-v2-context + Nemotron rerank. Keep off for projects without .rag_index/ to save context tokens.' },
            h('input', { id: 'opt-rag', type: 'checkbox' }), 'RepoRAG'),
          h('label', { title: 'At the sector token threshold (default 300k), automatically generate a lossless HANDOFF_STATE, open a fresh chat, and continue autonomously — saving daily quota and preventing renderer crashes.' },
            h('input', { id: 'opt-auto-rollover', type: 'checkbox' }), 'Sector rollover')),
        hostStatusEl,
        ragStatusEl,
        h('div', { className: 'auto-actions' },
          autoStopBtn,
          h('button', { id: 'build-handoff', className: 'small', text: 'Fresh-chat prompt' }),
          resumeSectorBtn),
        h('div', { id: 'auto-meta', className: 'auto-meta', text: 'Auto-serve off' }),
        gitAutoBarEl,
        colabBarEl,
        autoSessionsEl,
        usageDetailsEl),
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
          h('label', { title: 'Model id passed to pxpipe export --model. Pick the model that will read the pages so pxpipe uses its rendering and image-cost profile. Supports provider prefixes and effort suffixes, e.g. google/gemini-4-neon or gemini-4-argon. Leave blank for the host default.' },
            'Model', h('input', { id: 'pxpipe-model', type: 'text', className: 'pxpipe-model-input', placeholder: 'gemini-4-neon', list: 'pxpipe-model-ids', autocomplete: 'off', spellcheck: 'false' })),
          h('datalist', { id: 'pxpipe-model-ids' },
            ...['gemini-4-neon', 'gemini-4-argon', 'gemini-4-carbon', 'gemini-4-hydrogen', 'gemini-4-pro', 'gemini-4-flash', 'gemini-3.8-flash'].map(v => h('option', { value: v }))),
          pxpipeStatusEl),
        h('div', { id: 'files' })),
    ),
    settingsViewEl);
  const $ = id => root.getElementById(id);
  function showSettings(show) {
    $('settings-view').hidden = !show;
    $('main-view').hidden = show;
    $('open-settings').setAttribute('aria-pressed', String(show));
    if (show && $('advanced')?.open) renderDiagnostics();
  }
  $('open-settings').onclick = () => showSettings($('settings-view').hidden);
  $('settings-back').onclick = () => showSettings(false);
  $('settings-reset').onclick = () => { gset = defaultSettings(); applySettings(); saveSettings(); };
  if (typeof document?.addEventListener === 'function') {
    document.addEventListener('keydown', ev => { if (ev.key === 'Escape' && !$('settings-view').hidden) showSettings(false); });
  }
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
      try { await fn(); } catch (e) {
        if (e.name === 'AbortError') say('Cancelled.', 'info');
        else { diagLog.error('panel.action_error', { action: id, error: e.message || String(e) }); say(e.message, 'error'); }
      }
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
    invalidateColabStatus();
    $('exec-root').value = hostRoots[dir.name] || '';
    clearExecRequests();
    clearAllSessions();
    handoffTabId = null; $('handoff-pane').hidden = true; $('handoff-prompt').value = ''; updateAutoMeta(); renderSessionStrip();
    $('folder').textContent = 'Linked: ' + dir.name;
    const prefs = await loadPrefs(dir.name);
    $('opt-gitignore').checked = prefs.gitignore ?? true; $('opt-tree').checked = prefs.tree ?? true; $('opt-pxpipe').checked = prefs.pxpipe ?? false; $('opt-exec').checked = prefs.exec ?? false; $('opt-exec-auto').checked = prefs.execAuto ?? false; $('opt-auto-apply').checked = prefs.autoApply ?? false; $('opt-rag').checked = prefs.rag ?? false;
    if ($('opt-auto-send-secrets')) $('opt-auto-send-secrets').checked = prefs.autoSendSecrets ?? false;
    $('pxpipe-model').value = prefs.pxpipeModel || '';
    $('opt-colab').checked = prefs.colab ?? false;
    $('colab-max-profile').value = prefs.colabMaxProfile || gset.colabMaxProfile;
    $('colab-idle-min').value = String(prefs.colabIdleMin || gset.colabIdleMin);
    $('colab-daily-cap').value = String(prefs.colabDailyCap || gset.colabDailyCap);
    $('colab-session-cap').value = String(prefs.colabSessionCap || gset.colabSessionCap);
    $('exec-auto-send').checked = prefs.execAutoSend ?? false;
    gitAutoState = null; renderGitAutoBar();
    renderColabBar();
    if ($('opt-colab').checked) { refreshColabStatus({ silent: true }); startColabPolling(); } else { stopColabPolling(); }
    const pickedDir = dir;
    if ($('opt-exec').checked) {
      checkHostHealth().then(() => {
        if (dir !== pickedDir) return;
        if ($('opt-rag').checked) checkRagHealth();
        if ($('opt-auto-apply').checked) refreshGitAutoInfo({ silent: true });
      });
    } else {
      if ($('opt-rag').checked) checkRagHealth();
      else ragStatusEl.hidden = true;
      if ($('opt-auto-apply').checked) refreshGitAutoInfo({ silent: true });
    }
    restoreSelection = prefs.selected || null;
    await scanContext(); $('context-files').open = inventory.length > 0; await saveSession();
    await loadSavedHandoff(dir.name);
    say(inventory.length ? 'Folder linked. Tick the files to share, then press Send files to chat.' : 'Folder linked. It has no shareable text files, but Apply latest reply can create files here.', 'ok');
  }
  async function reconnect() {
    // requestPermission must run straight from the click, before any other await.
    if (await dir.requestPermission({ mode: 'readwrite' }) !== 'granted') throw Error('Folder access was not granted. Click Reconnect folder to try again, or link a different folder in More tools.');
    needsReconnect = false;
    invalidateColabStatus();
    if ($('opt-colab').checked) { refreshColabStatus({ silent: true }); startColabPolling(); }
    await scanContext(); $('context-files').open = inventory.length > 0;
    await loadSavedHandoff(dir.name);
    say(`Reconnected to ${dir.name}.`, 'ok');
  }
  action('link', () => { stopAllSessions('idle'); return needsReconnect && dir ? reconnect() : pickFolder(); });
  action('relink', () => { stopAllSessions('idle'); return pickFolder(); });
  action('forget', async () => {
    if (history.length && !confirm('This removes the saved folder access and all undo history and backups from this browser. Download backups first if you may need them. Continue?')) return;
    clearAllSessions();
    await promptFs.store.delete('session');
    dir = null; needsReconnect = false; baseline.clear(); history = []; inventory = []; clearReview();
    invalidateColabStatus();
    $('exec-root').value = ''; clearExecRequests();
    gitAutoState = null; renderGitAutoBar();
    if ($('opt-auto-send-secrets')) $('opt-auto-send-secrets').checked = false;
    savedSectorHandoff = null; updateResumeSectorBtn();
    handoffTabId = null; $('handoff-pane').hidden = true; $('handoff-prompt').value = ''; $('handoff-target-url').value = '';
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
      } catch (e) { console.warn('prompt-fs could not save its session:', e); diagLog.error('session.save_error', { error: e.message || String(e) }); return false; }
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
      if (msg.ok === false) {
        const err = Error(msg.error || (Array.isArray(msg.errors) && msg.errors.join('\n')) || 'Local host error.');
        err.reply = msg;
        entry.reject(err);
      } else entry.resolve(msg);
    });
    port.onDisconnect.addListener(() => {
      const lastErr = chrome.runtime?.lastError?.message || 'Native host disconnected.';
      hostPort = null;
      invalidateColabStatus();
      const notInstalled = /not found|forbidden|unknown host/i.test(lastErr);
      if (notInstalled) hostInstalled = false;
      hostDisconnectAt = Date.now();
      diagLog.warn('host.disconnect', { error: lastErr, pending: hostPending.size, notInstalled });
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
  function hostRequest(actionName, payload = {}, { onEvent = null, timeoutMs = 0, silent = false } = {}) {
    const startedAt = nowMs();
    const changesColab = /^colab(?:Start|Stop|Sync|Exec)$/.test(actionName);
    if (changesColab) {
      colabOperations++;
      invalidateColabStatus();
    }
    const request = new Promise((resolve, reject) => {
      let port;
      try { port = getHostPort(); } catch (e) {
        if (!silent) {
          diagLog.recordPerf('host.' + actionName, nowMs() - startedAt, false);
          diagLog.warn('host.unavailable', { action: actionName, error: e.message || String(e) });
        }
        return reject(e);
      }
      const id = hostNextId++;
      let timer = null;
      if (timeoutMs > 0) {
        timer = setTimeout(() => {
          if (hostPending.has(id)) {
            hostPending.delete(id);
            const ms = nowMs() - startedAt;
            if (!silent) {
              diagLog.recordPerf('host.' + actionName, ms, false);
              diagLog.error('host.timeout', { action: actionName, timeoutMs }, ms);
            }
            reject(Error(`Local host request "${actionName}" timed out.`));
          }
        }, timeoutMs);
      }
      hostPending.set(id, {
        onEvent,
        resolve: val => {
          if (timer) clearTimeout(timer);
          hostDisconnectAt = 0;
          if (!silent) {
            const ms = nowMs() - startedAt;
            diagLog.recordPerf('host.' + actionName, ms, true);
            if (ms > 2000 && !/^(?:exec|ragSearch|export)$/.test(actionName)) {
              diagLog.warn('host.rpc_slow', { action: actionName }, ms);
            }
          }
          resolve(val);
        },
        reject: err => {
          if (timer) clearTimeout(timer);
          if (!silent) {
            const ms = nowMs() - startedAt;
            diagLog.recordPerf('host.' + actionName, ms, false);
            diagLog.warn('host.rpc_error', { action: actionName, error: err?.message || String(err) }, ms);
          }
          reject(err);
        }
      });
      try {
        port.postMessage({ id, action: actionName, ...payload });
      } catch (e) {
        if (timer) clearTimeout(timer);
        hostPending.delete(id);
        if (!silent) {
          diagLog.recordPerf('host.' + actionName, nowMs() - startedAt, false);
          diagLog.error('host.post_error', { action: actionName, error: e.message || String(e) });
        }
        reject(e);
      }
    });
    if (!changesColab) return request;
    return request.finally(() => {
      colabOperations--;
      invalidateColabStatus();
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
      hostPinged = true;
      hostDcg = Boolean(data.dcg);
      hostRoots = data.roots || {};
      if (data.logDir) hostLogDir = data.logDir;
      diagLog.info('host.ready', { version: data.version, node: data.node, dcg: hostDcg, reporag: Boolean(data.reporag), pxpipe: Boolean(data.pxpipe) });
      if (dir && hostRoots[dir.name] && !$('exec-root').value.trim()) $('exec-root').value = hostRoots[dir.name];
      const guardTag = hostDcg ? ' · dcg' : ' · guard';
      hostStatusEl.textContent = `host ready · ${data.node || 'node'}${guardTag}`;
      hostStatusEl.setAttribute('data-state', 'ready');
      hostStatusEl.title = `Native host ${data.version || ''} (${data.configPath || ''})${hostDcg ? ' + dcg guard' : ' + built-in destructive-command guard'}`;
      return true;
    } catch (e) {
      hostStatusEl.textContent = 'host offline';
      hostStatusEl.setAttribute('data-state', 'offline');
      hostStatusEl.title = 'Run scripts/install-host.bat once with your Chrome extension ID to enable local execution & server-free pxpipe.';
      return false;
    }
  }
  async function checkRagHealth() {
    if (!$('opt-rag').checked) {
      ragStatusEl.hidden = true;
      return false;
    }
    ragStatusEl.hidden = false;
    ragStatusEl.textContent = 'checking RAG…';
    ragStatusEl.removeAttribute('data-state');
    let hasLocalIndex = false;
    if (dir) {
      try { await dir.getDirectoryHandle('.rag_index'); hasLocalIndex = true; } catch {}
    }
    if (typeof chrome?.runtime?.connectNative === 'function' && hostInstalled !== false && dir) {
      try {
        const res = await hostRequest('ragStatus', { folder: dir.name, cwd: $('exec-root').value.trim() || undefined }, { timeoutMs: 12_000 });
        hostInstalled = true;
        if (res.indexed) {
          const staleNote = res.changedFiles > 0 ? ` · ${res.changedFiles} stale` : '';
          ragStatusEl.textContent = `RAG · ${res.totalChunks} chunks${staleNote}`;
          ragStatusEl.setAttribute('data-state', 'ready');
          ragStatusEl.title = `${res.indexedFiles} files indexed at ${res.indexDir}`;
          return true;
        }
        ragStatusEl.textContent = 'no .rag_index';
        ragStatusEl.setAttribute('data-state', 'offline');
        ragStatusEl.title = `No RepoRAG index found in ${res.repoRoot || dir.name}.`;
        return false;
      } catch (e) {
        if (hasLocalIndex) {
          ragStatusEl.textContent = 'index found · set path';
          ragStatusEl.removeAttribute('data-state');
          ragStatusEl.title = e.message || 'Save the project folder path in the exec pane to enable RepoRAG.';
          return true;
        }
        ragStatusEl.textContent = /not installed|not found|forbidden/i.test(e.message || '') ? 'host offline' : 'no .rag_index';
        ragStatusEl.setAttribute('data-state', 'offline');
        ragStatusEl.title = e.message || 'RepoRAG unavailable.';
        return false;
      }
    }
    ragStatusEl.textContent = hasLocalIndex ? 'index found · host?' : 'no .rag_index';
    if (!hasLocalIndex) ragStatusEl.setAttribute('data-state', 'offline');
    return hasLocalIndex;
  }
  async function checkPxpipeHealth() {
    if (!$('opt-pxpipe').checked) {
      pxpipeStatusEl.hidden = true;
      return false;
    }
    pxpipeStatusEl.hidden = false;
    pxpipeStatusEl.textContent = 'checking…';
    pxpipeStatusEl.removeAttribute('data-state');
    const wantedModel = $('pxpipe-model').value.trim();
    if (typeof chrome?.runtime?.connectNative === 'function') {
      try {
        const data = await hostRequest('ping', {}, { timeoutMs: 8000 });
        hostInstalled = true;
        hostPinged = true;
        hostDcg = Boolean(data.dcg);
        hostRoots = data.roots || {};
        if (data.pxpipe) {
          pxpipeStatusEl.textContent = `ready · ${wantedModel || data.model || 'pxpipe'} (native)`;
          pxpipeStatusEl.setAttribute('data-state', 'ready');
          pxpipeStatusEl.title = `Native Messaging host ${data.version || ''} (no server needed) · default model: ${data.model || 'pxpipe'}`;
          return true;
        }
      } catch {}
    }
    try {
      const res = await fetch(PXPIPE_BRIDGE_URL + '/health');
      const data = await res.json();
      if (res.ok && data?.ok) {
        pxpipeStatusEl.textContent = `ready · ${wantedModel || data.model || 'pxpipe'}`;
        pxpipeStatusEl.setAttribute('data-state', 'ready');
        pxpipeStatusEl.title = `pxpipe-bridge ${data.version || ''} running on ${PXPIPE_BRIDGE_URL} · default model: ${data.model || 'pxpipe'}`;
        return true;
      }
    } catch {}
    pxpipeStatusEl.textContent = 'offline';
    pxpipeStatusEl.setAttribute('data-state', 'offline');
    pxpipeStatusEl.title = 'Run scripts/install-host.bat (no server needed) or start pxpipe-bridge via npm run pxpipe-bridge.';
    return false;
  }
  async function loadSession() {
    await loadGlobalSettings();
    try {
      const savedPrefs = await store?.get(['prefs:auto-threshold', 'prefs:auto-recover-delay', 'prefs:log-debug']);
      const savedThreshold = savedPrefs?.['prefs:auto-threshold'];
      if (Number.isFinite(Number(savedThreshold)) && Number(savedThreshold) > 0) $('auto-threshold').value = String(savedThreshold);
      const savedDelay = savedPrefs?.['prefs:auto-recover-delay'];
      if (Number.isFinite(Number(savedDelay)) && Number(savedDelay) >= 2) $('auto-recover-delay').value = String(savedDelay);
      if (savedPrefs?.['prefs:log-debug']) {
        diagDebugInput.checked = true;
        diagLog.setDebug(true);
      }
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
        $('opt-gitignore').checked = prefs.gitignore ?? true; $('opt-tree').checked = prefs.tree ?? true; $('opt-pxpipe').checked = prefs.pxpipe ?? false; $('opt-exec').checked = prefs.exec ?? false; $('opt-exec-auto').checked = prefs.execAuto ?? false; $('opt-auto-apply').checked = prefs.autoApply ?? false; $('opt-rag').checked = prefs.rag ?? false;
        if ($('opt-auto-send-secrets')) $('opt-auto-send-secrets').checked = prefs.autoSendSecrets ?? false;
        $('opt-colab').checked = prefs.colab ?? false;
        $('colab-max-profile').value = prefs.colabMaxProfile || gset.colabMaxProfile;
        $('colab-idle-min').value = String(prefs.colabIdleMin || gset.colabIdleMin);
        $('colab-daily-cap').value = String(prefs.colabDailyCap || gset.colabDailyCap);
        $('colab-session-cap').value = String(prefs.colabSessionCap || gset.colabSessionCap);
        $('exec-auto-send').checked = prefs.execAutoSend ?? false;
        renderColabBar();
        if ($('opt-pxpipe').checked) checkPxpipeHealth();
        if ($('opt-exec').checked) checkHostHealth();
        if ($('opt-rag').checked) checkRagHealth();
        if ($('opt-auto-apply').checked) refreshGitAutoInfo({ silent: true });
        restoreSelection = prefs.selected || null;
        let access = 'prompt'; try { access = await dir.queryPermission({ mode: 'readwrite' }); } catch {}
        if (access === 'granted') {
          if ($('opt-colab').checked) { refreshColabStatus({ silent: true }); startColabPolling(); }
          try {
            await scanContext();
            $('context-files').open = inventory.length > 0;
            say(`Reconnected to ${dir.name}.${inventory.some(f => f.flag) ? ' Possible secrets start unticked.' : ''}`, 'ok');
          } catch (e) { say(e.message, 'error'); }
        } else { needsReconnect = true; say(`Click Reconnect folder to restore access to ${dir.name}. Your undo history was kept.`, 'info'); }
      }
      if (history.some(batch => batch.state === 'recovery')) say('A save was interrupted last time. Open More tools and use Undo last batch, or download backups.', 'warn');
    }
    await loadSavedHandoff(dir?.name);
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
    const scanStartedAt = nowMs();
    const useGitignore = $('opt-gitignore').checked;
    let count = 0, skipped = 0, ignored = 0, unreadableDirs = 0, gitignoreErrors = 0, dirsEnqueued = 1;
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
      } catch (e) {
        unreadableDirs++;
        if (unreadableDirs <= 5) diagLog.warn('scan.dir_error', { path: prefix || '.', error: e.message || String(e) });
        continue;
      }
      if (gitignoreHandle) {
        try { rules = [...rules, compileIgnore(await (await gitignoreHandle.getFile()).text(), prefix)]; }
        catch (e) {
          gitignoreErrors++;
          if (gitignoreErrors <= 5) diagLog.warn('scan.gitignore_error', { path: prefix + '.gitignore', error: e.message || String(e) });
        }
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
    const scanMs = nowMs() - scanStartedAt;
    diagLog.recordPerf('scan', scanMs, true);
    diagLog.info('scan.done', { folder: dir?.name || '', mode: workspaceMode, files: inventory.length, skipped, ignored, truncated: scanTruncated }, scanMs);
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
  $('pxpipe-model').onchange = () => { if (dir) savePrefs(dir.name); if ($('opt-pxpipe').checked) checkPxpipeHealth(); };
  $('opt-exec').onchange = () => { if (dir) savePrefs(dir.name); checkHostHealth(); };
  $('opt-exec-auto').onchange = () => { if (dir) savePrefs(dir.name); };
  $('opt-auto-apply').onchange = async () => {
    if (!$('opt-auto-apply').checked) {
      if (dir) savePrefs(dir.name);
      return;
    }
    if (!dir) {
      $('opt-auto-apply').checked = false;
      say('Link a folder first before enabling Auto-apply edits.', 'warn');
      return;
    }
    try {
      const info = await ensureGitAutoBranch();
      savePrefs(dir.name);
      const dirtyMsg = info.dirtyCount ? ` ${info.dirtyCount} pre-existing uncommitted file${info.dirtyCount === 1 ? '' : 's'} preserved & visible to AI.` : '';
      say(`Auto-apply ready on ${info.branch}${info.baseBranch ? ` (from ${info.baseBranch})` : ''}.${dirtyMsg}`, 'ok');
    } catch (e) {
      $('opt-auto-apply').checked = false;
      savePrefs(dir.name);
      say('Auto-apply not enabled: ' + (e.message || String(e)), 'warn');
    }
  };
  $('git-copy-diff').onclick = async () => {
    if (!gitAutoState?.isAutoBranch) return;
    const ref = gitAutoState.baseRef || gitAutoState.baseBranch;
    const cmd = ref ? `git diff ${ref}..HEAD` : 'git log --oneline -n 20';
    try { await navigator.clipboard.writeText(cmd); say(`Copied: ${cmd}`, 'ok'); }
    catch { say(cmd, 'info'); }
  };
  $('git-merge-branch').onclick = async () => {
    if (!dir || !gitAutoState?.isAutoBranch) return;
    const base = gitAutoState.baseBranch || 'base branch';
    if (!confirm(`Merge ${gitAutoState.branch} (${gitAutoState.autoCommitCount || 0} commit(s)) into ${base}?`)) return;
    try {
      const res = await hostRequest('gitFinishAutoBranch', { folder: dir.name, cwd: $('exec-root').value.trim() || undefined, mode: 'merge' }, { timeoutMs: 25_000 });
      gitAutoState = res;
      $('opt-auto-apply').checked = false;
      savePrefs(dir.name);
      renderGitAutoBar();
      say(`Merged ${res.mergedBranch} into ${res.baseBranch}.`, 'ok');
    } catch (e) {
      say('Merge failed: ' + (e.message || String(e)), 'error');
    }
  };
  $('git-discard-branch').onclick = async () => {
    if (!dir || !gitAutoState?.isAutoBranch) return;
    const base = gitAutoState.baseBranch || 'base branch';
    if (!confirm(`Switch back to ${base} and delete ${gitAutoState.branch}? Uncommitted files overlapping this branch are protected and will block discard.`)) return;
    try {
      const res = await hostRequest('gitFinishAutoBranch', { folder: dir.name, cwd: $('exec-root').value.trim() || undefined, mode: 'discard' }, { timeoutMs: 25_000 });
      gitAutoState = res;
      $('opt-auto-apply').checked = false;
      savePrefs(dir.name);
      renderGitAutoBar();
      say(`Discarded ${res.discardedBranch}. Back on ${res.baseBranch}.`, 'ok');
    } catch (e) {
      say('Discard blocked: ' + (e.message || String(e)), 'warn');
    }
  };
  $('opt-rag').onchange = () => { if (dir) savePrefs(dir.name); checkRagHealth(); };
  $('opt-auto-rollover').onchange = () => updateSetting('autoRollover', $('opt-auto-rollover').checked);
  $('exec-auto-send').onchange = () => { if (dir) savePrefs(dir.name); };
  if ($('opt-auto-send-secrets')) $('opt-auto-send-secrets').onchange = () => { if (dir) savePrefs(dir.name); };
  $('opt-colab').onchange = () => {
    if (dir) savePrefs(dir.name);
    invalidateColabStatus();
    if ($('opt-colab').checked) {
      refreshColabStatus({ silent: true });
      startColabPolling();
    } else {
      stopColabPolling();
      stopColabOwnedBestEffort('toggle_off');
    }
    renderColabBar();
  };
  for (const id of ['colab-max-profile', 'colab-idle-min', 'colab-daily-cap', 'colab-session-cap']) {
    $(id).onchange = () => { if (dir) savePrefs(dir.name); };
  }
  $('colab-start').onclick = async () => {
    const opId = beginColabOp('colab_start');
    try {
      const profile = $('colab-profile').value || 't4';
      const res = await hostRequest('colabStart', {
        profile,
        progress: true,
        ...getColabSettings(),
        colabEnabled: true,
        userApproved: true,
        maxProfile: $('colab-max-profile').value || gset.colabMaxProfile,
        folder: dir?.name || '',
        cwd: $('exec-root').value.trim() || undefined
      }, { timeoutMs: colabStartTimeoutMs(), onEvent: ev => updateColabOpProgress(opId, ev) });
      if (!res?.reused) clearColabSyncState();
      say(res.reused ? `Reusing Colab session ${res.session}.` : `Started Colab session ${res.session} (${res.profile}).`, 'ok');
    } catch (e) {
      say(`Colab start failed: ${e.message}`, 'error');
    } finally {
      endColabOp(opId);
      await refreshColabStatus({ silent: true });
    }
  };
  $('colab-sync').onclick = async () => {
    const opId = beginColabOp('colab_sync');
    try {
      const res = await hostRequest('colabSync', {
        colabEnabled: true,
        folder: dir?.name || '',
        cwd: $('exec-root').value.trim() || undefined
      }, { timeoutMs: COLAB_SYNC_TIMEOUT_MS });
      markColabSynced(res?.session);
      say(`Synced repo to ${res.session} (${Math.round((res.sizeBytes || 0) / 1024)} KB).`, 'ok');
    } catch (e) {
      say(`Colab sync failed: ${e.message}`, 'error');
    } finally {
      endColabOp(opId);
      await refreshColabStatus({ silent: true });
    }
  };
  $('colab-stop').onclick = async () => {
    const opId = beginColabOp('colab_stop');
    try {
      const res = await hostRequest('colabStop', { ownedAll: true, force: true, reason: 'manual_stop' }, { timeoutMs: 40_000 });
      clearColabSyncState();
      say(res.stopped?.length ? `Stopped Colab session(s): ${res.stopped.join(', ')}.` : 'No owned Colab sessions running.', 'ok');
    } catch (e) {
      say(`Colab stop failed: ${e.message}`, 'error');
    } finally {
      endColabOp(opId);
      await refreshColabStatus({ silent: true });
    }
  };
  $('colab-stop-all').onclick = async () => {
    if (!confirm('Stop ALL active Colab sessions (including any started outside prompt-fs)?')) return;
    const opId = beginColabOp('colab_stop');
    try {
      await hostRequest('colabStop', { all: true, force: true, reason: 'manual_stop_all' }, { timeoutMs: 40_000 });
      clearColabSyncState();
      say('Stopped all active Colab sessions.', 'ok');
    } catch (e) {
      say(`Colab stop-all failed: ${e.message}`, 'error');
    } finally {
      endColabOp(opId);
      await refreshColabStatus({ silent: true });
    }
  };
  $('auto-threshold').onchange = () => {
    const val = Number($('auto-threshold').value);
    if (store && Number.isFinite(val) && val > 0) store.set({ 'prefs:auto-threshold': val }).catch(() => {});
  };
  $('auto-recover-delay').onchange = () => {
    const val = Number($('auto-recover-delay').value);
    if (store && Number.isFinite(val) && val >= 2) store.set({ 'prefs:auto-recover-delay': val }).catch(() => {});
  };
  async function pxpipeExport(files) {
    const startedAt = nowMs();
    const model = $('pxpipe-model').value.trim();
    // Prefer zero-server Native Messaging host when installed; fall back to HTTP bridge.
    if (typeof chrome?.runtime?.connectNative === 'function' && hostInstalled !== false) {
      const pageBuckets = [];
      try {
        const data = await hostRequest('export', { files: files.map(f => ({ path: f.path, content: f.content })), ...(model ? { model } : {}) }, {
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
        const ms = nowMs() - startedAt;
        diagLog.recordPerf('pxpipe.export', ms, true);
        diagLog.info('pxpipe.export', { transport: 'native', files: files.length, pages: pages.length, model: data.stats?.model || model || 'default', percentSaved: data.stats?.percentSaved ?? 0 }, ms);
        return { ok: true, pages, factsheet: data.factsheet || '', stats: data.stats || {} };
      } catch (e) {
        diagLog.warn('pxpipe.native_fallback', { error: e.message || String(e) });
        if (!e.notInstalled && !/pxpipe/i.test(e.message)) throw e;
      }
    }
    let res;
    try {
      res = await fetch(PXPIPE_BRIDGE_URL + '/export', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ files: files.map(f => ({ path: f.path, content: f.content })), ...(model ? { model } : {}) })
      });
    } catch {
      diagLog.recordPerf('pxpipe.export', nowMs() - startedAt, false);
      throw Error('pxpipe bridge is not running. Start it with "npm run pxpipe-bridge" (or install the Native host via scripts/install-host.bat).');
    }
    let data = null;
    try { data = await res.json(); } catch {}
    const ms = nowMs() - startedAt;
    if (!res.ok || !data?.ok) {
      diagLog.recordPerf('pxpipe.export', ms, false);
      diagLog.error('pxpipe.export_failed', { transport: 'http', status: res.status, error: data?.error || '' }, ms);
      throw Error('pxpipe export failed: ' + (data?.error || `HTTP ${res.status}`));
    }
    diagLog.recordPerf('pxpipe.export', ms, true);
    diagLog.info('pxpipe.export', { transport: 'http', files: files.length, pages: data.pages?.length || 0, model: data.stats?.model || model || 'default', percentSaved: data.stats?.percentSaved ?? 0 }, ms);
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
    const dirtyFiles = (gitAutoState?.isRepo && Array.isArray(gitAutoState.dirtyFiles) && gitAutoState.dirtyFiles.length)
      ? gitAutoState.dirtyFiles
      : (Array.isArray(gitAutoState?.dirtyAtStart) ? gitAutoState.dirtyAtStart : []);
    const rawPrompt = buildContext({
      folder: dir.name,
      files: chosen,
      tree,
      execEnabled: $('opt-exec').checked,
      ragEnabled: $('opt-rag').checked,
      dirtyFiles
    });
    const prompt = withColabGuidance(rawPrompt, [], { full: true });
    if (bytes(prompt) > LIMIT) throw Error('Context including formatting exceeds 2 MB. Select fewer files.');
    return { chosen, rawPrompt, prompt };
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
    let pingTimer = null;
    try {
      const pingPromise = chrome.tabs.sendMessage(tab.id, { to: 'prompt-fs-agent', type: 'ping' });
      const pong = await Promise.race([
        pingPromise,
        new Promise((_, rej) => { pingTimer = setTimeout(() => rej(Error('ping timeout')), 5000); })
      ]);
      if (pong?.ok) return { scriptInjected: false };
    } catch {} finally {
      if (pingTimer != null) clearTimeout(pingTimer);
    }
    try { await chrome.scripting.executeScript({ target: { tabId: tab.id }, files: [...sites.agentFiles] }); return { scriptInjected: true }; }
    catch (e) { throw /permission|cannot access|must request/i.test(e.message) ? noAccess() : e; }
  }
  async function agentOnTab(tabId, type, payload = {}, knownTab = null, { rpcTimeoutMs = 0 } = {}) {
    const startedAt = nowMs();
    let tab = knownTab;
    if (!tab) {
      if (!tabId) throw Error('Open your AI chat in this window first.');
      try { tab = await chrome.tabs.get(tabId); } catch { tab = null; }
      if (!tab?.id) throw Object.assign(Error('The pinned chat tab was closed.'), { tabGone: true });
    }
    const ensureRes = await ensureAgent(tab);
    const scriptInjected = Boolean(ensureRes?.scriptInjected);
    const ensureAgentMs = Math.round(nowMs() - startedAt);
    const timeoutMs = rpcTimeoutMs > 0 ? rpcTimeoutMs : (type === 'status' || type === 'ping' || type === 'stopGeneration' ? 15_000 : 0);
    const sendStartedAt = nowMs();
    let reply;
    let rpcTimer = null;
    let slowTimer = null;
    if (type !== 'choose') {
      slowTimer = setTimeout(() => {
        diagLog.warn('agent.rpc_slow', { type, tabId: tab.id, ensureAgentMs, scriptInjected }, Math.round(nowMs() - sendStartedAt));
      }, 10_000);
    }
    try {
      const sendPromise = chrome.tabs.sendMessage(tab.id, { to: 'prompt-fs-agent', type, ...payload });
      reply = timeoutMs > 0
        ? await Promise.race([
            sendPromise,
            new Promise((_, rej) => {
              rpcTimer = setTimeout(() => rej(Object.assign(Error('The chat tab did not answer in time (possible hung tab).'), { rpcTimeout: true })), timeoutMs);
            })
          ])
        : await sendPromise;
    } catch (e) {
      const msg = e?.message || '';
      const sendMessageMs = Math.round(nowMs() - sendStartedAt);
      const ms = nowMs() - startedAt;
      diagLog.recordPerf('agent.' + type, ms, false);
      diagLog.warn('agent.rpc_error', { type, tabId: tab.id, error: msg, ensureAgentMs, sendMessageMs, scriptInjected, rpcTimeout: Boolean(e?.rpcTimeout) }, ms);
      if (/length|exceeded|too large|memory/i.test(msg)) throw Error('Attachment payload exceeded Chrome IPC limit: ' + msg);
      throw Object.assign(Error(e?.rpcTimeout ? msg : 'The chat tab did not answer. Reload it, then try again.'), {
        recoverableTabError: true,
        rpcTimeout: Boolean(e?.rpcTimeout)
      });
    } finally {
      if (rpcTimer != null) clearTimeout(rpcTimer);
      if (slowTimer != null) clearTimeout(slowTimer);
    }
    const sendMessageMs = Math.round(nowMs() - sendStartedAt);
    const ms = nowMs() - startedAt;
    if (reply?.error) {
      diagLog.recordPerf('agent.' + type, ms, false);
      diagLog.warn('agent.rpc_error', {
        type, tabId: tab.id, error: reply.error, ensureAgentMs, sendMessageMs, scriptInjected,
        ...(reply.sendDiag ? { sendDiag: reply.sendDiag } : {})
      }, ms);
      if (type === 'fill' && payload.autoSend && reply.sendFailed === true) return reply;
      throw Error(reply.error);
    }
    diagLog.recordPerf('agent.' + type, ms, true);
    if (type !== 'status' || ms > 800) {
      diagLog.info('agent.rpc', { type, tabId: tab.id, hasError: Boolean(reply?.replyError), reqs: reply?.requests?.length || 0, execs: reply?.execRequests?.length || 0 }, ms);
    } else {
      diagLog.debug('agent.status', { tabId: tab.id, generating: Boolean(reply?.generating), hasReply: Boolean(reply?.hasReply) }, ms);
    }
    return reply;
  }
  async function agent(type, payload = {}) {
    const tab = await chatTab();
    return agentOnTab(tab?.id, type, payload, tab);
  }
  function fillPayload(rawPrompt, prompt = withColabGuidance(rawPrompt)) {
    return rawPrompt === prompt ? { prompt } : { prompt, rawPromptLength: rawPrompt.length };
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
    if (granted) {
      for (const s of sessions.values()) {
        if (isActiveState(s.state) && s.waitingForTabAccess && !s.inFlight) scheduleAutoPoll(s, s.runId, 50);
      }
    }
    updateChatState();
  };
  if (globalThis.chrome?.windows?.getCurrent) {
    chrome.windows.getCurrent().then(w => { myWindowId = w?.id ?? null; }).catch(() => {});
  }
  let tabActivateSeq = 0;
  if (globalThis.chrome?.tabs?.onActivated) {
    chrome.tabs.onActivated.addListener(info => {
      if (pinnedTab) return;
      if (myWindowId != null && info?.windowId != null && info.windowId !== myWindowId) return;
      const seq = ++tabActivateSeq;
      updateChatState();
      if (info?.tabId == null) return;
      // Only follow tabs that are a running session or a supported chat. Switching to an
      // unrelated tab must not re-point the panel (that unchecked Auto and lost the session).
      const existing = sessions.get(info.tabId);
      if (existing) {
        syncPanelToTab(info.tabId);
        if (isActiveState(existing.state) && !existing.inFlight) {
          scheduleAutoPoll(existing, existing.runId, 50);
        }
        return;
      }
      chrome.tabs.get(info.tabId).then(t => {
        if (seq !== tabActivateSeq) return;
        if (t?.url && sites.isSupported(t.url)) syncPanelToTab(info.tabId);
      }).catch(() => {});
      void loadSavedHandoff(dir?.name || undefined);
    });
    chrome.tabs.onUpdated.addListener((id, change) => {
      if (change.url || change.status === 'complete') updateChatState();
      const s = sessions.get(id);
      if (s && isActiveState(s.state)) {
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
      void loadSavedHandoff(dir?.name || undefined);
      for (const s of sessions.values()) {
        if (isActiveState(s.state) && !s.inFlight) {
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
      const rawPrompt = buildPxpipeContext({
        folder: dir.name,
        filePaths: chosen.map(f => f.path),
        tree,
        factsheet: exported.factsheet || '',
        pageCount: exported.pages?.length || 0,
        factsheetDropped: exported.stats?.factsheetDropped || 0
      });
      const payload = fillPayload(rawPrompt, withColabGuidance(rawPrompt, [], { full: true }));
      if (bytes(payload.prompt) > LIMIT) throw Error('Context header exceeds 2 MB. Select fewer files or disable folder tree.');
      const pages = exported.pages || [];
      const MAX_IPC_CHUNK_BYTES = 8 * 1024 * 1024;
      const totalB64 = pages.reduce((sum, p) => sum + (p.base64?.length || 0), 0);
      if (totalB64 <= MAX_IPC_CHUNK_BYTES) {
        await agent('fill', { ...payload, images: pages });
      } else {
        await agent('fill', payload);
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
    const { chosen, rawPrompt, prompt } = await prepareContext();
    const result = await agent('fill', fillPayload(rawPrompt, prompt));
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
              ...fillPayload(`Please resend FILE: ${f.path} with exact SEARCH/REPLACE blocks matching the current file (or the complete file).`),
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


  // ---- Colab sandbox bar & polling helpers ----------------------------------
  function getColabSettings() {
    return {
      colabEnabled: $('opt-colab')?.checked ?? false,
      maxProfile: $('colab-max-profile')?.value || 't4',
      idleMin: getColabIdleMin(),
      dailyCap: Number($('colab-daily-cap')?.value) || 15,
      perSessionCap: Number($('colab-session-cap')?.value) || 5,
      minBalance: gset.colabMinBalance,
      minAttempts: gset.colabMinAttempts,
      attemptMs: gset.colabAttemptSec * 1000,
      startBudgetMs: gset.colabBudgetMin * 60_000
    };
  }
  function withColabGuidance(prompt, results = [], { full = false } = {}) {
    if (!colabWorkspaceEnabled()) return prompt;
    const statusAge = colabStatusAt == null ? Infinity : Date.now() - colabStatusAt;
    const fresh = statusAge >= 0 && statusAge <= COLAB_STATUS_MAX_AGE_MS;
    const owned = fresh ? colabState.sessions.filter(s => s.owned === true) : [];
    const activeOwned = owned.find(s => /^(running|active|ready)$/i.test(s.status || '') && (s.startedAt || s.lastExecAt));
    const running = Boolean(activeOwned);
    const transitional = fresh && owned.length > 0 && !running;
    const transitionalRaw = String(owned[0]?.status || '').toLowerCase();
    const transitionalLabel = /^(starting|stopping|busy|initializing|pending|restarting)$/.test(transitionalRaw) ? transitionalRaw : 'transitional';
    const observedAt = fresh ? new Date(colabStatusAt).toISOString() : '';
    const profileRaw = String(activeOwned?.profile || '').toLowerCase();
    const profileLabel = COLAB_PROFILE_LIST.includes(profileRaw) ? profileRaw : 'runtime';
    const max = COLAB_PROFILE_LIST.includes($('colab-max-profile').value) ? $('colab-max-profile').value : 't4';
    const allowedProfiles = COLAB_PROFILE_LIST.slice(0, COLAB_PROFILE_LIST.indexOf(max) + 1);
    const failures = results.filter(item => {
      const res = item.result || item;
      return item.target === 'colab' && (res.hostError || res.exitCode != null && res.exitCode !== 0 || res.timedOut || res.killed);
    });
    const failedStart = failures.find(item => item.kind === 'colab_start');
    const fallback = gset.colabFallbackProfile;
    const suggestFallback = failedStart && allowedProfiles.includes(fallback) &&
      COLAB_PROFILE_LIST.indexOf(fallback) < COLAB_PROFILE_LIST.indexOf(failedStart.code);
    const activeSessionName = String(activeOwned?.name || '');
    const syncMatchesTarget = colabLastSyncAt != null &&
      colabSyncedFolder === (dir?.name || '') &&
      Boolean(colabSyncedSession && activeSessionName && colabSyncedSession === activeSessionName);
    const syncNote = !syncMatchesTarget
      ? 'not synced yet — run COLAB_SYNC before remote repo jobs'
      : colabDirtySinceSync
      ? 'local edits since last sync — run COLAB_SYNC before remote repo jobs'
      : '/content/work synced';
    const includeFull = full || failures.length > 0;
    if (!includeFull) {
      const line = running
        ? `${COLAB_GUIDANCE_HEADER} running (${profileLabel}; ${syncNote}).`
        : transitional
        ? `${COLAB_GUIDANCE_HEADER} owned runtime transitional (${transitionalLabel}; max ${max}). Wait until running or stopped before remote runs.`
        : fresh && !owned.length
        ? `${COLAB_GUIDANCE_HEADER} none (max ${max}). Keep quick checks local; for GPU/heavy compute use COLAB_START: <profile>, COLAB_SYNC, then RUN_CMD@colab:/RUN_CODE@colab: python.`
        : `${COLAB_GUIDANCE_HEADER} status unverified (max ${max}). Do not assume a runtime is active; start/check before remote runs.`;
      return `${prompt}\n\n${line}`;
    }
    const statusLine = running
      ? `Status: running (${profileLabel}; ${syncNote}) @ ${observedAt}.`
      : transitional
      ? `Status: owned runtime transitional (${transitionalLabel}) @ ${observedAt}. Wait until running or stopped before relying on remote state.`
      : fresh && !owned.length
      ? `Status: none @ ${observedAt}.`
      : 'Status: unverified. Do not assume a runtime is active; start or verify before relying on remote state.';
    return [
      prompt,
      '',
      COLAB_GUIDANCE_HEADER,
      statusLine,
      `Auto-start profiles: ${allowedProfiles.join(', ')} (higher profiles need manual approval). Keep quick edits, grep, git, and fast tests local; use Colab for GPU, heavy compute, or large deps.`,
      'Order: `COLAB_START: <profile>` (wait for success), then `COLAB_SYNC` to update `/content/work` when local files changed or not yet synced (wait for success), then `RUN_CMD@colab: <cmd>` or a fenced block with `RUN_CODE@colab: python` on the first line inside the fence.',
      ...(failures.length ? ['Resolve the reported error before retrying. A failed or skipped step does not prove a result.'] : []),
      ...(failedStart ? [suggestFallback
        ? `If capacity was the problem and ${fallback} fits the task, request \`COLAB_START: ${fallback}\` in a new reply.`
        : 'If capacity was the problem, try a lower permitted profile or ask the operator to confirm availability.'] : [])
    ].join('\n');
  }
  function colabWorkspaceEnabled() {
    return dir && !needsReconnect && $('opt-colab').checked;
  }
  function markColabSynced(sessionName = '') {
    colabLastSyncAt = Date.now();
    colabDirtySinceSync = false;
    colabSyncedFolder = dir?.name || '';
    colabSyncedSession = String(sessionName || '');
  }
  function clearColabSyncState() {
    colabLastSyncAt = null;
    colabDirtySinceSync = false;
    colabSyncedFolder = '';
    colabSyncedSession = '';
  }
  function markColabLocalDirty() {
    if (colabLastSyncAt != null && colabSyncedFolder === (dir?.name || '')) colabDirtySinceSync = true;
  }
  function isLikelyReadOnlyLocalExec(item) {
    if (item?.kind !== 'cmd') return false;
    const cmd = String(item.code || '').trim();
    if (!cmd || /(?:>>?|\||;|&&|\|\||\r|\n|\$\(|`)/.test(cmd)) return false;
    // Block arbitrary command execution / file-output flags on inspection commands.
    if (/--pre(?:-glob)?(?:=|\s)|--open-files-in-pager(?:=|\s|$)|--ext-diff\b|(?:^|\s)-O(?:\S|\s|$)/i.test(cmd)) return false;
    if (/^git\s+(?:diff|log|show)\b/i.test(cmd) && /(?:^|\s)(?:--out(?:p(?:u(?:t)?)?)?(?:=|\s)|-o(?:\s|$))/i.test(cmd)) return false;
    if (/^git\s+branch\b/i.test(cmd)) {
      return /^git\s+branch(?:\s+(?:--show-current|--list|-l|-a|-r|-v|-vv|--all|--remotes|--verbose))*$/i.test(cmd);
    }
    return /^(?:git\s+(?:status|log|diff|show|grep|rev-parse|ls-files)\b|(?:ls|dir|pwd|whoami|echo|cat|type|head|tail|wc|rg|grep|findstr|which|where)\b)/i.test(cmd);
  }
  function invalidateColabStatus() {
    colabStatusAt = null;
    colabStatusRevision++;
    clearColabSyncState();
  }
  function failedColabResult(summary) {
    return { hostError: true, exitCode: 'unavailable', durationMs: 0, stdout: '', stderr: summary };
  }
  function formatColabStartResult(r, profile) {
    const label = r?.profile || profile;
    const lines = [`${r?.reused ? 'Reusing' : 'Started'} an owned Colab runtime (${label}).`];
    const log = String(r?.log || '').trim();
    if (log) lines.push(log);
    return lines.join('\n');
  }
  function formatPanelExecBatch(results) {
    const prompt = buildExecBatchResultPrompt(results);
    return results.some(result => result.hostError)
      ? prompt.replace(/^EXEC_RESULTS \((\d+) items executed sequentially\):/, 'EXEC_RESULTS ($1 batch items):')
      : prompt;
  }
  function colabExecTimeoutSec() {
    const m = Math.max(5, Math.min(2880, Math.round(Number(gset.colabExecTimeoutMin) || 1440)));
    return m * 60;
  }
  function colabExecStallSec() {
    const m = Math.max(1, Math.min(240, Math.round(Number(gset.colabStallMin) || 30)));
    return m * 60;
  }
  function colabExecRpcTimeoutMs() {
    return colabExecTimeoutSec() * 1000 + 120_000;
  }
  function syncColabActiveState() {
    const entries = [...colabActiveOps.values()];
    colabBusy = entries.length > 0;
    const latest = entries.length ? entries[entries.length - 1] : null;
    const withProgress = [...entries].reverse().find(e => e.progress);
    colabAction = latest?.action || '';
    colabProgress = withProgress?.progress || null;
    renderColabBar();
  }
  function beginColabOp(action, initialProgress = null) {
    const opId = ++colabOpSeq;
    colabActiveOps.set(opId, { action, progress: initialProgress });
    syncColabActiveState();
    return opId;
  }
  function setColabOpAction(opId, action, progress = undefined) {
    const entry = colabActiveOps.get(opId);
    if (!entry) return;
    entry.action = action;
    if (progress !== undefined) entry.progress = progress;
    syncColabActiveState();
  }
  function updateColabOpProgress(opId, ev) {
    if (!ev || ev.event !== 'colabProgress') return;
    const entry = colabActiveOps.get(opId);
    if (!entry) return;
    entry.progress = { ...(entry.progress || {}), ...ev };
    syncColabActiveState();
  }
  function endColabOp(opId) {
    colabActiveOps.delete(opId);
    syncColabActiveState();
  }
  function makeColabExecProgress(code) {
    const firstLine = String(code || '').split(/\r?\n/)[0]?.slice(0, 80) || '';
    return {
      event: 'colabProgress',
      phase: 'exec',
      indeterminate: true,
      pct: null,
      state: 'running',
      message: 'Running on Colab…',
      detail: firstLine ? `Starting: ${firstLine}` : ''
    };
  }
  function summarizeColabFailure(kind, error) {
    const detail = error?.message || String(error);
    const reply = error?.reply;
    const isExecKind = kind !== 'colab_start' && kind !== 'colab_sync' && kind !== 'colab_stop';
    if (isExecKind && reply && typeof reply === 'object' && (reply.guardBlocked || reply.timedOut || reply.stalled || typeof reply.stdout === 'string')) {
      const stopNote = [
        detail,
        reply.autoStopped === true ? 'Runtime was auto-stopped to prevent further compute charges.'
          : reply.autoStopped === false ? 'Warning: automatic runtime stop did not confirm; verify Colab bar.' : ''
      ].filter(Boolean).join('\n');
      const replyErr = String(reply.stderr || '').trim();
      const stderr = replyErr && !replyErr.includes(detail) ? `${replyErr}\n\n${stopNote}` : (stopNote || replyErr);
      diagLog.warn('colab.operation_failed', {
        kind,
        error: detail,
        guardBlocked: Boolean(reply.guardBlocked),
        stalled: Boolean(reply.stalled),
        timedOut: Boolean(reply.timedOut),
        autoStopped: reply.autoStopped ?? null
      });
      return {
        hostError: false,
        guardStopped: Boolean(reply.guardBlocked || reply.stalled || reply.timedOut),
        autoStopped: reply.autoStopped,
        stalled: Boolean(reply.stalled),
        timedOut: Boolean(reply.timedOut),
        killed: Boolean(reply.killed || (reply.stalled && !reply.timedOut)),
        session: reply.session || '',
        exitCode: reply.exitCode != null ? reply.exitCode : -1,
        durationMs: Number(reply.durationMs ?? reply.ms) || 0,
        cwd: reply.cwd || '/content/work',
        stdout: String(reply.stdout || ''),
        stderr,
        truncated: Boolean(reply.truncated)
      };
    }
    const operation = kind === 'colab_start' ? 'Colab start'
      : kind === 'colab_sync' ? 'Colab sync'
      : kind === 'colab_stop' ? 'Colab stop' : 'Colab execution request';
    const reason = /Unsupported RUN_CODE@colab language/i.test(detail) ? detail
      : /Colab.*guard|\bCU cap\b|minimum threshold/i.test(detail) ? 'A runtime guard or limit blocked the request.'
      : /no owned Colab session|not tracked as running/i.test(detail) ? 'No usable owned runtime was found.'
      : /busy|already running|session is stopping/i.test(detail) ? 'The runtime was busy or stopping.'
      : /timed out|timeout/i.test(detail) ? 'The operation timed out.'
      : /upload failed/i.test(detail) ? 'The workspace upload failed.'
      : /unzip failed/i.test(detail) ? 'Workspace extraction failed.'
      : /not a git repository/i.test(detail) ? 'The linked workspace must be a Git repository.'
      : /unavailable|resource.exhausted|capacity/i.test(detail) && kind === 'colab_start' ? 'The requested capacity could not be confirmed.'
      : '';
    diagLog.warn('colab.operation_failed', { kind, error: detail });
    return failedColabResult(`${operation} failed. ${reason ? reason + ' ' : ''}Ask the operator to check the extension diagnostics before retrying.`);
  }
  function renderColabProgress() {
    const visible = Boolean(colabProgress && colabBusy);
    colabProgressEl.hidden = !visible;
    if (!visible) return;
    const p = colabProgress;
    const pct = Math.max(0, Math.min(100, Number(p.pct) || 0));
    const indeterminate = Boolean(p.indeterminate);
    const label = p.phase === 'exec' || colabAction === 'colab_exec' ? 'Colab exec'
      : colabAction === 'colab_sync' ? 'Colab sync'
      : colabAction === 'colab_stop' ? 'Colab stop'
      : 'Colab start';
    colabProgressLabelEl.textContent = label;
    colabProgressFillEl.style.width = indeterminate ? '100%' : pct + '%';
    colabProgressFillEl.setAttribute('data-indeterminate', indeterminate ? 'true' : 'false');
    colabProgressFillEl.setAttribute('data-state', p.state || 'running');
    const parts = [];
    if (Number(p.step) > 0 && Number(p.totalSteps) > 0) parts.push(`Step ${p.step}/${p.totalSteps}`);
    if (p.attempt && p.minAttempts) parts.push(`attempt ${p.attempt}/${p.minAttempts}`);
    parts.push(indeterminate ? 'running' : `${Math.round(pct)}%`);
    colabProgressTextEl.textContent = parts.join(' · ');
    colabProgressMsgEl.textContent = p.message || (label === 'Colab exec' ? 'Running on Colab…' : 'Starting Colab runtime…');
    colabProgressDetailEl.textContent = p.detail || '';
    colabProgressDetailEl.hidden = !p.detail;
  }
  function renderColabBar() {
    const enabled = $('opt-colab')?.checked ?? false;
    const owned = (colabState?.sessions || []).filter(s => s.owned);
    const show = enabled || owned.length > 0 || colabBusy;
    colabBarEl.hidden = !show;
    renderColabProgress();
    if (!show) return;
    let state = 'red';
    let text = 'Colab: no session';
    if (colabBusy) {
      state = 'yellow';
      text = colabAction === 'colab_start' ? 'Colab: starting…'
        : colabAction === 'colab_sync' ? 'Colab: syncing…'
        : colabAction === 'colab_stop' ? 'Colab: stopping…'
        : colabAction === 'colab_exec' ? 'Colab: running…'
        : 'Colab: working…';
    } else if (!colabState) {
      state = 'gray';
      text = 'Colab: checking…';
    } else if (!colabState.installed) {
      state = 'gray';
      text = 'Colab: CLI missing';
    } else if (!colabState.signedIn) {
      state = 'gray';
      text = 'Colab: not signed in';
    } else if (owned.length > 0) {
      state = 'green';
      const s = owned[0];
      const upMin = s.startedAt ? Math.max(0, Math.floor((Date.now() - Date.parse(s.startedAt)) / 60_000)) : 0;
      const rate = colabState.usage?.ratePerHr ?? 0;
      const spent = Number(s.sessionSpent || 0).toFixed(2);
      text = `Colab: ${s.profile || 'runtime'} · ${upMin}m · ${rate.toFixed(2)}/hr · ${spent} CU`;
    } else {
      state = 'red';
      const bal = colabState.usage?.balance;
      text = bal != null ? `Colab: idle (${bal.toFixed(1)} CU)` : 'Colab: idle';
    }
    colabDotEl.setAttribute('data-state', state);
    colabInfoTextEl.textContent = text;
    const stopping = [...colabActiveOps.values()].some(op => op.action === 'colab_stop');
    const canInterrupt = [...colabActiveOps.values()].some(op => op.action === 'colab_exec' || op.action === 'colab_sync');
    $('colab-sync').disabled = colabBusy || !owned.length;
    $('colab-stop').disabled = stopping || (!owned.length && !canInterrupt);
    $('colab-start').disabled = colabBusy || !colabState?.installed || !colabState?.signedIn;
  }
  async function refreshColabStatus({ silent = true } = {}) {
    const revision = ++colabStatusRevision;
    const checkedAt = Date.now();
    const checkedFolder = colabWorkspaceEnabled() ? dir : null;
    if (typeof chrome?.runtime?.connectNative !== 'function' || hostInstalled === false) {
      colabStatusAt = null;
      clearColabSyncState();
      colabState = { installed: false, signedIn: false, sessions: [] };
      renderColabBar();
      return null;
    }
    try {
      const res = await hostRequest('colabStatus', {}, { timeoutMs: 25_000, silent });
      hostInstalled = true;
      if (revision !== colabStatusRevision) return res;
      const validSessions = Array.isArray(res.sessions) && res.sessions.every(runtime => typeof runtime?.owned === 'boolean');
      if (validSessions) {
        colabState = res;
        if (!res.sessions.some(s => s.owned === true)) clearColabSyncState();
      }
      colabStatusAt = checkedFolder && checkedFolder === dir && colabWorkspaceEnabled() &&
        !colabOperations && res.ok === true && !res.error && res.installed === true && res.signedIn === true &&
        validSessions && res.usage?.active === res.sessions.length
        ? checkedAt : null;
      renderColabBar();
      return res;
    } catch {
      if (revision === colabStatusRevision) colabStatusAt = null;
      renderColabBar();
      return null;
    }
  }
  function startColabPolling() {
    if (colabPollTimer) return;
    colabPollTimer = setInterval(() => {
      if ($('opt-colab')?.checked || (colabState?.sessions || []).some(s => s.owned)) {
        refreshColabStatus({ silent: true });
      }
    }, COLAB_POLL_MS);
  }
  function stopColabPolling() {
    if (!colabPollTimer) return;
    clearInterval(colabPollTimer);
    colabPollTimer = null;
  }
  function stopColabOwnedBestEffort(reason = 'auto_stop') {
    const hasOwned = (colabState?.sessions || []).some(s => s.owned);
    if (!hasOwned || typeof chrome?.runtime?.connectNative !== 'function' || hostInstalled === false) return;
    hostRequest('colabStop', { ownedAll: true, reason }, { timeoutMs: 30_000, silent: true })
      .then(() => { clearColabSyncState(); return refreshColabStatus({ silent: true }); })
      .catch(() => {});
  }

  // ---- Git auto-branch & auto-apply helpers ---------------------------------
  function renderGitAutoBar() {
    const show = Boolean(gitAutoState?.isRepo && gitAutoState?.isAutoBranch);
    gitAutoBarEl.hidden = !show;
    if (!show) return;
    const commits = Number(gitAutoState.autoCommitCount || 0);
    const base = gitAutoState.baseBranch ? ` · from ${gitAutoState.baseBranch}` : '';
    const dirty = gitAutoState.dirtyAtStartCount ? ` · ${gitAutoState.dirtyAtStartCount} pre-dirty` : '';
    gitAutoInfoEl.textContent = `${gitAutoState.branch} · ${commits} commit${commits === 1 ? '' : 's'}${base}${dirty}`;
    const hasBase = Boolean(gitAutoState.baseBranch);
    $('git-merge-branch').disabled = !hasBase;
    $('git-discard-branch').disabled = !hasBase;
  }
  async function refreshGitAutoInfo({ silent = false } = {}) {
    if (!dir) { gitAutoState = null; renderGitAutoBar(); return null; }
    try {
      const info = await hostRequest('gitInfo', { folder: dir.name, cwd: $('exec-root').value.trim() || undefined }, { timeoutMs: 12_000, silent });
      hostInstalled = true;
      gitAutoState = info;
      renderGitAutoBar();
      return info;
    } catch {
      if (!silent) { gitAutoState = null; renderGitAutoBar(); }
      return null;
    }
  }
  async function ensureGitAutoBranch() {
    if (!dir) throw Error('Link a folder first.');
    const info = await hostRequest('gitStartAutoBranch', { folder: dir.name, cwd: $('exec-root').value.trim() || undefined }, { timeoutMs: 20_000 });
    hostInstalled = true;
    gitAutoState = info;
    renderGitAutoBar();
    return info;
  }
  function isAutoApplyBlockedPath(relPath) {
    const norm = String(relPath || '').replace(/\\/g, '/').replace(/^\.\//, '').toLowerCase();
    return !norm || norm === '.git' || norm.startsWith('.git/') || norm === '.github/workflows' || norm.startsWith('.github/workflows/') || sensitive.test(norm);
  }
  async function autoApplyReplyFiles(session, tabId, st) {
    if (!$('opt-auto-apply').checked || !st?.files?.length || !dir || needsReconnect) return null;
    let info = gitAutoState;
    if (!info?.isRepo || !info?.isAutoBranch) {
      try { info = await ensureGitAutoBranch(); }
      catch (e) { return { paused: true, error: e.message || String(e) }; }
    }
    const dirtyAtStart = Array.isArray(info?.dirtyAtStart) ? info.dirtyAtStart : [];
    const dirtyAtStartSet = new Set(dirtyAtStart.map(p => pathKey(p)));
    const applied = [], failed = [], skipped = [], unchanged = [];
    for (const f of st.files) {
      if (isAutoApplyBlockedPath(f.path)) {
        skipped.push({ path: f.path, reason: 'Blocked protected or sensitive path during auto-apply' });
        continue;
      }
      if (f.delete) {
        skipped.push({ path: f.path, reason: 'DELETE skipped during auto-apply (review manually)' });
        continue;
      }
      let before;
      try { before = await read(f.path); }
      catch (e) { failed.push({ path: f.path, reason: e.message || String(e) }); continue; }
      const key = pathKey(f.path);
      if (baseline.has(key) && baseline.get(key) !== before) {
        skipped.push({ path: f.path, reason: 'File changed on disk since you last read it (possibly by another agent) — call READ_FILE first' });
        continue;
      }
      const isEdit = isEditScript(f.content);
      if (!isEdit && before !== null && !baseline.has(key) && dirtyAtStartSet.has(key)) {
        skipped.push({ path: f.path, reason: 'File has pre-existing uncommitted changes — call READ_FILE first before rewriting it' });
        continue;
      }
      let content = f.content;
      if (isEdit) {
        try {
          content = applyEdits(before, f.content);
          if (bytes(content) > FILE_LIMIT) throw Error('the edited file would exceed 500 KB');
        } catch (e) {
          const hint = dirtyAtStartSet.has(key) ? ' (file has pre-existing uncommitted changes — call READ_FILE first)' : '';
          failed.push({ path: f.path, reason: (e.message || String(e)) + hint });
          continue;
        }
      } else if (bytes(content) > FILE_LIMIT) {
        failed.push({ path: f.path, reason: 'file exceeds 500 KB limit' });
        continue;
      }
      if (content === before) { unchanged.push(f.path); continue; }
      try {
        await write(f.path, content);
        if (await read(f.path) !== content) throw Error('Write verification failed');
        baseline.set(key, content);
        session.sentFiles.set(key, f.path);
        const listed = inventoryByKey.get(key);
        if (listed) {
          listed.content = content;
          listed.tokens = estimateTokens(content);
          if (listed.statEl) listed.statEl.textContent = formatTokens(listed.tokens);
          if (listed.check) listed.check.checked = true;
        }
        applied.push(f.path);
      } catch (e) {
        if (before !== null) { try { await write(f.path, before); } catch {} }
        failed.push({ path: f.path, reason: e.message || String(e) });
      }
    }
    let commitSha = '';
    let commitWarning = '';
    if (applied.length > 0) {
      markColabLocalDirty();
      session.autoApplyFailures = 0;
      await saveSession();
      const summary = applied.slice(0, 4).join(', ') + (applied.length > 4 ? ` +${applied.length - 4}` : '');
      try {
        const cres = await hostRequest('gitCommitApplied', {
          folder: dir.name,
          cwd: $('exec-root').value.trim() || undefined,
          files: applied,
          message: `prompt-fs turn ${session.rounds + 1}: ${summary}`
        }, { timeoutMs: 25_000 });
        if (cres?.committed) {
          commitSha = cres.shortSha || '';
          if (gitAutoState?.isAutoBranch) {
            gitAutoState = { ...gitAutoState, autoCommitCount: (Number(gitAutoState.autoCommitCount) || 0) + 1 };
            renderGitAutoBar();
          }
        } else if (cres?.warning) {
          commitWarning = cres.warning;
        } else if (cres?.skippedIgnored?.length) {
          commitWarning = `Skipped gitignored file(s) from commit: ${cres.skippedIgnored.join(', ')}`;
        }
      } catch (e) {
        commitWarning = e.message || String(e);
      }
      diagLog.info('files.auto_apply', { tabId, branch: info.branch, commit: commitSha, applied: applied.length, failed: failed.length, skipped: skipped.length, unchanged: unchanged.length });
    } else if (failed.length > 0) {
      session.autoApplyFailures = (session.autoApplyFailures || 0) + 1;
      diagLog.warn('files.auto_apply_failed', { tabId, branch: info.branch, failed: failed.length, consecutive: session.autoApplyFailures });
    }
    const showDirty = !session.announcedDirtyFiles && dirtyAtStart.length > 0;
    if (showDirty) session.announcedDirtyFiles = true;
    const feedbackPrompt = buildAutoApplyResultPrompt({
      branch: info.branch || '',
      commitSha,
      applied,
      failed,
      skipped,
      commitWarning,
      dirtyAtStart: showDirty ? dirtyAtStart : []
    });
    return {
      applied,
      failed,
      skipped,
      unchanged,
      commitSha,
      commitWarning,
      feedbackPrompt,
      stopTooManyFailures: session.autoApplyFailures >= MAX_AUTO_APPLY_FAILURES
    };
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
    const { files, replyId, requests: asked = [], dirRequests: askedDirs = [], ragRequests: askedRagsRaw = [], execRequests: askedExecRaw = [] } = await agent('latest', { inventoryPaths: cachedInventoryPaths });
    const askedRags = $('opt-rag').checked ? askedRagsRaw : [];
    const askedExec = $('opt-exec').checked ? askedExecRaw : [];
    await stageReplyFiles(files, replyId, tab?.id ?? null);
    const totalAsked = asked.length + askedDirs.length + askedRags.length;
    if (totalAsked) await showRequests(asked, null, askedDirs, tab?.id ?? null, askedRags);
    if (askedExec.length) await showExecRequests(askedExec, tab?.id ?? null);
    const count = review.filter(f => f.check.checked).length, conflicts = review.filter(f => f.conflict).length, failed = review.filter(f => f.error).length;
    const askedLabel = (askedDirs.length || askedRags.length)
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
      } catch (e) {
        if (e?.name !== 'NotFoundError') {
          diagLog.warn('dir.gitignore_error', { path: prefix + '.gitignore', error: e.message || String(e) });
        }
      }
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

  async function classifyRequests(asked, askedDirs = [], askedRags = []) {
    const items = [];
    for (const rawQuery of askedRags) {
      const q = String(rawQuery || '').trim();
      if (!q) continue;
      items.push({ kind: 'rag', spec: q, query: q, path: q, state: 'found', note: 'rerank' });
    }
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

  async function showRequests(asked, preclassified = null, askedDirs = [], tabId = null, askedRags = []) {
    clearRequests();
    requestsTabId = tabId;
    const items = preclassified || await classifyRequests(asked, askedDirs, askedRags);
    for (const row of items) {
      const labelText = row.kind === 'rag' ? `RAG_SEARCH: ${row.query}` : row.kind === 'dir' ? `LIST_DIR: ${row.path}` : row.path;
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
    const hasNonFile = checked.some(r => r.kind === 'dir' || r.kind === 'rag');
    const noun = hasNonFile ? 'item' : 'file';
    $('send-requests').textContent = checked.length ? `Send ${checked.length} requested ${noun}${checked.length === 1 ? '' : 's'}` : 'Nothing to send';
    if (typeof execItems !== 'undefined' && execItems.length) updateExecBatchUI();
  }
  async function collectCheckedRequestsBundle() {
    const checkedRows = requests.filter(r => r.check?.checked && !r.check?.disabled);
    if (!checkedRows.length || !dir) return null;
    await permission();
    const chosenFiles = [], chosenDirs = [], chosenRags = [];
    for (const r of checkedRows) {
      if (r.kind === 'rag') {
        try {
          const res = await hostRequest('ragSearch', {
            query: r.query,
            folder: dir?.name || '',
            cwd: $('exec-root').value.trim() || undefined,
            rerank: true,
            top: 12,
            candidates: 80
          }, { timeoutMs: 65_000 });
          hostInstalled = true;
          chosenRags.push({ query: r.query, stdout: res.stdout, durationMs: res.durationMs, truncated: res.truncated });
        } catch (e) {
          chosenRags.push({ query: r.query, error: e.message || String(e) });
        }
        continue;
      }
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
    const totalCount = chosenFiles.length + chosenDirs.length + chosenRags.length;
    if (!totalCount) return null;
    const prompt = buildContext({ folder: dir.name, files: chosenFiles, dirs: chosenDirs, ragResults: chosenRags, followUp: true, execEnabled: $('opt-exec').checked, ragEnabled: $('opt-rag').checked });
    return { prompt, chosenFiles, chosenDirs, chosenRags, totalCount, hasNonFile: chosenDirs.length > 0 || chosenRags.length > 0 };
  }
  async function markRequestsBundleSent(bundle, targetTabId) {
    if (!bundle) return;
    const s = targetTabId != null ? sessions.get(targetTabId) : null;
    for (const f of bundle.chosenFiles) {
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
    clearRequests();
    updateContextLabel();
    await saveSession();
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
    const bundle = await collectCheckedRequestsBundle();
    if (!bundle) throw Error('Tick at least one requested item, or press Skip.');
    const sameExecTab = execTabId == null || targetTabId == null || execTabId === targetTabId;
    const execText = (sameExecTab && !$('exec-pane').hidden && execBatchOutputEl.value.trim()) ? execBatchOutputEl.value.trim() : '';
    const hasExecResults = Boolean(execText);
    const hasUnrunExec = sameExecTab && !$('exec-pane').hidden && execItems.some(it => !it.result);
    const rawPrompt = hasExecResults ? `${bundle.prompt}\n\n${execText}` : bundle.prompt;
    const combinedPrompt = withColabGuidance(rawPrompt, hasExecResults ? execItems : []);
    if (bytes(combinedPrompt) > LIMIT) throw Error('The requested items exceed 2 MB. Untick some of them.');
    const hasSecret = hasExecResults && secret.test(combinedPrompt);
    if (hasSecret && hasExecResults) {
      throw Error('Possible secret detected in combined execution output. Review or redact it before sending.');
    }
    const shouldAutoSend = autoResume && !hasUnrunExec && !hasSecret;
    const payload = { ...fillPayload(rawPrompt, combinedPrompt), autoSend: shouldAutoSend };
    const result = targetTabId != null
      ? await agentOnTab(targetTabId, 'fill', payload)
      : await agent('fill', payload);
    if (result?.already) { say('These items are already in the chat draft. Nothing added.', 'info'); return; }
    if (result?.draftBlocked) throw Error('Chat box already has unsent draft text.');
    if (!result?.ok || (shouldAutoSend && result.sendFailed)) throw Error(result?.error || 'Could not submit requested items.');
    await markRequestsBundleSent(bundle, targetTabId);
    if (hasExecResults && !hasSecret && !hasUnrunExec) clearExecRequests();
    if (shouldAutoSend && targetTabId != null) {
      await startSessionOnTab(targetTabId, { serveFiles: true, recoverErrors: sessions.get(targetTabId)?.recoverErrors || $('auto-recover').checked, preserveCounters: true });
    } else {
      const noun = bundle.hasNonFile ? 'item' : 'file';
      const execSuffix = hasExecResults ? ' + execution output' : (hasUnrunExec ? ' (commands still ready below)' : '');
      say(`Added ${bundle.totalCount} requested ${noun}${bundle.totalCount === 1 ? '' : 's'}${execSuffix} to your chat draft.`, 'ok');
    }
  }
  // ---- RUN_CMD / RUN_CODE execution requests -------------------------------
  function clearExecRequests({ keepSession = false } = {}) {
    if (!keepSession && (execBatchRunning || execItems.some(it => it.running))) {
      if (typeof chrome?.runtime?.connectNative === 'function' && hostInstalled !== false) {
        hostRequest('kill', {}, { timeoutMs: 2000, silent: true }).catch(() => {});
      }
    }
    if (!keepSession && execTabId != null) {
      const s = sessions.get(execTabId);
      if (s) s.execData = null;
    }
    execRenderGen++;
    execBatchAbort = true;
    execBatchRunning = false;
    execItems = [];
    execTabId = null;
    execBatchPrefix = '';
    execBatchSuffix = '';
    $('exec-list').replaceChildren();
    execBatchOutputEl.value = '';
    execBatchOutputEl.hidden = true;
    execBatchSecretEl.hidden = true;
    execBatchSendEl.hidden = true;
    $('exec-pane').hidden = true;
  }
  function updateExecBatchUI() {
    const selected = execItems.filter(it => it.check?.checked);
    const done = execItems.filter(it => it.result);
    const runSelBtn = $('exec-run-selected');
    if (runSelBtn) {
      if (execBatchRunning) {
        runSelBtn.textContent = 'Stop queue';
        runSelBtn.className = 'small';
        runSelBtn.disabled = false;
      } else {
        runSelBtn.textContent = selected.length ? `Run selected (${selected.length})` : 'Run selected';
        runSelBtn.className = 'primary small';
        runSelBtn.disabled = selected.length === 0;
      }
    }
    if (done.length || execBatchPrefix || execBatchSuffix) {
      const execPart = done.length ? formatPanelExecBatch(done.map(it => ({
        kind: it.kind,
        lang: it.lang,
        code: it.code,
        target: it.target || 'local',
        hostError: it.result.hostError,
        exitCode: it.result.exitCode,
        durationMs: it.result.durationMs,
        timedOut: it.result.timedOut,
        killed: it.result.killed,
        cwd: it.result.cwd,
        stdout: it.result.stdout,
        stderr: it.result.stderr,
        truncated: it.result.truncated
      }))) : '';
      const combined = [execBatchPrefix, execPart, execBatchSuffix].filter(Boolean).join('\n\n');
      execBatchOutputEl.value = combined;
      execBatchOutputEl.hidden = false;
      execBatchSecretEl.hidden = !secret.test(combined);
      execBatchSendEl.hidden = false;
      const reqCount = (!$('requests-pane').hidden && (requestsTabId == null || execTabId == null || requestsTabId === execTabId))
        ? requests.filter(r => r.check?.checked && !r.check?.disabled).length
        : 0;
      const baseLabel = done.length === 1 ? 'Send 1 result' : done.length ? `Send ${done.length} results` : 'Send output';
      const reqSuffix = reqCount ? ` + ${reqCount} item${reqCount === 1 ? '' : 's'}` : '';
      $('exec-send-all').textContent = baseLabel + reqSuffix;
      $('exec-send-all-auto').textContent = reqCount ? `Send all (+${reqCount}) & resume` : 'Send all & resume auto';
    } else {
      execBatchOutputEl.value = '';
      execBatchOutputEl.hidden = true;
      execBatchSecretEl.hidden = true;
      execBatchSendEl.hidden = true;
    }
  }
  async function sendExecPrompt(promptText, autoResume, { bundleRequests = true, results = execItems } = {}) {
    if (!promptText) return say('Output is empty.', 'warn');
    try {
      const targetTabId = execTabId ?? requestsTabId ?? viewedTabId;
      // Bundle any checked READ_FILE / LIST_DIR / RAG_SEARCH items from the same reply
      // when sending the batch (not single-card output), so nothing is stranded or falsely marked sent.
      let reqBundle = null;
      const sameReqTab = requestsTabId == null || targetTabId == null || requestsTabId === targetTabId;
      if (bundleRequests && sameReqTab && !$('requests-pane').hidden && requests.some(r => r.check?.checked && !r.check?.disabled)) {
        reqBundle = await collectCheckedRequestsBundle();
      }
      const rawPrompt = reqBundle ? `${reqBundle.prompt}\n\n${promptText}` : promptText;
      const fullPrompt = withColabGuidance(rawPrompt, results);
      if (bytes(fullPrompt) > LIMIT) return say('Combined output + requested files exceeds 2 MB limit. Trim or untick items first.', 'error');
      const hasSecret = secret.test(fullPrompt);
      if (hasSecret && reqBundle) {
        return say('Possible secret detected in combined output + requested files. Review or redact before sending.', 'warn');
      }
      const shouldAutoSend = Boolean(autoResume) && !hasSecret;
      const payload = { ...fillPayload(rawPrompt, fullPrompt), autoSend: shouldAutoSend, appendTaskMarker: false };
      const fillRes = targetTabId != null
        ? await agentOnTab(targetTabId, 'fill', payload)
        : await agent('fill', payload);
      if (fillRes?.already) {
        return say('These items are already in the chat draft. Nothing added.', 'info');
      }
      if (fillRes?.draftBlocked) {
        return say('Chat box already has unsent draft text.', 'warn');
      }
      if (!fillRes?.ok || (shouldAutoSend && fillRes.sendFailed)) {
        return say(fillRes?.error || 'Could not submit execution output.', 'error');
      }
      if (reqBundle && !hasSecret) {
        await markRequestsBundleSent(reqBundle, targetTabId);
        diagLog.info('exec.send_bundled', { tabId: targetTabId, reqCount: reqBundle.totalCount, autoResume: shouldAutoSend });
      }
      const hasUnrun = execItems.some(it => !it.result);
      if (shouldAutoSend && targetTabId != null) {
        if (!hasUnrun) clearExecRequests();
        await startSessionOnTab(targetTabId, { serveFiles: true, recoverErrors: sessions.get(targetTabId)?.recoverErrors || $('auto-recover').checked, preserveCounters: true });
      } else {
        const secretNote = hasSecret ? ' Auto-send blocked: possible secret detected.' : '';
        const bundledNote = reqBundle && !hasSecret;
        say((bundledNote
          ? `Added execution output + ${reqBundle.totalCount} requested item${reqBundle.totalCount === 1 ? '' : 's'} to your chat draft.`
          : 'Added execution output to your chat draft.') + secretNote, hasSecret ? 'warn' : 'ok');
      }
    } catch (e) {
      say(e.message, 'error');
    }
  }
  $('exec-dismiss').onclick = () => clearExecRequests();
  $('exec-select-all').onclick = () => {
    for (const it of execItems) if (it.check) it.check.checked = true;
    updateExecBatchUI();
  };
  $('exec-select-none').onclick = () => {
    for (const it of execItems) if (it.check) it.check.checked = false;
    updateExecBatchUI();
  };
  $('exec-send-all').onclick = () => sendExecPrompt(execBatchOutputEl.value.trim(), false);
  $('exec-send-all-auto').onclick = () => sendExecPrompt(execBatchOutputEl.value.trim(), true);
  execBatchOutputEl.oninput = () => { execBatchSecretEl.hidden = !secret.test(execBatchOutputEl.value); };
  $('exec-save-root').onclick = async () => {
    if (!dir) return say('Link a project folder first.', 'warn');
    const p = $('exec-root').value.trim();
    try {
      const data = await hostRequest('setRoot', { folder: dir.name, path: p });
      hostInstalled = true;
      hostRoots = data.roots || {};
      say(p ? `Saved local path for "${dir.name}".` : `Cleared saved path for "${dir.name}".`, 'ok');
      if ($('opt-rag').checked) checkRagHealth();
    } catch (e) {
      say(e.notInstalled ? 'Native host not installed. Run scripts/install-host.bat once.' : e.message, 'error');
    }
  };
  async function runOneExecItem(item, { userApproved = false } = {}) {
    if (item.running) return false;
    const startTabId = execTabId;
    const startGen = execRenderGen;
    const isStaleView = () => startGen !== execRenderGen || execTabId !== startTabId;
    const cwd = $('exec-root').value.trim();
    if (dir && cwd && cwd !== hostRoots[dir.name]) {
      try {
        const saved = await hostRequest('setRoot', { folder: dir.name, path: cwd });
        hostRoots = saved.roots || {};
      } catch (e) {
        if (!isStaleView()) say(e.notInstalled ? 'Native host not installed. Run scripts/install-host.bat once with your Chrome extension ID.' : e.message, 'error');
        return false;
      }
    }
    item.running = true;
    if (!isStaleView()) {
      item.runBtn.textContent = 'Kill';
      item.runBtn.className = 'small';
      item.statusBadge.hidden = false;
      item.statusBadge.textContent = 'running…';
      item.statusBadge.removeAttribute('data-state');
    }
    try {
      let res;
      if (item.target === 'colab') {
        const cs = getColabSettings();
        if (!cs.colabEnabled) throw Error('Colab sandbox is disabled. Enable "Colab sandbox" first.');
        const actionType = item.kind === 'colab_start' ? 'colab_start' : item.kind === 'colab_sync' ? 'colab_sync' : item.kind === 'colab_stop' ? 'colab_stop' : 'colab_exec';
        const opId = beginColabOp(actionType, actionType === 'colab_exec' ? makeColabExecProgress(item.code) : null);
        try {
          if (item.kind === 'colab_start') {
            const r = await hostRequest('colabStart', {
              profile: item.code,
              progress: true,
              ...cs,
              userApproved,
              folder: dir?.name || '',
              cwd: cwd || undefined
            }, { timeoutMs: colabStartTimeoutMs(), onEvent: ev => updateColabOpProgress(opId, ev) });
            if (!r?.reused) clearColabSyncState();
            res = { exitCode: 0, durationMs: r.ms || 0, cwd: '/content/work', stdout: formatColabStartResult(r, item.code) };
          } else if (item.kind === 'colab_sync') {
            const r = await hostRequest('colabSync', {
              ...cs,
              folder: dir?.name || '',
              cwd: cwd || undefined
            }, { timeoutMs: COLAB_SYNC_TIMEOUT_MS });
            markColabSynced(r?.session);
            res = { exitCode: 0, durationMs: r.ms || 0, cwd: '/content/work', stdout: r.stdout || `Synced ${Math.round((r.sizeBytes || 0) / 1024)} KB to /content/work.` };
          } else if (item.kind === 'colab_stop') {
            const r = await hostRequest('colabStop', { ownedAll: true, force: true, reason: 'model_request' }, { timeoutMs: 40_000 });
            clearColabSyncState();
            res = { exitCode: 0, durationMs: 0, cwd: '/content/work', stdout: r.stopped?.length ? `Stopped ${r.stopped.length} owned Colab runtime(s).` : 'No owned runtimes running.' };
          } else {
            res = await hostRequest('colabExec', {
              kind: item.kind === 'code' ? 'python' : 'cmd',
              ...(item.kind === 'code' ? { lang: item.lang } : {}),
              code: item.code,
              ...cs,
              timeoutSec: colabExecTimeoutSec(),
              stallSec: colabExecStallSec(),
              progress: true,
              userApproved
            }, { timeoutMs: colabExecRpcTimeoutMs(), onEvent: ev => updateColabOpProgress(opId, ev) });
          }
        } catch (e) {
          res = summarizeColabFailure(item.kind, e);
          if (res.guardStopped || e?.reply?.guardBlocked || e?.reply?.stalled || e?.reply?.timedOut) {
            clearColabSyncState();
          }
        } finally {
          endColabOp(opId);
          await refreshColabStatus({ silent: true });
        }
      } else {
        res = await hostRequest('exec', {
          kind: item.kind,
          lang: item.lang,
          command: item.kind === 'cmd' ? item.code : undefined,
          code: item.kind === 'code' ? item.code : undefined,
          folder: dir?.name || '',
          cwd: cwd || undefined,
          userApproved,
          timeoutMs: gset.execTimeoutSec * 1000
        });
        if (!res.hostError && !isLikelyReadOnlyLocalExec(item)) markColabLocalDirty();
      }
      if (!res.hostError) hostInstalled = true;
      item.result = res;
      const ok = !res.timedOut && !res.killed && res.exitCode === 0;
      diagLog.log(ok ? 'info' : 'warn', 'exec.run', {
        kind: item.kind,
        lang: item.lang,
        exitCode: res.exitCode,
        timedOut: Boolean(res.timedOut),
        killed: Boolean(res.killed),
        truncated: Boolean(res.truncated),
        preview: String(item.code || '').split('\n')[0]?.slice(0, 120)
      }, res.durationMs);
      if (!isStaleView()) {
        item.statusBadge.textContent = res.hostError ? 'host error' : res.timedOut ? `timed out · ${res.durationMs}ms`
          : res.killed ? `killed · ${res.durationMs}ms`
          : `exit ${res.exitCode} · ${res.durationMs}ms`;
        item.statusBadge.setAttribute('data-state', ok ? 'ok' : 'fail');
        const single = buildExecResultPrompt({
          kind: item.kind,
          lang: item.lang,
          code: item.code,
          target: item.target || 'local',
          exitCode: res.exitCode,
          durationMs: res.durationMs,
          timedOut: res.timedOut,
          killed: res.killed,
          cwd: res.cwd,
          stdout: res.stdout,
          stderr: res.stderr,
          truncated: res.truncated
        });
        item.outArea.value = single;
        item.outArea.hidden = false;
        item.secretWarn.hidden = !secret.test(single);
        item.sendOutBtn.hidden = false;
        item.sendResumeBtn.hidden = false;
        updateExecBatchUI();
      }
      return ok;
    } catch (e) {
      if (!isStaleView()) {
        item.statusBadge.textContent = 'error';
        item.statusBadge.setAttribute('data-state', 'fail');
        say(e.notInstalled ? 'Native host not installed. Run scripts/install-host.bat once with your Chrome extension ID.' : e.message, 'error');
      }
      return false;
    } finally {
      item.running = false;
      if (!isStaleView()) {
        item.runBtn.textContent = 'Run again';
        item.runBtn.className = 'primary small';
      }
    }
  }
  $('exec-run-selected').onclick = async () => {
    if (execBatchRunning) {
      execBatchAbort = true;
      try { await hostRequest('kill'); } catch {}
      say('Stopping execution queue…', 'warn');
      return;
    }
    const queue = execItems.filter(it => it.check?.checked);
    if (!queue.length) return say('Tick at least one command to run.', 'warn');
    execBatchRunning = true;
    execBatchAbort = false;
    updateExecBatchUI();
    let ran = 0;
    let hostFailures = 0;
    const startTabId = execTabId;
    const startGen = execRenderGen;
    try {
      for (const item of queue) {
        if (execBatchAbort || startGen !== execRenderGen || execTabId !== startTabId) break;
        const ok = await runOneExecItem(item, { userApproved: true });
        if (!item.result || item.result.hostError) {
          hostFailures++;
          break;
        }
        if (!ok) {
          // Non-zero exit code is still a valid completed result (e.g. failing tests).
        }
        ran++;
      }
    } finally {
      if (startGen === execRenderGen && execTabId === startTabId) {
        execBatchRunning = false;
        updateExecBatchUI();
      }
    }
    if (startGen !== execRenderGen || execTabId !== startTabId) return;
    if (execBatchAbort) {
      say(`Queue stopped after ${ran} of ${queue.length} item(s).`, 'warn');
      return;
    }
    if (hostFailures > 0) {
      say(`Queue stopped after host error (${ran} of ${queue.length} item(s) completed). Review below before sending.`, 'warn');
      return;
    }
    const hasSecret = !execBatchSecretEl.hidden;
    if (execAutoSendInput.checked && !hasSecret && execBatchOutputEl.value.trim()) {
      await sendExecPrompt(execBatchOutputEl.value.trim(), true);
    } else {
      say(`Finished ${ran} item${ran === 1 ? '' : 's'}. Review combined output below before sending.${hasSecret ? ' Possible secret detected!' : ''}`, hasSecret ? 'warn' : 'ok');
    }
  };
  async function evaluateExecItems(items = []) {
    const colabOn = $('opt-colab')?.checked ?? false;
    const evaluated = items.map(it => {
      const target = it.target || 'local';
      if (target === 'colab' && !colabOn) {
        return { ...it, target, risk: 'risky', reasons: ['Colab sandbox is disabled'] };
      }
      const guard = evaluateExecGuard(it.kind, it.lang, it.code, target);
      return { ...it, target, risk: guard.risk, reasons: [...guard.reasons] };
    });
    const dcgIndices = evaluated
      .map((x, idx) => (x.target !== 'colab' && x.kind !== 'colab_start' && x.kind !== 'colab_sync' && x.kind !== 'colab_stop' ? idx : -1))
      .filter(idx => idx >= 0);
    if ((hostDcg || !hostPinged) && dcgIndices.length && typeof chrome?.runtime?.connectNative === 'function' && hostInstalled !== false) {
      try {
        const res = await hostRequest('guardCheck', { items: dcgIndices.map(i => ({ kind: evaluated[i].kind, lang: evaluated[i].lang, code: evaluated[i].code })) }, { timeoutMs: 12_000 });
        hostInstalled = true;
        hostPinged = true;
        if (typeof res?.dcg === 'boolean') hostDcg = res.dcg;
        if (!Array.isArray(res?.results) || res.results.length !== dcgIndices.length) {
          throw Error('Malformed guardCheck response.');
        }
        res.results.forEach((r, k) => {
          const targetIdx = dcgIndices[k];
          if (r?.blocked && evaluated[targetIdx]) {
            evaluated[targetIdx].risk = 'risky';
            for (const reason of r.reasons || []) {
              if (reason && !evaluated[targetIdx].reasons.includes(reason)) evaluated[targetIdx].reasons.push(`dcg: ${reason}`);
            }
          }
        });
      } catch (e) {
        if (e?.notInstalled) {
          hostInstalled = false;
          hostPinged = true;
        } else {
          const errText = `dcg guard check failed (fail-closed): ${e?.message || String(e)}`;
          diagLog.warn('guard.check_failed', { count: dcgIndices.length, error: e?.message || String(e) });
          for (const i of dcgIndices) {
            evaluated[i].risk = 'risky';
            if (!evaluated[i].reasons.includes(errText)) evaluated[i].reasons.push(errText);
          }
        }
      }
    }
    return evaluated;
  }
  async function showExecRequests(items = [], tabId = null, preEvaluated = null, savedBatch = null) {
    const myGen = ++execRenderGen;
    execBatchAbort = true;
    execBatchRunning = false;
    const checkedItems = preEvaluated || await evaluateExecItems(items);
    if (myGen !== execRenderGen) return;
    const nextExecItems = checkedItems.map(it => ({ ...it, risk: it.risk || classifyExecRisk(it.kind, it.code, it.lang), reasons: it.reasons || [], running: false, result: it.result || null }));
    if (dir && hostRoots[dir.name]) $('exec-root').value = hostRoots[dir.name];
    else if (dir && hostInstalled !== false && typeof chrome?.runtime?.connectNative === 'function') {
      try {
        const data = await hostRequest('listRoots', {}, { timeoutMs: 4000 });
        if (myGen !== execRenderGen) return;
        hostInstalled = true;
        hostRoots = data.roots || {};
        if (dir && hostRoots[dir.name]) $('exec-root').value = hostRoots[dir.name];
      } catch {
        if (myGen !== execRenderGen) return;
      }
    }
    if (myGen !== execRenderGen) return;
    execItems = nextExecItems;
    execTabId = tabId;
    execBatchPrefix = savedBatch?.contextPrompt || '';
    execBatchSuffix = savedBatch?.deferredPrompt || '';
    const list = $('exec-list');
    list.replaceChildren();
    for (const item of execItems) {
      const check = h('input', { type: 'checkbox', 'aria-label': 'Include command in batch' });
      check.checked = item.risk !== 'risky';
      check.onchange = updateExecBatchUI;
      item.check = check;
      const badge = item.target === 'colab'
        ? h('span', { className: 'exec-badge colab', text: item.kind === 'colab_start' ? 'COLAB START' : item.kind === 'colab_sync' ? 'COLAB SYNC' : item.kind === 'colab_stop' ? 'COLAB STOP' : item.kind === 'code' ? `COLAB ${item.lang.toUpperCase()}` : 'COLAB CMD' })
        : h('span', { className: 'exec-badge', text: item.kind === 'code' ? item.lang.toUpperCase() : 'CMD' });
      const riskChip = item.risk === 'safe'
        ? h('span', { className: 'exec-risk', 'data-risk': 'safe', text: 'read-only' })
        : item.risk === 'risky'
        ? h('span', { className: 'exec-risk', 'data-risk': 'risky', text: 'flagged' })
        : null;
      const reasonEl = item.reasons?.length
        ? h('div', { className: 'exec-reason', text: `Flagged: ${item.reasons.join(' · ')}` })
        : null;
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
      Object.assign(item, { runBtn, statusBadge, secretWarn, outArea, sendOutBtn, sendResumeBtn });
      if (item.result) {
        const res = item.result;
        const ok = !res.timedOut && !res.killed && res.exitCode === 0;
        statusBadge.hidden = false;
        statusBadge.textContent = res.hostError ? 'host error' : res.timedOut ? `timed out · ${res.durationMs}ms`
          : res.killed ? `killed · ${res.durationMs}ms`
          : `exit ${res.exitCode} · ${res.durationMs}ms`;
        statusBadge.setAttribute('data-state', ok ? 'ok' : 'fail');
        const single = buildExecResultPrompt({
          kind: item.kind,
          lang: item.lang,
          code: item.code,
          target: item.target || 'local',
          exitCode: res.exitCode,
          durationMs: res.durationMs,
          timedOut: res.timedOut,
          killed: res.killed,
          cwd: res.cwd,
          stdout: res.stdout,
          stderr: res.stderr,
          truncated: res.truncated
        });
        outArea.value = single;
        outArea.hidden = false;
        secretWarn.hidden = !secret.test(single);
        sendOutBtn.hidden = false;
        sendResumeBtn.hidden = false;
        runBtn.textContent = 'Run again';
      }
      const detailsAttrs = { className: 'exec-details' };
      if (item.risk !== 'safe') detailsAttrs.open = '';
      const codeDetails = h('details', detailsAttrs,
        h('summary', { className: 'exec-details-sum', text: item.kind === 'code' ? 'View script' : 'View command' }),
        h('pre', { className: 'exec-code', text: item.code }));
      const card = h('div', { className: 'exec-card', 'data-risk': item.risk },
        h('div', { className: 'exec-card-head' }, check, badge, riskChip, h('code', { className: 'exec-summary', text: titleText }), statusBadge),
        reasonEl,
        codeDetails,
        h('div', { className: 'exec-actions' }, runBtn, skipBtn),
        secretWarn,
        outArea,
        h('div', { className: 'exec-actions' }, sendOutBtn, sendResumeBtn));

      skipBtn.onclick = () => {
        card.remove();
        execItems = execItems.filter(x => x !== item);
        if (!execItems.length) clearExecRequests();
        else updateExecBatchUI();
      };
      runBtn.onclick = async () => {
        if (item.running) {
          try { await hostRequest('kill', item.target === 'colab' ? { target: 'colab' } : {}); } catch {}
          return;
        }
        const ok = await runOneExecItem(item, { userApproved: true });
        if (item.result) {
          say(`Command finished (${item.statusBadge.textContent}). Review output below before sending.`, ok ? 'ok' : 'warn');
        }
      };
      sendOutBtn.onclick = () => sendExecPrompt(outArea.value.trim(), false, { bundleRequests: false, results: [item] });
      sendResumeBtn.onclick = () => sendExecPrompt(outArea.value.trim(), true, { bundleRequests: false, results: [item] });
      list.append(card);
    }
    updateExecBatchUI();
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
      diagLog.error('files.apply_failed', { folder: batch.folder, error: e.message || String(e), recoveryFailures: failures.length });
      say('Apply failed: ' + e.message + '\n' + (failures.length ? 'Recovery incomplete:\n' + failures.join('\n') + '\nOriginal snapshots are retained. Download all recovery backups.' : 'Attempted writes restored to their original contents. Backups retained; empty created directories may remain.') + (stored ? '' : unsaved));
      return;
    }
    batch.state = 'applied';
    for (const f of files) { if (f.content === null) baseline.delete(pathKey(f.path)); else baseline.set(pathKey(f.path), f.content); }
    markColabLocalDirty();
    const stored = await saveSession(); clearReview();
    diagLog.info('files.apply', { folder: batch.folder, count: files.length, stored });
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
    if (dir === batch.directory && files.some(f => f.restored)) markColabLocalDirty();
    batch.state = failures.length ? 'recovery' : 'undone'; await saveSession(); clearReview();
    say(failures.length ? 'Undo incomplete in ' + batch.folder + ':\n' + failures.join('\n') + '\nAll recovery snapshots retained. Download backups.' : 'Original file contents restored in ' + batch.folder + '. New files removed; empty directories may remain. Recovery history retained.');
  });
  quickUndoBtn.onclick = () => $('undo').click();
  const SETTLE_POLLS = 2; // require 2 extra consecutive unchanged polls (~3s) before concluding a reply is finished
  const EMPTY_TURN_GRACE_MS = 15000; // wait before pausing/recovering on synthesized empty_turn / missing_reply (AI Studio Thinking→code gap)
  const EMPTY_TURN_HIDDEN_GRACE_MS = 60000; // background tabs throttle paint/Angular ticks, so give hidden tabs longer before empty_turn pauses
  const MAX_TRANSIENT_TAB_RETRIES = 3; // retry transient background RPC/timeout hiccups before reloading or pausing
  const isActiveState = st => st === 'polling' || st === 'awaiting_wrap_up' || st === 'retry_countdown' || st === 'quota_wait';
  function resetPendingDone(s) {
    if (!s) return;
    s.pendingDoneFingerprint = null;
    s.pendingDonePolls = 0;
  }
  function resetPendingReq(s) {
    if (s) s.pendingReqFingerprint = null;
  }
  function resetPendingExec(s) {
    if (!s) return;
    s.pendingExecFingerprint = null;
    s.pendingExecPolls = 0;
  }
  function resetPendingEmpty(s) {
    if (!s) return;
    s.pendingEmptyKey = '';
    s.pendingEmptySince = 0;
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
    else if (st === 'quota_wait') parts.push(`Quota wait (sector ${s.sectorNum || 1})`);
    else if (st === 'paused') parts.push(`Paused (round ${s.rounds})`);
    else if (st === 'done') parts.push(`Done (round ${s.rounds})`);
    if (s?.sectorNum > 1 && isActiveState(st)) parts.push(`S${s.sectorNum}`);
    if (isActiveState(st) && s.tabHost) parts.push(s.tabHost);
    if (isActiveState(st) && s.phase) parts.push(s.phase);
    if (s?.sentCount > 0) parts.push(`${s.sentCount} sent`);
    if (s?.lastTokenUsage) {
      const limit = s.lastTokenUsage.limit || DEFAULT_TOKEN_LIMIT;
      const src = s.lastTokenUsage.source === 'page' ? 'live' : 'est.';
      parts.push(`${formatTokens(s.lastTokenUsage.used)} / ${formatTokens(limit)} tok (${src})`);
    }
    $('auto-meta').textContent = parts.join(' · ');
    $('auto-stop').hidden = !isActiveState(st) && !s?.colabStopState;
    $('auto-stop').disabled = s?.colabStopState === 'stopping';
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
      stopBtn.disabled = s.colabStopState === 'stopping';
      stopBtn.onclick = ev => {
        ev.stopPropagation();
        if (isActiveState(s.state) || s.colabStopState) return stopSession(s.tabId, 'paused', 'Auto-serve stopped.', 'info', { explicit: true });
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
  // ---- Empirical AI Studio Usage Meter (Phase A, no hardcoded TIER_CAPS) ----
  const USAGE_PROFILE_KEY = 'usage:profileId';
  const USAGE_NICKNAMES_KEY = 'usage:nicknames';
  let usageProfileId = '';
  const USAGE_PACIFIC_FMT = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/Los_Angeles',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  });
  function localPacificDayKey(tsMs = Date.now()) {
    const parts = USAGE_PACIFIC_FMT.formatToParts(new Date(tsMs));
    const y = parts.find(p => p.type === 'year')?.value || '1970';
    const m = parts.find(p => p.type === 'month')?.value || '01';
    const d = parts.find(p => p.type === 'day')?.value || '01';
    return `${y}-${m}-${d}`;
  }
  let usageNicknames = {};
  let lastUsageSummary = null;
  let usageRefreshTimer = null;
  let usagePrefsPromise = null;
  let editingUsageAccountKey = '';

  function ensureUsagePrefs() {
    if (usageProfileId) return Promise.resolve();
    if (usagePrefsPromise) return usagePrefsPromise;
    usagePrefsPromise = (async () => {
      try {
        const got = await store.get([USAGE_PROFILE_KEY, USAGE_NICKNAMES_KEY]);
        if (typeof got?.[USAGE_PROFILE_KEY] === 'string' && /^prof:[a-f0-9]{8}$/.test(got[USAGE_PROFILE_KEY])) {
          usageProfileId = got[USAGE_PROFILE_KEY];
        } else {
          const buf = new Uint8Array(4);
          crypto.getRandomValues(buf);
          usageProfileId = 'prof:' + [...buf].map(b => b.toString(16).padStart(2, '0')).join('');
          await store.set({ [USAGE_PROFILE_KEY]: usageProfileId });
        }
        if (got?.[USAGE_NICKNAMES_KEY] && typeof got[USAGE_NICKNAMES_KEY] === 'object') {
          usageNicknames = got[USAGE_NICKNAMES_KEY];
        }
      } catch {
        if (!usageProfileId) usageProfileId = 'prof:00000000';
      } finally {
        usagePrefsPromise = null;
      }
    })();
    return usagePrefsPromise;
  }
  function usageAccountLabel(key) {
    const nick = usageNicknames[key];
    return nick ? `${nick} (${key})` : key;
  }
  function resolveUsageAccountKey(st) {
    const meta = st?.usageMeta || {};
    if (typeof meta.accountKey === 'string' && /^[a-f0-9]{8}$/i.test(meta.accountKey)) {
      return meta.accountKey.toLowerCase();
    }
    const base = usageProfileId || 'prof:00000000';
    return Number.isInteger(meta.urlSlot) && meta.urlSlot >= 0 ? `${base}-u${meta.urlSlot}` : base;
  }
  function emitUsageEvent(event) {
    if (typeof chrome?.runtime?.connectNative !== 'function' || hostInstalled === false) return;
    hostRequest('usageAppend', { event }, { timeoutMs: 4000, silent: true })
      .then(() => scheduleUsageRefresh())
      .catch(() => {});
  }
  function scheduleUsageRefresh(delayMs = 500) {
    if (usageRefreshTimer) return;
    usageRefreshTimer = setTimeout(() => {
      usageRefreshTimer = null;
      void refreshUsageSummary();
    }, delayMs);
  }
  function renderUsageSummary(summary) {
    lastUsageSummary = summary || null;
    if (!summary?.today) {
      usageSummaryEl.textContent = 'Usage · —';
      usageMetaEl.textContent = 'Host usage ledger unavailable.';
      usageListEl.replaceChildren();
      usageCapsEl.textContent = 'No quota hit recorded yet.';
      return;
    }
    const t = summary.today;
    const totalPage = (t.inputTokensPage || 0) + (t.visibleOutTokPage || 0);
    const estPart = t.inputTokensEst > 0 ? ` (+${formatTokens(t.inputTokensEst)} est.)` : '';
    const activeSess = viewedTabId != null ? sessions.get(viewedTabId) : null;
    const activeAcc = activeSess?.lastUsageMeta ? resolveUsageAccountKey({ usageMeta: activeSess.lastUsageMeta }) : '';
    const activeMod = String(activeSess?.currentModel || '').toLowerCase();
    const matchedCap = (activeAcc && activeMod)
      ? (summary.learnedCaps || []).find(c => c.minObservedPageInputTokens > 0 && c.accountKey === activeAcc && String(c.model || '').toLowerCase() === activeMod)
      : null;
    const capChip = matchedCap ? ` · cap ~${formatTokens(matchedCap.minObservedPageInputTokens)}` : '';
    usageSummaryEl.textContent = `Usage · ${formatTokens(totalPage)} tok · ${t.turns}t${capChip}`;
    usageMetaEl.textContent = `PT ${t.pacificDay} · in ${formatTokens(t.inputTokensPage || 0)} · vis.out ${formatTokens(t.visibleOutTokPage || 0)}${estPart} · ${t.turns} turns (${t.errors || 0} err, ${t.safetyBlocks || 0} safety, ${t.aborts || 0} abort, ${t.quotaHits || 0} quota)`;
    if (!editingUsageAccountKey) {
      usageListEl.replaceChildren();
      const buckets = Array.isArray(summary.buckets) ? summary.buckets : [];
      for (const b of buckets.slice(0, 8)) {
        const nickBtn = h('button', { className: 'small usage-nick-btn', text: usageNicknames[b.accountKey] ? 'Rename' : 'Name', title: 'Set optional local nickname for this hashed account key' });
        const row = h('div', { className: 'usage-row' },
          h('span', { className: 'usage-row-key', text: `${usageAccountLabel(b.accountKey)} · ${b.model}` }),
          h('span', { className: 'usage-row-num', text: `${formatTokens((b.inputTokensPage || 0) + (b.visibleOutTokPage || 0))} / ${b.turns}t` }),
          nickBtn);
        nickBtn.onclick = () => {
          editingUsageAccountKey = b.accountKey;
          // Inline input avoids window.prompt() freezing MV3 side-panel auto-serve timers.
          const inp = h('input', { type: 'text', className: 'small', value: usageNicknames[b.accountKey] || '', maxLength: 24, placeholder: 'Nickname', 'aria-label': `Nickname for ${b.accountKey}` });
          const saveNick = async () => {
            const clean = String(inp.value || '').replace(/\s+/g, ' ').trim().slice(0, 24);
            if (clean) usageNicknames[b.accountKey] = clean;
            else delete usageNicknames[b.accountKey];
            editingUsageAccountKey = '';
            try { await store.set({ [USAGE_NICKNAMES_KEY]: usageNicknames }); } catch {}
            renderUsageSummary(lastUsageSummary);
          };
          inp.onkeydown = ev => {
            if (ev.key === 'Enter') { ev.preventDefault(); void saveNick(); }
            else if (ev.key === 'Escape') { editingUsageAccountKey = ''; renderUsageSummary(lastUsageSummary); }
          };
          const okBtn = h('button', { className: 'small usage-nick-btn', text: 'Save' });
          okBtn.onclick = () => void saveNick();
          row.replaceChildren(inp, okBtn);
          inp.focus();
        };
        usageListEl.append(row);
      }
      if (buckets.length > 8) {
        usageListEl.append(h('div', { className: 'usage-meta', text: `+${buckets.length - 8} more account/model buckets` }));
      }
    }
    if (Array.isArray(summary.learnedCaps) && summary.learnedCaps.length > 0) {
      const lines = summary.learnedCaps.map(c => {
        const val = c.minObservedPageInputTokens > 0 ? `~${formatTokens(c.minObservedPageInputTokens)} page in` : 'pending token-cap hit';
        const rpd = c.rpdHits ? `, ${c.rpdHits} rpd/rate` : '';
        return `${usageAccountLabel(c.accountKey)} · ${c.model}: ${val} (${c.hits} hit${c.hits === 1 ? '' : 's'}${rpd})`;
      });
      usageCapsEl.textContent = 'Learned caps: ' + lines.join(' | ');
    } else {
      usageCapsEl.textContent = 'No quota hit recorded yet (caps are learned empirically, never hardcoded).';
    }
  }
  async function refreshUsageSummary() {
    if (typeof chrome?.runtime?.connectNative !== 'function' || hostInstalled === false) return;
    await ensureUsagePrefs();
    try {
      const res = await hostRequest('usageSummary', {}, { timeoutMs: 4000, silent: true });
      if (res?.ok && res.summary) renderUsageSummary(res.summary);
    } catch {}
  }
  function preferDomHash(cur, candidate) {
    if (typeof cur === 'string' && /^[a-f0-9]{8}$/i.test(cur)) return cur.toLowerCase();
    if (typeof candidate === 'string' && /^[a-f0-9]{8}$/i.test(candidate)) return candidate.toLowerCase();
    return cur || candidate || '';
  }
  function emitStandaloneQuotaHit(session, st, extra = {}) {
    if (!session || session.tabHost !== 'aistudio.google.com') return;
    const meta = st?.usageMeta || session.lastUsageMeta || {};
    const tu = st?.tokenUsage || session.lastTokenUsage || null;
    const pageTokens = tu?.source === 'page' && tu.used > 0 ? tu.used : null;
    const emit = () => {
      emitUsageEvent({
        kind: 'quota_hit',
        ts: Date.now(),
        pacificDay: localPacificDayKey(),
        accountKey: resolveUsageAccountKey({ usageMeta: meta }),
        model: st?.currentModel || session.currentModel || 'unknown',
        promptId: meta.promptId || '',
        turnSeqInChat: meta.turnSeqInChat ?? null,
        thinkingLevel: meta.thinkingLevel || '',
        groundingOn: typeof meta.groundingOn === 'boolean' ? meta.groundingOn : null,
        billingMode: meta.billingMode || 'unknown',
        preReplyTokens: pageTokens,
        preReplyCaptured: pageTokens != null,
        tokenSource: pageTokens != null ? 'page' : 'estimated',
        outcome: 'quota',
        ...(extra.replyFingerprint ? { replyFingerprint: extra.replyFingerprint } : {}),
        ...(extra.resetMs ? { resetMs: extra.resetMs } : {}),
        ...(extra.errorSnippet ? { errorSnippet: extra.errorSnippet } : {})
      });
    };
    if (usageProfileId || (typeof meta.accountKey === 'string' && /^[a-f0-9]{8}$/i.test(meta.accountKey))) emit();
    else void ensureUsagePrefs().then(emit);
  }
  function recordUsageTurnSent(session, promptText, st, { modelOverride = '', freshChat = false } = {}) {
    if (!session || session.tabHost !== 'aistudio.google.com') return;
    if (session.activeUsageTurn && !session.activeUsageTurn.closed) {
      finishUsageTurn(session, 'aborted', null);
    }
    const meta = st?.usageMeta || session.lastUsageMeta || {};
    const tu = st?.tokenUsage || session.lastTokenUsage || null;
    const beforePage = tu?.source === 'page' && tu.used > 0 ? tu.used : null;
    const estUserTokens = estimateTokens(promptText || '');
    const sentAt = Date.now();
    const pacificDay = localPacificDayKey(sentAt);
    const turnId = `${session.tabId}:${sentAt}:${Math.random().toString(36).slice(2, 7)}`;
    const model = modelOverride || st?.currentModel || session.currentModel || 'unknown';
    const hasDomHash = typeof meta.accountKey === 'string' && /^[a-f0-9]{8}$/i.test(meta.accountKey);
    const initialAccountKey = hasDomHash ? meta.accountKey.toLowerCase() : (usageProfileId ? resolveUsageAccountKey({ usageMeta: meta }) : '');
    const hasReplyBaseline = st != null && (st.replyId != null || Boolean(st.replyFingerprint));
    // Assign activeUsageTurn synchronously so immediate stopSession()/finishUsageTurn() never drops turn_end.
    const turn = {
      turnId,
      sentAt,
      pacificDay,
      runId: session.runId,
      accountKey: initialAccountKey,
      model,
      promptId: meta.promptId || '',
      turnSeqInChat: meta.turnSeqInChat ?? null,
      thinkingLevel: meta.thinkingLevel || '',
      groundingOn: typeof meta.groundingOn === 'boolean' ? meta.groundingOn : null,
      billingMode: meta.billingMode || 'unknown',
      beforeSendTokens: beforePage,
      estUserTokens,
      preReplyTokens: null,
      preReplyCaptured: false,
      tokenSource: 'estimated',
      sentReplyId: st?.replyId ?? null,
      sentReplyFingerprint: st?.replyFingerprint || '',
      hasReplyBaseline,
      requireGenerating: !freshChat && !hasReplyBaseline && st == null,
      sawGenerating: false,
      closed: false,
      sentEmitted: false
    };
    session.activeUsageTurn = turn;
    const emitSent = () => {
      if (turn.sentEmitted) return;
      turn.sentEmitted = true;
      const latestMeta = session.lastUsageMeta || meta;
      turn.accountKey = preferDomHash(turn.accountKey, resolveUsageAccountKey({ usageMeta: latestMeta }));
      emitUsageEvent({
        kind: 'turn_sent',
        ts: turn.sentAt,
        pacificDay: turn.pacificDay,
        turnId: turn.turnId,
        accountKey: turn.accountKey,
        model: turn.model,
        promptId: turn.promptId,
        turnSeqInChat: turn.turnSeqInChat,
        thinkingLevel: turn.thinkingLevel,
        groundingOn: turn.groundingOn,
        billingMode: turn.billingMode,
        beforeSendTokens: turn.beforeSendTokens,
        preReplyTokens: null,
        preReplyCaptured: false,
        estUserTokens: turn.estUserTokens,
        tokenSource: 'estimated',
        outcome: 'pending'
      });
    };
    if (turn.accountKey) emitSent();
    else void ensureUsagePrefs().then(emitSent);
  }
  function markAutoPromptSent(session, promptText, st, opts = {}) {
    if (!session) return;
    session.lastAutoSentPrompt = promptText;
    recordUsageTurnSent(session, promptText, st, opts);
  }
  function captureUsagePreReply(session, st) {
    const t = session?.activeUsageTurn;
    if (!t) return;
    t.sawGenerating = true;
    const meta = st?.usageMeta;
    if (meta?.accountKey) t.accountKey = preferDomHash(t.accountKey, meta.accountKey);
    if (t.preReplyCaptured) return;
    if (st?.tokenUsage?.source === 'page' && st.tokenUsage.used > 0) {
      t.preReplyTokens = st.tokenUsage.used;
      t.tokenSource = 'page';
      t.preReplyCaptured = true;
    }
  }
  function canCloseUsageTurnOk(turn, st, fingerprint) {
    if (!turn || !st?.hasReply || st.generating || st.replyError) return false;
    if (turn.sawGenerating) return true;
    if (turn.requireGenerating) return false;
    const newerId = st.replyId != null && turn.sentReplyId != null && st.replyId !== turn.sentReplyId;
    const newerFp = Boolean(fingerprint && turn.sentReplyFingerprint && fingerprint !== turn.sentReplyFingerprint);
    const firstReply = !turn.hasReplyBaseline && !turn.requireGenerating && Date.now() - turn.sentAt >= 2000;
    return newerId || newerFp || firstReply;
  }
  function finishUsageTurn(session, outcome, st, extra = {}) {
    const t = session?.activeUsageTurn;
    if (!t || t.closed) {
      if (outcome === 'quota') emitStandaloneQuotaHit(session, st, extra);
      return;
    }
    t.closed = true;
    session.activeUsageTurn = null;
    const postTu = st?.tokenUsage || null;
    const meta = st?.usageMeta || session.lastUsageMeta || {};
    const postPage = postTu?.source === 'page' && postTu.used > 0 ? postTu.used : null;
    const preCapturedPage = t.preReplyCaptured === true && t.tokenSource === 'page' && t.preReplyTokens != null;
    const bothPage = preCapturedPage && postPage != null;
    // Preserve page token attribution on fast replies / immediate quota hits when preReply wasn't polled mid-generation.
    const fallbackPage = !preCapturedPage && (outcome === 'quota' || outcome === 'error' || outcome === 'safety' || outcome === 'ok')
      ? (postPage ?? t.beforeSendTokens ?? null)
      : null;
    const resolvedPre = preCapturedPage ? t.preReplyTokens : fallbackPage;
    const resolvedCaptured = preCapturedPage || fallbackPage != null;
    const visibleOutTok = bothPage ? Math.max(0, postPage - t.preReplyTokens) : null;
    const finalSource = resolvedCaptured ? 'page' : 'estimated';
    const emitEnd = () => {
      const resolvedLatest = resolveUsageAccountKey({ usageMeta: meta });
      t.accountKey = preferDomHash(t.accountKey, resolvedLatest);
      const baseEv = {
        ts: Date.now(),
        pacificDay: t.pacificDay,
        turnId: t.turnId,
        accountKey: t.accountKey,
        model: t.model || 'unknown',
        promptId: meta.promptId || t.promptId || '',
        turnSeqInChat: meta.turnSeqInChat ?? t.turnSeqInChat ?? null,
        thinkingLevel: meta.thinkingLevel || t.thinkingLevel || '',
        groundingOn: typeof meta.groundingOn === 'boolean' ? meta.groundingOn : t.groundingOn,
        billingMode: meta.billingMode || t.billingMode || 'unknown',
        beforeSendTokens: t.beforeSendTokens,
        preReplyTokens: resolvedPre,
        preReplyCaptured: resolvedCaptured,
        postReplyTokens: postPage,
        visibleOutTok,
        estUserTokens: t.estUserTokens,
        thinkingDurationMs: meta.thinkingDurationMs ?? null,
        tokenSource: finalSource
      };
      emitUsageEvent({
        ...baseEv,
        kind: 'turn_end',
        outcome,
        ...(extra.resetMs ? { resetMs: extra.resetMs } : {}),
        ...(extra.errorSnippet ? { errorSnippet: extra.errorSnippet } : {})
      });
      if (outcome === 'quota') {
        emitUsageEvent({
          ...baseEv,
          kind: 'quota_hit',
          outcome: 'quota',
          ...(extra.replyFingerprint ? { replyFingerprint: extra.replyFingerprint } : {}),
          ...(extra.resetMs ? { resetMs: extra.resetMs } : {}),
          ...(extra.errorSnippet ? { errorSnippet: extra.errorSnippet } : {})
        });
      }
    };
    if (typeof t.accountKey === 'string' && /^[a-f0-9]{8}$/i.test(t.accountKey)) emitEnd();
    else if (t.accountKey && !meta.accountKey) emitEnd();
    else void ensureUsagePrefs().then(emitEnd);
  }

  function stopSession(tabId, nextState = 'idle', message = null, tone = 'info', { attention = null, keepColab = false, explicit = false } = {}) {
    const s = sessions.get(tabId);
    if (!s || (explicit && s.colabStopState === 'stopping')) return;
    if (s.activeUsageTurn) finishUsageTurn(s, 'aborted', null);
    const otherActive = [...sessions.values()].some(other => other !== s && (other.serveFiles || other.recoverErrors));
    const stopOwnedColab = explicit && !otherActive &&
      (s.colabStopState || $('opt-colab').checked || typeof chrome?.runtime?.connectNative === 'function');
    s.runId++;
    clearSessionTimer(s);
    resetPendingDone(s);
    resetPendingReq(s);
    resetPendingExec(s);
    resetPendingEmpty(s);
    s.autoSawGenerating = false;
    s.justStarted = false;
    s.retryAt = 0;
    s.pendingErrorFp = '';
    s.serveFiles = false;
    s.recoverErrors = false;
    s.state = nextState;
    s.phase = '';
    s.colabStopState = stopOwnedColab ? 'stopping' : keepColab ? 'available' : null;
    if (nextState !== 'idle' || message) {
      diagLog.log(tone === 'error' ? 'error' : tone === 'warn' ? 'warn' : 'info', 'auto.stop', {
        tabId,
        nextState,
        rounds: s.rounds,
        sentCount: s.sentCount,
        errorRetries: s.errorRetries,
        message: message || ''
      });
    }
    chrome.tabs?.update?.(tabId, { autoDiscardable: true })?.catch?.(() => {});
    if (!keepColab && !stopOwnedColab && !otherActive && (nextState === 'paused' || nextState === 'idle' || nextState === 'handoff' || nextState === 'done')) {
      stopColabOwnedBestEffort(`auto_${nextState}`);
    }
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
    if (stopOwnedColab) return stopColabForSession(s, `auto_${nextState}`);
  }
  async function stopColabForSession(session, reason) {
    const { tabId, runId } = session;
    let error = null;
    try {
      await hostRequest('colabStop', { ownedAll: true, force: true, reason }, { timeoutMs: 40_000 });
      clearColabSyncState();
      hostInstalled = true;
    } catch (e) {
      error = e;
    }
    if (sessions.get(tabId) === session && session.runId === runId) {
      session.colabStopState = error ? 'available' : null;
      if (isViewing(tabId)) updateAutoMeta();
      if (error) notifyView(tabId, `Colab stop failed: ${error.message}`, 'warn', 'paused');
      else renderSessionStrip();
    }
    refreshColabStatus({ silent: true });
  }
  function pauseAfterAutoFill(tabId, fillRes, message) {
    const keepColab = fillRes?.sendFailed === true && !fillRes.draftBlocked;
    stopSession(tabId, 'paused', message, 'warn', { attention: 'paused', keepColab });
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
      if (s.activeUsageTurn) finishUsageTurn(s, 'aborted', null);
      s.runId++;
      clearSessionTimer(s);
      chrome.tabs?.update?.(tabId, { autoDiscardable: true })?.catch?.(() => {});
    }
    sessions.clear();
    $('auto-toggle').checked = false;
    $('auto-recover').checked = false;
    updateAutoMeta();
    renderSessionStrip();
    if (lastUsageSummary) renderUsageSummary(lastUsageSummary);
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
  function handoffStorageKey(folderName = dir?.name) {
    return folderName ? 'handoff:' + folderName : '';
  }
  function handledRepliesStorageKey(folderName = dir?.name) {
    return folderName ? 'handled:' + folderName : '';
  }
  async function persistHandledReply(fp, folderName = dir?.name) {
    if (!store || !folderName || !fp) return;
    try {
      const key = handledRepliesStorageKey(folderName);
      const cur = (await store.get(key))?.[key];
      const list = Array.isArray(cur) ? cur.filter(x => x !== fp) : [];
      list.push(fp);
      await store.set({ [key]: list.slice(-80) });
    } catch {}
  }
  async function hydrateHandledReplies(session, folderName = dir?.name) {
    if (!store || !folderName || !session) return;
    try {
      const key = handledRepliesStorageKey(folderName);
      const cur = (await store.get(key))?.[key];
      if (Array.isArray(cur)) {
        for (const fp of cur) if (typeof fp === 'string' && fp) session.handledReplies.add(fp);
      }
    } catch {}
  }
  let savedSectorHandoff = null;
  function normalizeSupportedChatUrl(raw) {
    const trimmed = String(raw || '').trim();
    if (!trimmed) return '';
    if (!sites.isSupported(trimmed)) return null;
    try {
      const u = new URL(trimmed);
      u.hash = '';
      return u.href;
    } catch {
      return null;
    }
  }
  function parseOverflowChatUrls(raw) {
    const seen = new Set();
    const out = [];
    for (const part of String(raw || '').split(/[\r\n,]+/)) {
      const norm = normalizeSupportedChatUrl(part);
      if (norm && !seen.has(norm)) {
        seen.add(norm);
        out.push(norm);
      }
    }
    return out;
  }
  function pickNewerHandoff(a, b) {
    const valid = x => x && typeof x.promptText === 'string' && x.promptText.trim();
    if (!valid(a)) return valid(b) ? b : null;
    if (!valid(b)) return a;
    const ta = Date.parse(a.createdAt || '') || 0;
    const tb = Date.parse(b.createdAt || '') || 0;
    return tb > ta ? b : a;
  }
  function updateResumeSectorBtn() {
    if (!savedSectorHandoff || (dir && savedSectorHandoff.folder !== dir.name)) {
      resumeSectorBtn.hidden = true;
      return;
    }
    const sec = savedSectorHandoff.sectorNum || 2;
    const folderNote = savedSectorHandoff.folder ? `${savedSectorHandoff.folder} · ` : '';
    resumeSectorBtn.textContent = `Resume Sector ${sec}`;
    resumeSectorBtn.title = `Open saved Sector ${sec} continuation prompt (${folderNote}${savedSectorHandoff.reason || 'handoff'})`;
    resumeSectorBtn.hidden = false;
  }
  async function loadSavedHandoff(folderName = dir?.name) {
    let localRec = null;
    if (store && folderName) {
      try {
        const key = handoffStorageKey(folderName);
        const rec = (await store.get(key))?.[key];
        if (rec && typeof rec.promptText === 'string' && rec.promptText.trim()) localRec = rec;
      } catch {}
    }
    let hostRec = null;
    if (typeof chrome?.runtime?.connectNative === 'function' && hostInstalled !== false) {
      try {
        const res = await hostRequest('handoffLoad', folderName ? { folder: folderName } : {}, { timeoutMs: 3000, silent: true });
        if (res?.handoff && typeof res.handoff.promptText === 'string' && res.handoff.promptText.trim()) {
          hostRec = res.handoff;
        }
      } catch {}
    }
    savedSectorHandoff = pickNewerHandoff(localRec, hostRec);
    updateResumeSectorBtn();
    return savedSectorHandoff;
  }
  async function persistSectorHandoff(pkg) {
    savedSectorHandoff = pkg;
    updateResumeSectorBtn();
    if (store && pkg?.folder) {
      try { await store.set({ [handoffStorageKey(pkg.folder)]: pkg }); } catch {}
    }
    if (typeof chrome?.runtime?.connectNative === 'function' && hostInstalled !== false) {
      try { await hostRequest('handoffSave', { handoff: pkg }, { timeoutMs: 4000, silent: true }); } catch {}
    }
  }
  function openHandoffPane({ folder, originalTask, sentFiles: filesList, pendingRequests, latestReplyText, usedTokens, limitTokens, sectorNum = 1, quotaNote = '', reason = 'wrap_up', sourceUrl = '', targetUrl = '' }, tabId = null) {
    const ownedColab = (colabState?.sessions || []).find(cs => cs.owned);
    const promptText = buildContinuationPrompt({
      folder,
      originalTask,
      sentFiles: filesList,
      pendingRequests,
      latestReplyText,
      usedTokens,
      limitTokens,
      sectorNum,
      branch: gitAutoState?.isAutoBranch ? gitAutoState.branch : '',
      commitCount: gitAutoState?.isAutoBranch ? (Number(gitAutoState.autoCommitCount) || 0) : 0,
      colabSession: ownedColab?.name || '',
      quotaNote,
      execEnabled: $('opt-exec')?.checked ?? false,
      ragEnabled: $('opt-rag')?.checked ?? false
    });
    const normSourceUrl = normalizeSupportedChatUrl(sourceUrl) || '';
    const normTargetUrl = normalizeSupportedChatUrl(targetUrl) || '';
    const s = tabId != null ? sessions.get(tabId) : null;
    if (s) s.handoffData = { promptText, sectorNum, targetUrl: normTargetUrl };
    if (folder) {
      void persistSectorHandoff({
        version: 1,
        folder,
        sectorNum,
        reason,
        createdAt: new Date().toISOString(),
        usedTokens: Number(usedTokens) || 0,
        branch: gitAutoState?.isAutoBranch ? gitAutoState.branch : '',
        commitCount: gitAutoState?.isAutoBranch ? (Number(gitAutoState.autoCommitCount) || 0) : 0,
        originalTask: String(originalTask || '').slice(0, 2000),
        promptText,
        sourceUrl: normSourceUrl,
        targetUrl: normTargetUrl
      });
    }
    if (tabId == null || isViewing(tabId) || viewedTabId == null) {
      $('handoff-prompt').value = promptText;
      if (normTargetUrl) $('handoff-target-url').value = normTargetUrl;
      $('handoff-pane').hidden = false;
      handoffTabId = tabId;
    }
    return promptText;
  }
  function getThresholdTokens() {
    const raw = Number($('auto-threshold').value || 850);
    const manualLimit = (Number.isFinite(raw) && raw > 0 ? raw : DEFAULT_TOKEN_THRESHOLD / 1000) * 1000;
    if (gset.autoRollover) {
      return Math.min(manualLimit, Math.max(50, Number(gset.sectorRolloverK) || 300) * 1000);
    }
    return manualLimit;
  }
  function getRecoverDelayMs() {
    const raw = Number($('auto-recover-delay').value || 20);
    return Math.max(2, Number.isFinite(raw) ? raw : 20) * 1000;
  }
  function formatWaitDuration(ms) {
    const totalMin = Math.max(1, Math.ceil(ms / 60_000));
    const h = Math.floor(totalMin / 60);
    const m = totalMin % 60;
    return h ? `${h}h ${m}m` : `${m}m`;
  }
  async function waitForTabReady(tabId, timeoutMs = 30_000) {
    const deadline = Date.now() + timeoutMs;
    let attempts = 0;
    while (attempts < 60) {
      attempts++;
      let tab = null;
      try { tab = await chrome.tabs.get(tabId); } catch { tab = null; }
      if (!tab?.id) throw Object.assign(Error('Target chat tab was closed.'), { tabGone: true });
      if (!tab.status || tab.status === 'complete') {
        try {
          await ensureAgent(tab);
          const st = await agentOnTab(tabId, 'status', { inventoryPaths: cachedInventoryPaths }, tab, { rpcTimeoutMs: 8000 });
          if (st) return { tab, st };
        } catch {}
      }
      if (Date.now() >= deadline) break;
      await new Promise(r => setTimeout(r, 500));
    }
    throw Error('Timed out waiting for chat tab to become ready.');
  }
  async function launchFreshChatWithPrompt({ promptText, sourceTabHost = '', targetUrl = '', nextSectorNum = 2, autoServe = true, autoRecover = true, triedModels = null, triedOverflowUrls = null, originalTask = '', preferredModel = '' }) {
    let host = sourceTabHost;
    if (!host) {
      try {
        const cur = await chatTab();
        if (cur?.url) host = new URL(cur.url).hostname;
      } catch {}
    }
    const rawTarget = String(targetUrl || '').trim();
    let targetNorm = '';
    if (rawTarget) {
      targetNorm = normalizeSupportedChatUrl(rawTarget);
      if (!targetNorm) throw Error('Target chat URL must be a supported HTTPS AI chat URL.');
    }
    const destinationUrl = targetNorm || sites.freshChatUrl?.(host) || 'https://aistudio.google.com/prompts/new_chat';
    let targetHost = host;
    try { targetHost = new URL(destinationUrl).hostname; } catch {}

    let newTab = null;
    if (targetNorm && typeof chrome?.tabs?.query === 'function') {
      try {
        const existingTabs = await chrome.tabs.query({ currentWindow: true });
        const match = (existingTabs || []).find(t => t?.id && t.url && normalizeSupportedChatUrl(t.url) === targetNorm);
        if (match) {
          if (typeof chrome?.tabs?.update === 'function') {
            try { await chrome.tabs.update(match.id, { active: true }); } catch {}
          }
          newTab = match;
        }
      } catch {}
    }
    if (!newTab) {
      if (typeof chrome?.tabs?.create !== 'function') {
        throw Error('Opening fresh tabs is unavailable in this browser context.');
      }
      newTab = await chrome.tabs.create({ url: destinationUrl, active: true });
    }
    if (!newTab?.id) throw Error('Could not open a fresh chat tab.');
    const { tab } = await waitForTabReady(newTab.id, 30_000);
    if (preferredModel && targetHost === 'aistudio.google.com') {
      try { await agentOnTab(tab.id, 'switchModel', { candidates: [preferredModel], triedModels: [] }, tab, { rpcTimeoutMs: 6000 }); } catch {}
    }
    const outbound = withColabGuidance(promptText, [], { full: true });
    const fillRes = await agentOnTab(tab.id, 'fill', { prompt: outbound, autoSend: true, rejectNonEmptyDraft: false, appendTaskMarker: false }, tab, { rpcTimeoutMs: 15_000 });
    if (!fillRes?.ok || fillRes?.sendFailed) {
      throw Error(fillRes?.error || 'Could not submit continuation prompt in the fresh chat tab.');
    }
    if (autoServe || autoRecover) {
      await startSessionOnTab(tab.id, { serveFiles: autoServe, recoverErrors: autoRecover, knownTab: tab });
      const ns = sessions.get(tab.id);
      if (ns) {
        ns.sectorNum = nextSectorNum;
        ns.autoSawGenerating = true;
        ns.justStarted = false;
        if (preferredModel) ns.currentModel = preferredModel;
        markAutoPromptSent(ns, outbound, null, { freshChat: true, ...(preferredModel ? { modelOverride: preferredModel } : {}) });
        if (originalTask) ns.lastOriginalTask = originalTask;
        if (triedModels) for (const m of triedModels) ns.triedModels.add(m);
        if (triedOverflowUrls) for (const u of triedOverflowUrls) ns.triedOverflowUrls.add(u);
        if (targetNorm) ns.triedOverflowUrls.add(targetNorm);
        if (isViewing(tab.id)) updateAutoMeta();
      }
    }
    return tab;
  }
  async function recoverCrashedTab(session, runId, reason = 'tab_error') {
    const tabId = session.tabId;
    if (!session.recoverErrors || !gset.tabAutoReload || session.tabReloadRetries >= 3 || typeof chrome?.tabs?.reload !== 'function') {
      return false;
    }
    let tab = null;
    try { tab = await chrome.tabs.get(tabId); } catch { tab = null; }
    if (!tab?.id || (tab.url && !sites.isSupported(tab.url))) return false;

    session.tabReloadRetries += 1;
    const attempt = session.tabReloadRetries;
    diagLog.warn('auto.tab_reload_start', { tabId, attempt, reason, usedTokens: session.lastTokenUsage?.used || 0 });
    session.phase = `Reloading hung/crashed tab (${attempt}/3)…`;
    notifyView(tabId, `Chat tab stopped responding (${reason}) — auto-reloading (${attempt}/3)…`, 'warn', 'retrying');
    if (isViewing(tabId)) updateAutoMeta();

    try {
      await chrome.tabs.reload(tabId);
      const { st } = await waitForTabReady(tabId, 30_000);
      if (runId !== session.runId || !isActiveState(session.state)) return true;
      session.lastGenProgressKey = st.genProgressKey || '';
      session.lastGenProgressAt = Date.now();
      session.retryAt = 0;
      session.pendingErrorFp = '';
      diagLog.info('auto.tab_reloaded', { tabId, attempt, reason, hasReply: Boolean(st.hasReply), generating: Boolean(st.generating) });

      if (attempt >= 2 && gset.autoRollover && (st.tokenUsage?.used || session.lastTokenUsage?.used || 0) >= 200_000 && dir) {
        const nextSector = (session.sectorNum || 1) + 1;
        const promptText = openHandoffPane({
          folder: dir.name,
          originalTask: st.originalTask || session.lastOriginalTask,
          sentFiles: getAllSentFiles(session),
          pendingRequests: session.deferredRequests,
          latestReplyText: st.replyText || session.lastReplyText,
          usedTokens: st.tokenUsage?.used || session.lastTokenUsage?.used || 0,
          limitTokens: st.tokenUsage?.limit || DEFAULT_TOKEN_LIMIT,
          sectorNum: nextSector,
          quotaNote: 'Auto-rolled over to a fresh chat after repeated browser renderer hangs (RESULT_CODE_HUNG) in the previous tab.',
          reason: 'crash_rollover'
        }, tabId);
        try {
          await launchFreshChatWithPrompt({
            promptText,
            sourceTabHost: session.tabHost,
            nextSectorNum: nextSector,
            autoServe: session.serveFiles,
            autoRecover: session.recoverErrors,
            triedModels: session.triedModels,
            originalTask: st.originalTask || session.lastOriginalTask,
            preferredModel: session.currentModel
          });
          stopSession(tabId, 'done', `Rolled over to Sector ${nextSector} in fresh chat after renderer hang.`, 'ok', { keepColab: true });
          return true;
        } catch {}
      }

      const fp = st.replyFingerprint || '';
      if (!st.generating && st.hasReply && fp && session.handledReplies.has(fp) && !st.draftNonEmpty) {
        const resume = withColabGuidance(RESUME_PROMPT);
        session.lastResumePrompt = resume;
        const fillRes = await agentOnTab(tabId, 'fill', { prompt: resume, autoSend: true, rejectNonEmptyDraft: true, appendTaskMarker: false });
        if (fillRes?.ok && !fillRes?.sendFailed && !fillRes?.draftBlocked) {
          markAutoPromptSent(session, resume, st);
          session.autoSawGenerating = true;
          session.phase = 'Reloaded — resumed generation…';
          notifyView(tabId, `Reloaded crashed tab (${attempt}/3) and resumed without replaying prior command.`, 'ok');
          if (isViewing(tabId)) updateAutoMeta();
          scheduleAutoPoll(session, runId);
          return true;
        }
      }
      session.phase = 'Reloaded — resuming watch…';
      notifyView(tabId, `Reloaded crashed tab (${attempt}/3). Auto-serve & Auto-recover remain active.`, 'ok');
      if (isViewing(tabId)) updateAutoMeta();
      scheduleAutoPoll(session, runId);
      return true;
    } catch (reloadErr) {
      diagLog.warn('auto.tab_reload_failed', { tabId, attempt, error: reloadErr?.message || String(reloadErr) });
      return false;
    }
  }
  async function syncPanelToTab(nextTabId) {
    if (nextTabId == null || nextTabId === viewedTabId) return;
    const prev = activeSession();
    if (prev && handoffTabId === viewedTabId && !$('handoff-pane').hidden) {
      prev.handoffData = { ...(prev.handoffData || {}), promptText: $('handoff-prompt').value, targetUrl: $('handoff-target-url').value };
    }
    if (prev && execTabId === prev.tabId && execItems.length) {
      prev.execData = {
        items: execItems,
        batch: (execBatchPrefix || execBatchSuffix)
          ? { contextPrompt: execBatchPrefix, deferredPrompt: execBatchSuffix }
          : (prev.execData?.batch || null)
      };
    }
    viewedTabId = nextTabId;
    if (requestsTabId != null) clearRequests();
    if (execTabId != null) clearExecRequests({ keepSession: true });
    if (stagedReply?.tabId != null) clearReview();
    if (handoffTabId != null) { handoffTabId = null; $('handoff-pane').hidden = true; }
    const next = sessions.get(nextTabId) || null;
    $('auto-toggle').checked = !!(next && next.serveFiles && isActiveState(next.state));
    $('auto-recover').checked = !!(next && next.recoverErrors && isActiveState(next.state));
    updateAutoMeta();
    if (next?.requestsData) {
      await showRequests(next.requestsData.asked, next.requestsData.classified, next.requestsData.askedDirs, nextTabId, next.requestsData.askedRags || []);
    }
    if (next?.execData?.items?.length) {
      await showExecRequests(next.execData.items, nextTabId, next.execData.items, next.execData.batch || null);
    }
    if (next?.stagedData) {
      await stageReplyFiles(next.stagedData.files, next.stagedData.replyId, nextTabId);
    }
    if (next?.handoffData) {
      $('handoff-prompt').value = next.handoffData.promptText || '';
      $('handoff-target-url').value = next.handoffData.targetUrl || '';
      $('handoff-pane').hidden = false;
      handoffTabId = nextTabId;
    }
    if (next?.attention && next?.statusMsg) {
      say(next.statusMsg.text, next.statusMsg.tone);
      next.attention = null;
    }
    renderSessionStrip();
    if (lastUsageSummary) renderUsageSummary(lastUsageSummary);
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
      if (session.state === 'quota_wait') {
        const remMs = (session.quotaWaitUntil || 0) - Date.now();
        if (remMs > 0) {
          session.phase = `Quota wait — resumes in ${formatWaitDuration(remMs)}`;
          if (isViewing(tabId)) updateAutoMeta();
          scheduleAutoPoll(session, runId, Math.min(30_000, remMs));
          return;
        }
        session.quotaWaitUntil = 0;
        session.state = 'polling';
        session.errorRetries = 0;
        session.triedModels.clear();
        const resume = withColabGuidance(RESUME_PROMPT);
        session.lastResumePrompt = resume;
        const fillRes = await agentOnTab(tabId, 'fill', { prompt: resume, autoSend: true, rejectNonEmptyDraft: true, appendTaskMarker: false });
        if (stale()) return;
        if (fillRes?.ok && !fillRes?.sendFailed && !fillRes?.draftBlocked) {
          markAutoPromptSent(session, resume, null);
          session.autoSawGenerating = true;
          session.phase = 'Quota restored — resumed…';
          diagLog.info('auto.quota_resumed', { tabId, sectorNum: session.sectorNum });
          notifyView(tabId, 'Quota wait finished — automatically resumed chat.', 'ok');
          if (isViewing(tabId)) updateAutoMeta();
          scheduleAutoPoll(session, runId);
          return;
        }
        stopSession(tabId, 'paused', 'Quota wait ended, but could not auto-submit resume prompt. Use Resume saved sector below.', 'warn', { attention: 'handoff', keepColab: false });
        return;
      }

      const draftCandidate = session.recoverErrors && colabWorkspaceEnabled() ? session.lastResumePrompt : '';
      const lastSentCandidate = session.lastAutoSentPrompt || '';
      const st = await agentOnTab(tabId, 'status', {
        inventoryPaths: cachedInventoryPaths, sawGeneration: session.autoSawGenerating,
        ...(draftCandidate ? { draftCandidate } : {}),
        ...(lastSentCandidate ? { lastSentCandidate } : {})
      });
      if (stale()) return;
      if (!st.generating && st.draftNonEmpty && st.draftMatchesLastSent === true && lastSentCandidate) {
        const at = session.activeUsageTurn;
        const turnConfirmed = !at || at.sawGenerating === true ||
          (st.replyId != null && at.sentReplyId != null && st.replyId !== at.sentReplyId) ||
          Boolean(st.replyFingerprint && at.sentReplyFingerprint && st.replyFingerprint !== at.sentReplyFingerprint);
        if (turnConfirmed) {
          try {
            const clr = await agentOnTab(tabId, 'clearDraft', { expected: lastSentCandidate });
            if (stale()) return;
            if (clr?.cleared) {
              st.draftNonEmpty = false;
              st.draftText = '';
              st.draftMatchesLastSent = false;
              session.lastAutoSentPrompt = '';
              diagLog.info('auto.stale_draft_cleared', { tabId });
            }
          } catch {}
        }
      }
      session.tabErrorRetries = 0;
      session.waitingForTabAccess = false;
      if (stale()) return;
      if (busy) { scheduleAutoPoll(session, runId); return; }

      const tokenUsage = st.tokenUsage || { used: 0, limit: DEFAULT_TOKEN_LIMIT, source: 'estimated' };
      session.lastTokenUsage = tokenUsage;
      if (st.currentModel) session.currentModel = st.currentModel;
      if (st.usageMeta) session.lastUsageMeta = st.usageMeta;
      if (st.originalTask) session.lastOriginalTask = st.originalTask;
      if (st.replyText) session.lastReplyText = st.replyText;
      if (isViewing(tabId)) updateAutoMeta();

      const reqs = st.requests || [], dirReqs = st.dirRequests || [];
      const ragReqs = $('opt-rag').checked && Array.isArray(st.ragRequests) ? st.ragRequests : [];
      const execReqs = Array.isArray(st.execRequests)
        ? st.execRequests.filter(x => x.target === 'colab' || $('opt-exec').checked)
        : [];
      const fingerprint = st.hasReply
        ? (st.replyFingerprint || `${st.replyId ?? ''}:${reqs.length}:${dirReqs.length}:${ragReqs.length}:${execReqs.length}:${(st.replyText || '').length}`)
        : '';
      // Pre-send grace: if user enabled Auto-serve while still composing a draft (with no active requests to serve yet),
      // ignore the stale prior reply and wait for them to send their draft.
      if (session.justStarted && st.draftNonEmpty && !st.generating && st.hasReply && !reqs.length && !dirReqs.length && !ragReqs.length && !execReqs.length && !st.replyError) {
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
        resetPendingExec(session);
        resetPendingEmpty(session);
        session.retryAt = 0;
        session.pendingErrorFp = '';
        if (session.state === 'retry_countdown') session.state = 'polling';
        session.autoSawGenerating = true;
        captureUsagePreReply(session, st);
        const progressKey = st.genProgressKey || `${st.replyText?.length || 0}:${tokenUsage.used}`;
        const now = Date.now();
        if (!session.lastGenProgressAt || session.lastGenProgressKey !== progressKey) {
          session.lastGenProgressKey = progressKey;
          session.lastGenProgressAt = now;
          session.genStallRecoveries = 0;
        }
        const genStallMs = (Number(gset.genStallMin) || 0) * 60_000;
        if (genStallMs > 0 && session.recoverErrors && (now - session.lastGenProgressAt) >= genStallMs) {
          diagLog.warn('auto.gen_stalled', { tabId, quietMs: now - session.lastGenProgressAt, recoveries: session.genStallRecoveries, progressKey });
          session.lastGenProgressAt = now;
          session.genStallRecoveries += 1;
          let stoppedOk = false;
          try {
            const stopRes = await agentOnTab(tabId, 'stopGeneration', {}, null, { rpcTimeoutMs: 5000 });
            stoppedOk = Boolean(stopRes?.ok);
          } catch {}
          if (stale()) return;
          if (!stoppedOk || session.genStallRecoveries >= 2) {
            if (await recoverCrashedTab(session, runId, 'hung_generation')) return;
          } else {
            notifyView(tabId, `Generation appeared hung for ${gset.genStallMin}m — clicked Stop to recover…`, 'warn', 'retrying');
            scheduleAutoPoll(session, runId, 2000);
            return;
          }
        }
        session.phase = 'AI generating…';
        if (isViewing(tabId)) updateAutoMeta();
        renderSessionStrip();
        scheduleAutoPoll(session, runId);
        return;
      }
      session.lastGenProgressAt = 0;
      session.lastGenProgressKey = '';

      // Error detection & Auto-recovery (works for both Auto-serve and standalone Error-recover)
      const errorAlreadyHandled = !!(fingerprint && session.handledReplies.has(fingerprint));
      if (st.replyError && !reqs.length && !dirReqs.length && !ragReqs.length && !execReqs.length && !errorAlreadyHandled) {
        const errType = st.replyErrorType || 'retryable';
        const errSource = st.replyErrorSource || 'unknown';
        const isSoftEmptyErr = errSource === 'empty_turn' || errSource === 'missing_reply';
        if (isSoftEmptyErr) {
          const emptyKey = `${errSource}:${st.replyId ?? ''}`;
          const nowMs = Date.now();
          const emptyGraceMs = st.tabHidden === true ? EMPTY_TURN_HIDDEN_GRACE_MS : EMPTY_TURN_GRACE_MS;
          if (session.pendingEmptyKey !== emptyKey || !session.pendingEmptySince) {
            session.pendingEmptyKey = emptyKey;
            session.pendingEmptySince = nowMs;
            diagLog.info('auto.empty_wait', { tabId, source: errSource, replyId: st.replyId ?? null, graceMs: emptyGraceMs, tabHidden: Boolean(st.tabHidden) });
          }
          const waitedMs = nowMs - session.pendingEmptySince;
          if (waitedMs < emptyGraceMs && !session.retryAt) {
            const remSec = Math.ceil((emptyGraceMs - waitedMs) / 1000);
            session.phase = st.tabHidden === true
              ? `Waiting for background tab reply… (${remSec}s)`
              : `Waiting for reply body… (${remSec}s)`;
            if (isViewing(tabId)) updateAutoMeta();
            scheduleAutoPoll(session, runId, Math.min(1000, emptyGraceMs - waitedMs));
            return;
          }
        } else {
          resetPendingEmpty(session);
        }
        if (errType === 'quota') {
          finishUsageTurn(session, 'quota', st, { errorSnippet: st.replyError, resetMs: st.replyErrorResetMs, replyFingerprint: fingerprint });
          if (st.currentModel) session.triedModels.add(st.currentModel.toLowerCase());
          const candidates = String(gset.quotaFallbackModels || '').split(',').map(x => x.trim()).filter(Boolean);
          if (session.recoverErrors && gset.quotaAutoSwitch && session.tabHost === 'aistudio.google.com' && candidates.length) {
            try {
              const sw = await agentOnTab(tabId, 'switchModel', { candidates, triedModels: [...session.triedModels] }, null, { rpcTimeoutMs: 10_000 });
              if (stale()) return;
              if (sw?.ok && sw.model) {
                session.triedModels.add(sw.model.toLowerCase());
                session.currentModel = sw.model;
                session.errorRetries = 0;
                session.retryAt = 0;
                session.pendingErrorFp = '';
                diagLog.warn('auto.quota_model_switch', { tabId, from: sw.previousModel || '', to: sw.model, error: st.replyError });
                const resume = withColabGuidance(RESUME_PROMPT);
                session.lastResumePrompt = resume;
                const fillRes = await agentOnTab(tabId, 'fill', { prompt: resume, autoSend: true, rejectNonEmptyDraft: true, appendTaskMarker: false });
                if (stale()) return;
                if (fillRes?.ok && !fillRes?.sendFailed && !fillRes?.draftBlocked) {
                  if (fingerprint) { session.handledReplies.add(fingerprint); void persistHandledReply(fingerprint); }
                  markAutoPromptSent(session, resume, st, { modelOverride: sw.model });
                  session.autoSawGenerating = true;
                  session.phase = `Switched to ${sw.model} — continuing…`;
                  notifyView(tabId, `Daily quota hit — auto-switched model to ${sw.model} and resumed.`, 'ok');
                  if (isViewing(tabId)) updateAutoMeta();
                  scheduleAutoPoll(session, runId);
                  return;
                }
              }
            } catch (swErr) {
              diagLog.warn('auto.quota_switch_failed', { tabId, error: swErr?.message || String(swErr) });
            }
          }
          const resetMs = Number(st.replyErrorResetMs) || 0;
          const resetNote = resetMs > 0 ? ` (resets in ~${formatWaitDuration(resetMs)})` : '';
          let curTabUrl = '';
          try {
            const curTab = typeof chrome?.tabs?.get === 'function' ? await chrome.tabs.get(tabId) : null;
            if (curTab?.url) curTabUrl = curTab.url;
          } catch {}
          if (stale()) return;
          const curNormUrl = normalizeSupportedChatUrl(curTabUrl);
          if (curNormUrl) session.triedOverflowUrls.add(curNormUrl);
          const overflowList = parseOverflowChatUrls(gset.overflowChatUrls);
          const nextOverflowUrl = (session.recoverErrors && gset.quotaAutoOverflowUrl)
            ? (overflowList.find(u => !session.triedOverflowUrls.has(u)) || '')
            : '';
          const nextSector = (session.sectorNum || 1) + 1;
          let handoffPromptText = '';
          if (dir) {
            handoffPromptText = openHandoffPane({
              folder: dir.name,
              originalTask: st.originalTask || session.lastOriginalTask,
              sentFiles: getAllSentFiles(session),
              pendingRequests: session.deferredRequests,
              latestReplyText: st.replyText || session.lastReplyText,
              usedTokens: tokenUsage.used,
              limitTokens: tokenUsage.limit || DEFAULT_TOKEN_LIMIT,
              sectorNum: nextSector,
              quotaNote: `Paused due to model daily quota${resetNote}. Resume on another account/model or after quota resets.`,
              reason: nextOverflowUrl ? 'quota_overflow' : 'quota_exhausted',
              sourceUrl: curNormUrl || curTabUrl,
              targetUrl: nextOverflowUrl
            }, tabId);
          }
          if (fingerprint) { session.handledReplies.add(fingerprint); void persistHandledReply(fingerprint); }
          if (nextOverflowUrl && handoffPromptText) {
            session.triedOverflowUrls.add(nextOverflowUrl);
            try {
              const newTab = await launchFreshChatWithPrompt({
                promptText: handoffPromptText,
                sourceTabHost: session.tabHost,
                targetUrl: nextOverflowUrl,
                nextSectorNum: nextSector,
                autoServe: session.serveFiles,
                autoRecover: session.recoverErrors,
                triedModels: null,
                triedOverflowUrls: session.triedOverflowUrls,
                originalTask: st.originalTask || session.lastOriginalTask,
                preferredModel: ''
              });
              diagLog.warn('auto.quota_overflow_rotated', { fromTabId: tabId, toTabId: newTab.id, targetUrl: nextOverflowUrl, sectorNum: nextSector });
              stopSession(tabId, 'done', `Daily quota hit — rotated to Sector ${nextSector} on fresh-quota URL (keeping Colab alive).`, 'ok', { keepColab: true });
              return;
            } catch (ovErr) {
              diagLog.warn('auto.quota_overflow_failed', { tabId, targetUrl: nextOverflowUrl, error: ovErr?.message || String(ovErr) });
            }
          }
          if (session.recoverErrors && gset.quotaAutoWaitReset && resetMs > 0) {
            stopColabOwnedBestEffort('quota_wait');
            session.state = 'quota_wait';
            session.quotaWaitUntil = Date.now() + resetMs + 60_000;
            session.phase = `Quota wait — resumes in ${formatWaitDuration(resetMs)}`;
            diagLog.warn('auto.quota_wait', { tabId, resetMs, error: st.replyError });
            notifyView(tabId, `Quota exhausted${resetNote}. Sector handoff saved below; will auto-resume when quota resets.`, 'warn', 'handoff');
            if (isViewing(tabId)) updateAutoMeta();
            scheduleAutoPoll(session, runId, Math.min(30_000, resetMs));
            return;
          }
          diagLog.warn('auto.quota_pause', { tabId, resetMs, triedModels: [...session.triedModels], error: st.replyError });
          stopSession(tabId, 'paused', `Daily quota exhausted${resetNote}. Sector handoff saved below — switch model/account and click "Open fresh chat & resume".`, 'warn', { attention: 'handoff', keepColab: false });
          return;
        }
        if (!session.recoverErrors || errType === 'fatal' || session.errorRetries >= MAX_ERROR_RETRIES) {
          const waitedMs = isSoftEmptyErr && session.pendingEmptySince ? (Date.now() - session.pendingEmptySince) : undefined;
          diagLog.warn('auto.error_pause', { tabId, errType, source: errSource, error: st.replyError, hasReply: !!st.hasReply, replyId: st.replyId ?? null, retries: session.errorRetries, ...(waitedMs !== undefined ? { waitedMs } : {}) });
          if (fingerprint) { session.handledReplies.add(fingerprint); void persistHandledReply(fingerprint); }
          let errMsg;
          if (errType === 'fatal') errMsg = `Auto-serve paused: fatal chat error (${st.replyError}).`;
          else if (session.recoverErrors && session.errorRetries >= MAX_ERROR_RETRIES) errMsg = `Auto-recover paused: max retries (${MAX_ERROR_RETRIES}) reached (${st.replyError}).`;
          else if (session.state === 'awaiting_wrap_up') errMsg = `Auto-serve paused: wrap-up failed (${st.replyError}).`;
          else errMsg = `Auto-serve paused: chat returned an error (${st.replyError}).`;
          // Keep the owned Colab runtime alive across transient chat failures so a
          // multi-hour run can continue once the user/AI resumes; explicit stop only.
          const errOutcome = /safety|blocked|prohibited|policy/i.test(String(st.replyError || '')) ? 'safety' : 'error';
          finishUsageTurn(session, errOutcome, st, { errorSnippet: st.replyError });
          stopSession(tabId, 'paused', errMsg, 'warn', { attention: 'paused', keepColab: true });
          return;
        }
        const resumeDraft = String(st.draftText || '').replace(/\s+/g, ' ').trim();
        const matchingResume = resumeDraft === RESUME_PROMPT ? RESUME_PROMPT
          : draftCandidate && st.draftMatches === true ? draftCandidate : '';
        if (st.draftNonEmpty && !matchingResume) {
          session.retryAt = 0;
          session.phase = 'Error — holding (unsent draft)';
          notifyView(tabId, `Error detected (${st.replyError}) — holding because chat box has unsent draft.`, 'warn', 'paused');
          if (isViewing(tabId)) updateAutoMeta();
          scheduleAutoPoll(session, runId);
          return;
        }
        const delayMs = getRecoverDelayMs();
        const errFp = fingerprint || ('err:' + errSource + ':' + st.replyError);
        if (!session.retryAt || session.pendingErrorFp !== errFp) {
          session.retryAt = Date.now() + delayMs;
          session.pendingErrorFp = errFp;
          session.retryErrorMsg = st.replyError;
          diagLog.warn('auto.error_detected', { tabId, errType, source: errSource, error: st.replyError, hasReply: !!st.hasReply, replyId: st.replyId ?? null, delayMs, nextAttempt: session.errorRetries + 1 });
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
        const resume = st.draftNonEmpty ? matchingResume : withColabGuidance(RESUME_PROMPT);
        session.lastResumePrompt = resume;
        const fillRes = await agentOnTab(tabId, 'fill', { prompt: resume, autoSend: true, rejectNonEmptyDraft: true, appendTaskMarker: false });
        if (stale()) return;
        if (fillRes?.draftBlocked) {
          const retryOutcome = /safety|blocked|prohibited|policy/i.test(String(st.replyError || '')) ? 'safety' : 'error';
          finishUsageTurn(session, retryOutcome, st, { errorSnippet: st.replyError });
          stopSession(tabId, 'paused', 'Auto-recover paused: chat box has unsent draft text.', 'warn', { attention: 'paused' });
          return;
        }
        if (fillRes?.sendFailed || !fillRes?.ok) {
          const retryOutcome = /safety|blocked|prohibited|policy/i.test(String(st.replyError || '')) ? 'safety' : 'error';
          finishUsageTurn(session, retryOutcome, st, { errorSnippet: st.replyError });
          pauseAfterAutoFill(tabId, fillRes, 'Auto-recover paused: ' + (fillRes?.error || 'could not submit continue prompt.'));
          return;
        }
        if (fingerprint) session.handledReplies.add(fingerprint);
        resetPendingEmpty(session);
        session.errorRetries += 1;
        session.retryAt = 0;
        session.pendingErrorFp = '';
        session.state = 'polling';
        const retryOutcome = /safety|blocked|prohibited|policy/i.test(String(st.replyError || '')) ? 'safety' : 'error';
        finishUsageTurn(session, retryOutcome, st, { errorSnippet: st.replyError });
        markAutoPromptSent(session, resume, st);
        session.autoSawGenerating = true;
        session.phase = `Resumed (${session.errorRetries}/${MAX_ERROR_RETRIES}) — waiting…`;
        diagLog.warn('auto.recover', { tabId, attempt: session.errorRetries, max: MAX_ERROR_RETRIES, source: errSource, error: st.replyError, hasReply: !!st.hasReply, replyId: st.replyId ?? null });
        notifyView(tabId, `Auto-recovered (${session.errorRetries}/${MAX_ERROR_RETRIES}): sent "${RESUME_PROMPT}".`, 'ok');
        if (isViewing(tabId)) updateAutoMeta();
        scheduleAutoPoll(session, runId);
        return;
      }

      // No error on this poll: a transient/stale error (e.g. tab in background, DOM mid-render) must not
      // leave an elapsed countdown behind that would fire "continue" instantly on the next flicker.
      if (canCloseUsageTurnOk(session.activeUsageTurn, st, fingerprint)) {
        finishUsageTurn(session, 'ok', st);
      }
      if (session.retryAt || session.pendingErrorFp) {
        session.retryAt = 0;
        session.pendingErrorFp = '';
        if (session.state === 'retry_countdown') session.state = 'polling';
      } else {
        resetPendingEmpty(session);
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
        void persistHandledReply(fingerprint);
        const nextSector = (session.sectorNum || 1) + 1;
        const promptText = openHandoffPane({
          folder: dir.name,
          originalTask: st.originalTask || session.lastOriginalTask,
          sentFiles: getAllSentFiles(session),
          pendingRequests: session.deferredRequests,
          latestReplyText: st.replyText || session.lastReplyText,
          usedTokens: tokenUsage.used,
          limitTokens: tokenUsage.limit || DEFAULT_TOKEN_LIMIT,
          sectorNum: nextSector,
          reason: gset.autoRollover ? 'sector_rollover' : 'wrap_up'
        }, tabId);
        if (gset.autoRollover && !st.files?.length && typeof chrome?.tabs?.create === 'function') {
          try {
            const newTab = await launchFreshChatWithPrompt({
              promptText,
              sourceTabHost: session.tabHost,
              nextSectorNum: nextSector,
              autoServe: session.serveFiles,
              autoRecover: session.recoverErrors,
              triedModels: session.triedModels,
              originalTask: st.originalTask || session.lastOriginalTask,
              preferredModel: session.currentModel
            });
            diagLog.info('auto.sector_rollover', { fromTabId: tabId, toTabId: newTab.id, sectorNum: nextSector, usedTokens: tokenUsage.used });
            stopSession(tabId, 'done', `Sector ${session.sectorNum || 1} rolled over cleanly to Sector ${nextSector} in a fresh chat.`, 'ok', { keepColab: true });
            return;
          } catch (rollErr) {
            diagLog.warn('auto.sector_rollover_fallback', { tabId, error: rollErr?.message || String(rollErr) });
          }
        }
        stopSession(tabId, 'done', st.files?.length
          ? 'Wrap-up reply received and staged for review. Continuation prompt is ready below.'
          : 'Wrap-up reply received. Continuation prompt is ready below.', 'ok', { attention: 'handoff' });
        return;
      }

      if (execReqs.length > 0) {
        resetPendingDone(session);
        resetPendingReq(session);
        // Unconditionally wait for the reply fingerprint to stay unchanged across
        // SETTLE_POLLS consecutive polls (~3s) so mid-stream/flushing RUN_CMD or
        // RUN_CODE blocks are never executed truncated.
        if (session.pendingExecFingerprint !== fingerprint) {
          session.pendingExecFingerprint = fingerprint;
          session.pendingExecPolls = 1;
          session.phase = 'Settling command…';
          diagLog.debug('auto.exec_settle', { tabId, count: execReqs.length, poll: 1, fp: fingerprint });
          if (isViewing(tabId)) updateAutoMeta();
          scheduleAutoPoll(session, runId);
          return;
        }
        if (session.pendingExecPolls < SETTLE_POLLS) {
          session.pendingExecPolls += 1;
          session.phase = 'Settling command…';
          diagLog.debug('auto.exec_settle', { tabId, count: execReqs.length, poll: session.pendingExecPolls, fp: fingerprint });
          if (isViewing(tabId)) updateAutoMeta();
          scheduleAutoPoll(session, runId);
          return;
        }
        resetPendingExec(session);
        session.execNudgeCount = 0;
        const evaluatedExec = await evaluateExecItems(execReqs);
        if (stale()) return;
        const safeExecItems = evaluatedExec.filter(x => x.risk !== 'risky');
        const flaggedExecItems = evaluatedExec.filter(x => x.risk === 'risky');
        const flaggedCount = flaggedExecItems.length;
        const execKey = it => it.fp || execFingerprint(it.kind, it.lang, it.code);
        const repeatFlagged = flaggedExecItems.some(x => session.seenDeferredExecKeys.has(execKey(x)));
        const hasOtherReqs = reqs.length > 0 || dirReqs.length > 0 || ragReqs.length > 0;
        const allColab = evaluatedExec.length > 0 && evaluatedExec.every(x => x.target === 'colab');
        const colabEnabledNow = $('opt-colab')?.checked ?? false;
        const canAutoRun = (allColab ? colabEnabledNow : ($('opt-exec').checked || (colabEnabledNow && evaluatedExec.some(x => x.target === 'colab'))))
          && $('opt-exec-auto').checked && !st.draftNonEmpty && session.rounds < MAX_AUTO_ROUNDS && !repeatFlagged;

        if (canAutoRun) {
          let mixedClassified = null;
          let mixedFoundFiles = [];
          let mixedFoundDirs = [];
          let mixedFoundRags = [];
          let contextPrompt = '';
          if (hasOtherReqs) {
            const allowPossibleSecrets = Boolean($('opt-auto-send-secrets')?.checked);
            mixedClassified = await classifyRequests(reqs, dirReqs, ragReqs);
            if (stale()) return;
            const mixedSecretRows = mixedClassified.filter(r => r.state === 'secret');
            if (mixedSecretRows.length && !allowPossibleSecrets) {
              session.requestsData = { asked: reqs, classified: mixedClassified, askedDirs: dirReqs, askedRags: ragReqs };
              session.execData = { items: evaluatedExec };
              if (isViewing(tabId)) {
                await showRequests(reqs, mixedClassified, dirReqs, tabId, ragReqs);
                await showExecRequests(execReqs, tabId, evaluatedExec);
              }
              if (stale()) return;
              session.handledReplies.add(fingerprint);
              stopSession(tabId, 'paused', 'Auto-serve paused: requested file may contain a secret. Review and send manually below.', 'warn', { attention: 'paused' });
              return;
            }
            if (mixedSecretRows.length) {
              diagLog.warn('auto.secret_override_sent', { tabId, count: mixedSecretRows.length, files: mixedSecretRows.map(r => r.path) });
            }
            mixedFoundFiles = mixedClassified.filter(r => r.kind === 'file' && (r.state === 'found' || (allowPossibleSecrets && r.state === 'secret'))).map(r => ({
              path: r.startLine ? `${r.path}:${r.startLine}-${r.endLine}` : r.path,
              filePath: r.path,
              fullContent: r.fullContent,
              isSlice: !!r.startLine,
              content: r.content
            }));
            mixedFoundDirs = mixedClassified.filter(r => r.kind === 'dir' && r.state === 'found').map(r => r.dirListing);
            for (const r of mixedClassified.filter(x => x.kind === 'rag' && x.state === 'found')) {
              if (stale()) return;
              session.phase = 'Running RAG_SEARCH…';
              if (isViewing(tabId)) updateAutoMeta();
              try {
                const res = await hostRequest('ragSearch', {
                  query: r.query,
                  folder: dir?.name || '',
                  cwd: $('exec-root').value.trim() || undefined,
                  rerank: true,
                  top: 12,
                  candidates: 80
                }, { timeoutMs: 65_000 });
                hostInstalled = true;
                mixedFoundRags.push({ query: r.query, stdout: res.stdout, durationMs: res.durationMs, truncated: res.truncated });
              } catch (e) {
                mixedFoundRags.push({ query: r.query, error: e.message || String(e) });
              }
            }
            const mixedUnavailable = mixedClassified.filter(r => r.kind === 'file' && (r.state === 'missing' || r.state === 'blocked')).map(r => ({ path: r.spec || r.path, reason: r.note }));
            const mixedUnavailableDirs = mixedClassified.filter(r => r.kind === 'dir' && (r.state === 'missing' || r.state === 'blocked')).map(r => ({ path: r.spec || r.path, reason: r.note }));
            if (mixedFoundFiles.length || mixedFoundDirs.length || mixedFoundRags.length || mixedUnavailable.length || mixedUnavailableDirs.length) {
              contextPrompt = buildContext({ folder: dir.name, files: mixedFoundFiles, dirs: mixedFoundDirs, ragResults: mixedFoundRags, followUp: true, unavailable: mixedUnavailable, unavailableDirs: mixedUnavailableDirs, execEnabled: $('opt-exec').checked, ragEnabled: $('opt-rag').checked });
            }
          }

          const preThresholdTokens = getThresholdTokens();
          if (tokenUsage.used + estimateTokens(contextPrompt) >= preThresholdTokens) {
            const deferredExecLabels = evaluatedExec.map(it => it.kind === 'cmd' ? 'RUN_CMD: ' + it.code.slice(0, 120) : `RUN_CODE: ${it.lang}`);
            session.deferredRequests = [...reqs, ...dirReqs.map(d => 'LIST_DIR: ' + d), ...ragReqs.map(q => 'RAG_SEARCH: ' + q), ...deferredExecLabels];
            session.execData = { items: evaluatedExec };
            if (hasOtherReqs && mixedClassified) {
              session.requestsData = { asked: reqs, classified: mixedClassified, askedDirs: dirReqs, askedRags: ragReqs };
            }
            if (st.files?.length) {
              session.stagedData = { files: st.files, replyId: st.replyId };
              if (isViewing(tabId)) {
                await stageReplyFiles(st.files, st.replyId, tabId);
                if (stale()) return;
              }
            }
            const wrapUp = buildWrapUpPrompt({
              usedTokens: tokenUsage.used,
              limitTokens: tokenUsage.limit || DEFAULT_TOKEN_LIMIT,
              pendingRequests: session.deferredRequests,
              originalTask: session.lastOriginalTask,
              sectorNum: session.sectorNum || 1,
              branch: gitAutoState?.isAutoBranch ? gitAutoState.branch : '',
              commitCount: gitAutoState?.isAutoBranch ? (Number(gitAutoState.autoCommitCount) || 0) : 0,
              isSectorRollover: Boolean(gset.autoRollover)
            });
            const wrapPrompt = withColabGuidance(wrapUp);
            const fillRes = await agentOnTab(tabId, 'fill', { prompt: wrapPrompt, autoSend: true, rejectNonEmptyDraft: true });
            if (stale()) return;
            if (fillRes?.ok && !fillRes?.sendFailed && !fillRes?.draftBlocked) {
              markAutoPromptSent(session, wrapPrompt, st);
              if (fingerprint) session.handledReplies.add(fingerprint);
              session.state = 'awaiting_wrap_up';
              session.phase = 'Waiting for wrap-up…';
              notifyView(tabId, 'Near token limit — sent wrap-up prompt; waiting for final reply...', 'info');
              if (isViewing(tabId)) updateAutoMeta();
              scheduleAutoPoll(session, runId);
              return;
            }
            if (fingerprint) session.handledReplies.add(fingerprint);
            pauseAfterAutoFill(tabId, fillRes, 'Auto-serve paused: ' + (fillRes?.error || 'near token limit, could not send wrap-up prompt.'));
            return;
          }

          let execApplyRes = null;
          if ($('opt-auto-apply').checked && st.files?.length) {
            session.phase = 'Auto-applying edits…';
            if (isViewing(tabId)) updateAutoMeta();
            execApplyRes = await autoApplyReplyFiles(session, tabId, st);
            if (stale()) return;
            if (execApplyRes?.paused) {
              session.handledReplies.add(fingerprint);
              stopSession(tabId, 'paused', 'Auto-apply paused: ' + execApplyRes.error, 'warn', { attention: 'paused' });
              return;
            }
          }

          const results = [];
          const cwd = $('exec-root').value.trim() || undefined;
          let hostErr = null;
          let colabStartFailed = false;
          let colabSyncFailed = false;
          let colabGuardStopped = false;
          for (let i = 0; i < safeExecItems.length; i++) {
            if (stale()) return;
            const it = safeExecItems[i];
            session.phase = `Auto-running ${i + 1}/${safeExecItems.length}…`;
            if (isViewing(tabId)) updateAutoMeta();
            const failedDependency = it.target !== 'colab' ? ''
              : colabGuardStopped && it.kind !== 'colab_stop' ? 'COLAB_GUARD_STOP'
              : colabStartFailed && (it.kind === 'colab_sync' || it.kind === 'cmd' || it.kind === 'code') ? 'COLAB_START'
              : colabSyncFailed && (it.kind === 'cmd' || it.kind === 'code') ? 'COLAB_SYNC' : '';
            if (failedDependency) {
              it.result = failedColabResult(failedDependency === 'COLAB_GUARD_STOP'
                ? 'Skipped because an earlier Colab step in this batch was stopped by a runtime guard (stall/timeout/CU cap).'
                : `Skipped because the earlier ${failedDependency} in this batch failed.`);
              results.push({ kind: it.kind, lang: it.lang, code: it.code, target: 'colab', ...it.result });
              continue;
            }
            try {
              let res;
              if (it.target === 'colab') {
                const cs = getColabSettings();
                const initialAction = it.kind === 'colab_start' ? 'colab_start' : it.kind === 'colab_sync' ? 'colab_sync' : it.kind === 'colab_stop' ? 'colab_stop' : 'colab_exec';
                const opId = beginColabOp(initialAction);
                const setColabAction = (action, progress = undefined) => setColabOpAction(opId, action, progress);
                const onColabProgress = ev => updateColabOpProgress(opId, ev);
                const colabRun = () => it.kind === 'colab_sync'
                  ? hostRequest('colabSync', { ...cs, folder: dir?.name || '', cwd }, { timeoutMs: COLAB_SYNC_TIMEOUT_MS })
                  : (setColabAction('colab_exec', makeColabExecProgress(it.code)), hostRequest('colabExec', {
                    kind: it.kind === 'code' ? 'python' : 'cmd',
                    ...(it.kind === 'code' ? { lang: it.lang } : {}),
                    code: it.code,
                    ...cs,
                    timeoutSec: colabExecTimeoutSec(),
                    stallSec: colabExecStallSec(),
                    progress: true
                  }, { timeoutMs: colabExecRpcTimeoutMs(), onEvent: onColabProgress }));
                const colabSyncResult = r => ({
                  exitCode: 0,
                  durationMs: r.ms || 0,
                  cwd: '/content/work',
                  stdout: r.stdout || `Synced ${Math.round((r.sizeBytes || 0) / 1024)} KB to /content/work.`
                });
                const autoStartColab = async () => {
                  const profile = COLAB_PROFILE_LIST.includes(cs.maxProfile) ? cs.maxProfile : 't4';
                  session.phase = 'Auto-starting Colab runtime…';
                  if (isViewing(tabId)) updateAutoMeta();
                  setColabAction('colab_start', null);
                  diagLog.info('colab.auto_start', { profile, trigger: it.kind, reason: 'no_owned_runtime' });
                  let sr;
                  try {
                    sr = await hostRequest('colabStart', { profile, progress: true, ...cs, folder: dir?.name || '', cwd }, { timeoutMs: colabStartTimeoutMs(), onEvent: onColabProgress });
                  } catch (se) {
                    colabStartFailed = true;
                    it.result = summarizeColabFailure('colab_start', se);
                    results.push({ kind: 'colab_start', lang: 'colab', code: profile, target: 'colab', ...it.result });
                    return false;
                  }
                  colabStartFailed = false;
                  if (!sr?.reused) clearColabSyncState();
                  results.push({
                    kind: 'colab_start',
                    lang: 'colab',
                    code: sr.profile || profile,
                    target: 'colab',
                    exitCode: 0,
                    durationMs: sr.ms || 0,
                    cwd: '/content/work',
                    stdout: formatColabStartResult(sr, profile)
                  });
                  await refreshColabStatus({ silent: true });
                  return true;
                };
                try {
                  if (it.kind === 'colab_start') {
                    setColabAction('colab_start', null);
                    const r = await hostRequest('colabStart', { profile: it.code, progress: true, ...cs, folder: dir?.name || '', cwd }, { timeoutMs: colabStartTimeoutMs(), onEvent: onColabProgress });
                    colabStartFailed = false;
                    if (!r?.reused) clearColabSyncState();
                    res = { exitCode: 0, durationMs: r.ms || 0, cwd: '/content/work', stdout: formatColabStartResult(r, it.code) };
                  } else if (it.kind === 'colab_sync') {
                    let r;
                    try {
                      r = await colabRun();
                    } catch (e) {
                      if (!/no owned Colab session|not tracked as running/i.test(e?.message || '') || cs.colabEnabled !== true) throw e;
                      if (!(await autoStartColab())) {
                        it.result = failedColabResult('Skipped because the earlier COLAB_START in this batch failed.');
                        results.push({ kind: it.kind, lang: it.lang, code: it.code, target: 'colab', ...it.result });
                        continue;
                      }
                      setColabAction('colab_sync', null);
                      r = await colabRun();
                    }
                    colabSyncFailed = false;
                    markColabSynced(r?.session);
                    res = colabSyncResult(r);
                  } else if (it.kind === 'colab_stop') {
                    const r = await hostRequest('colabStop', { ownedAll: true, force: true, reason: 'model_request' }, { timeoutMs: 40_000 });
                    clearColabSyncState();
                    res = { exitCode: 0, durationMs: 0, cwd: '/content/work', stdout: r.stopped?.length ? `Stopped ${r.stopped.length} owned Colab runtime(s).` : 'No owned runtimes running.' };
                  } else {
                    try {
                      res = await colabRun();
                    } catch (e) {
                      if (!/no owned Colab session|not tracked as running/i.test(e?.message || '') || cs.colabEnabled !== true) throw e;
                      if (!(await autoStartColab())) {
                        it.result = failedColabResult('Skipped because the earlier COLAB_START in this batch failed.');
                        results.push({ kind: it.kind, lang: it.lang, code: it.code, target: 'colab', ...it.result });
                        continue;
                      }
                      session.phase = 'Auto-syncing workspace to Colab…';
                      if (isViewing(tabId)) updateAutoMeta();
                      setColabAction('colab_sync', null);
                      try {
                        const sy = await hostRequest('colabSync', { ...cs, folder: dir?.name || '', cwd }, { timeoutMs: COLAB_SYNC_TIMEOUT_MS });
                        markColabSynced(sy?.session);
                        results.push({ kind: 'colab_sync', lang: 'colab', code: 'COLAB_SYNC', target: 'colab', ...colabSyncResult(sy) });
                      } catch (se) {
                        colabSyncFailed = true;
                        const syncFail = summarizeColabFailure('colab_sync', se);
                        results.push({ kind: 'colab_sync', lang: 'colab', code: 'COLAB_SYNC', target: 'colab', ...syncFail });
                        it.result = failedColabResult('Skipped because the earlier COLAB_SYNC in this batch failed.');
                        results.push({ kind: it.kind, lang: it.lang, code: it.code, target: 'colab', ...it.result });
                        continue;
                      }
                      res = await colabRun();
                    }
                  }
                } finally {
                  endColabOp(opId);
                  await refreshColabStatus({ silent: true });
                }
              } else {
                res = await hostRequest('exec', {
                  kind: it.kind,
                  lang: it.lang,
                  command: it.kind === 'cmd' ? it.code : undefined,
                  code: it.kind === 'code' ? it.code : undefined,
                  folder: dir?.name || '',
                  cwd,
                  timeoutMs: gset.execTimeoutSec * 1000
                });
                if (!res.hostError && !isLikelyReadOnlyLocalExec(it)) markColabLocalDirty();
              }
              hostInstalled = true;
              it.result = res;
              results.push({
                kind: it.kind,
                lang: it.lang,
                code: it.code,
                target: it.target || 'local',
                session: res.session || '',
                exitCode: res.exitCode,
                durationMs: res.durationMs,
                timedOut: res.timedOut,
                killed: res.killed,
                cwd: res.cwd,
                stdout: res.stdout,
                stderr: res.stderr,
                truncated: res.truncated
              });
            } catch (e) {
              if (it.target === 'colab') {
                if (it.kind === 'colab_start') colabStartFailed = true;
                if (it.kind === 'colab_sync') colabSyncFailed = true;
                it.result = summarizeColabFailure(it.kind, e);
                if (it.result.guardStopped || e?.reply?.guardBlocked || e?.reply?.stalled || e?.reply?.timedOut) {
                  colabGuardStopped = true;
                  colabSyncFailed = true;
                  clearColabSyncState();
                }
                results.push({ kind: it.kind, lang: it.lang, code: it.code, target: 'colab', ...it.result });
                continue;
              }
              hostErr = e;
              break;
            }
          }
          if (stale()) return;
          const deferredPrompt = flaggedExecItems.length
            ? [
                'EXEC_DEFERRED (blocked by local safety guard — NOT executed right now):',
                ...flaggedExecItems.map(it => {
                  const label = String(it.code || '').replace(/\r?\n/g, ' ').trim();
                  const short = label.length > 220 ? label.slice(0, 220) + '…' : label;
                  const why = it.reasons?.length ? ` (${it.reasons.join('; ')})` : '';
                  return `- ${it.kind === 'cmd' ? 'RUN_CMD' : `RUN_CODE:${it.lang}`}: ${short}${why}`;
                }),
                '',
                'Do NOT retry these right now; move on using what you have.'
              ].join('\n')
            : '';
          if (!hostErr && (results.length > 0 || deferredPrompt || contextPrompt || execApplyRes?.feedbackPrompt)) {
            const execPrompt = results.length > 0 ? formatPanelExecBatch(results) : '';
            const combined = [execApplyRes?.feedbackPrompt, contextPrompt, execPrompt, deferredPrompt].filter(Boolean).join('\n\n');
            const outbound = withColabGuidance(combined, results);
            const allowPossibleSecrets = Boolean($('opt-auto-send-secrets')?.checked);
            const hasSecret = secret.test(outbound);
            const holdForSecretMatch = hasSecret && !allowPossibleSecrets;
            if (hasSecret && allowPossibleSecrets) {
              diagLog.warn('auto.secret_override_sent', { tabId, source: 'exec_output' });
            }
            const tooBig = bytes(outbound) > LIMIT;
            const thresholdTokens = getThresholdTokens();
            const projectedTokens = tokenUsage.used + estimateTokens(outbound);
            if (!holdForSecretMatch && !tooBig && projectedTokens >= thresholdTokens) {
              session.deferredRequests = [...reqs, ...dirReqs.map(d => 'LIST_DIR: ' + d), ...ragReqs.map(q => 'RAG_SEARCH: ' + q)];
              const savedBatch = { contextPrompt, deferredPrompt, combined, hasSecret, resultCount: results.length };
              session.execData = { items: evaluatedExec, batch: savedBatch };
              if (hasOtherReqs && mixedClassified) {
                session.requestsData = { asked: reqs, classified: mixedClassified, askedDirs: dirReqs, askedRags: ragReqs };
              }
              if (isViewing(tabId)) {
                if (hasOtherReqs && mixedClassified) await showRequests(reqs, mixedClassified, dirReqs, tabId, ragReqs);
                await showExecRequests(execReqs, tabId, evaluatedExec, savedBatch);
              }
              if (stale()) return;
              const wrapUp = buildWrapUpPrompt({
                usedTokens: tokenUsage.used,
                limitTokens: tokenUsage.limit || DEFAULT_TOKEN_LIMIT,
                pendingRequests: session.deferredRequests,
                originalTask: session.lastOriginalTask,
                sectorNum: session.sectorNum || 1,
                branch: gitAutoState?.isAutoBranch ? gitAutoState.branch : '',
                commitCount: gitAutoState?.isAutoBranch ? (Number(gitAutoState.autoCommitCount) || 0) : 0,
                isSectorRollover: Boolean(gset.autoRollover)
              });
              const wrapPrompt = withColabGuidance(wrapUp);
              const fillWrap = await agentOnTab(tabId, 'fill', { prompt: wrapPrompt, autoSend: true, rejectNonEmptyDraft: true });
              if (stale()) return;
              if (fillWrap?.ok && !fillWrap?.sendFailed && !fillWrap?.draftBlocked) {
                session.lastAutoSentPrompt = wrapPrompt;
                recordUsageTurnSent(session, wrapPrompt, st);
                session.handledReplies.add(fingerprint);
                void persistHandledReply(fingerprint);
                session.state = 'awaiting_wrap_up';
                session.phase = 'Waiting for wrap-up…';
                notifyView(tabId, 'Near token limit — saved command output below and sent wrap-up prompt…', 'info');
                if (isViewing(tabId)) updateAutoMeta();
                scheduleAutoPoll(session, runId);
                return;
              }
              if (fillWrap?.sendFailed) {
                session.handledReplies.add(fingerprint);
                pauseAfterAutoFill(tabId, fillWrap, 'Auto-run paused: ' + (fillWrap.error || 'could not submit wrap-up prompt.') + ' Command output is saved below.');
                return;
              }
            }
            let fillRes;
            if (!holdForSecretMatch && !tooBig) {
              fillRes = await agentOnTab(tabId, 'fill', { prompt: outbound, autoSend: true, rejectNonEmptyDraft: true, appendTaskMarker: false });
              if (stale()) return;
              if (fillRes?.ok && !fillRes?.sendFailed && !fillRes?.draftBlocked) {
                markAutoPromptSent(session, outbound, st);
                session.handledReplies.add(fingerprint);
                void persistHandledReply(fingerprint);
                session.rounds += 1;
                session.errorRetries = 0;
                session.execNudgeCount = 0;
                session.sentCount += results.length + mixedFoundFiles.length + mixedFoundDirs.length + mixedFoundRags.length;
                if (mixedFoundFiles.length) {
                  for (const f of mixedFoundFiles) {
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
                }
                for (const it of flaggedExecItems) {
                  session.seenDeferredExecKeys.add(execKey(it));
                }
                session.execData = null;
                if (hasOtherReqs) {
                  const mixedReqKey = JSON.stringify([
                    ...[...new Set(reqs.map(p => 'F:' + pathKey(p)))].sort(),
                    ...[...new Set(dirReqs.map(d => 'D:' + pathKey(d)))].sort(),
                    ...[...new Set(ragReqs.map(q => 'R:' + q.toLowerCase()))].sort()
                  ]);
                  session.seenRequestKeys.add(mixedReqKey);
                  session.requestsData = null;
                }
                if (st.files?.length && !execApplyRes) {
                  session.stagedData = { files: st.files, replyId: st.replyId };
                  if (isViewing(tabId)) {
                    await stageReplyFiles(st.files, st.replyId, tabId);
                    if (stale()) return;
                  }
                }
                if (execApplyRes?.stopTooManyFailures) {
                  stopSession(tabId, 'paused', `Auto-apply paused after ${MAX_AUTO_APPLY_FAILURES} consecutive failed edit turns.`, 'warn', { attention: 'paused' });
                  return;
                }
                session.autoSawGenerating = true;
                session.phase = 'Waiting for reply…';
                if (flaggedExecItems.length) {
                  diagLog.warn('auto.exec_deferred', {
                    tabId,
                    deferred: flaggedExecItems.length,
                    ran: results.length,
                    items: flaggedExecItems.map(it => ({
                      kind: it.kind,
                      lang: it.lang,
                      preview: String(it.code || '').replace(/\r?\n/g, ' ').slice(0, 140),
                      reasons: Array.isArray(it.reasons) ? it.reasons.join('; ') : String(it.reasons || '')
                    }))
                  });
                }
                diagLog.info('auto.exec_sent', { tabId, count: results.length, deferred: flaggedExecItems.length, files: mixedFoundFiles.length, dirs: mixedFoundDirs.length, rags: mixedFoundRags.length, round: session.rounds });
                const extraItems = mixedFoundFiles.length + mixedFoundDirs.length + mixedFoundRags.length;
                const parts = [];
                if (execApplyRes?.applied?.length) parts.push(`applied ${execApplyRes.applied.length} file${execApplyRes.applied.length === 1 ? '' : 's'}`);
                if (results.length) parts.push(`ran ${results.length} guarded command${results.length === 1 ? '' : 's'}`);
                if (extraItems) parts.push(`sent ${extraItems} item${extraItems === 1 ? '' : 's'}`);
                if (flaggedExecItems.length) parts.push(`deferred ${flaggedExecItems.length} blocked command${flaggedExecItems.length === 1 ? '' : 's'}`);
                notifyView(tabId, `Auto-${parts.join(', ')}.`, flaggedExecItems.length ? 'warn' : 'ok');
                if (isViewing(tabId)) updateAutoMeta();
                scheduleAutoPoll(session, runId);
                return;
              }
            }
            const savedBatch = { contextPrompt, deferredPrompt, combined, hasSecret, resultCount: results.length };
            session.execData = { items: evaluatedExec, batch: savedBatch };
            if (hasOtherReqs && mixedClassified) {
              session.requestsData = { asked: reqs, classified: mixedClassified, askedDirs: dirReqs, askedRags: ragReqs };
            }
            if (isViewing(tabId)) {
              if (hasOtherReqs && mixedClassified) await showRequests(reqs, mixedClassified, dirReqs, tabId, ragReqs);
              await showExecRequests(execReqs, tabId, evaluatedExec, savedBatch);
            }
            if (stale()) return;
            session.handledReplies.add(fingerprint);
            pauseAfterAutoFill(tabId, fillRes, holdForSecretMatch
              ? 'Auto-run paused: possible secret found in command output. Review before sending.'
              : tooBig
              ? 'Auto-run paused: combined command output exceeds 2 MB.'
              : 'Auto-run paused: ' + (fillRes?.error || 'could not auto-submit output.') + ' Review and send below.');
            return;
          }
          if (hostErr && results.length === 0 && /Another command is already running/i.test(hostErr.message || '')) {
            session.phase = 'Waiting for busy host…';
            if (isViewing(tabId)) updateAutoMeta();
            scheduleAutoPoll(session, runId, 2000);
            return;
          }
          session.execData = { items: evaluatedExec };
          if (hasOtherReqs && mixedClassified) {
            session.requestsData = { asked: reqs, classified: mixedClassified, askedDirs: dirReqs, askedRags: ragReqs };
          }
          if (isViewing(tabId)) {
            if (hasOtherReqs && mixedClassified) await showRequests(reqs, mixedClassified, dirReqs, tabId, ragReqs);
            await showExecRequests(execReqs, tabId, evaluatedExec);
          }
          session.handledReplies.add(fingerprint);
          stopSession(tabId, 'paused', `Auto-run paused: ${hostErr?.message || 'local host error.'}`, 'warn', { attention: 'paused' });
          return;
        }

        if (hasOtherReqs) {
          const execClassified = await classifyRequests(reqs, dirReqs, ragReqs);
          if (stale()) return;
          session.requestsData = { asked: reqs, classified: execClassified, askedDirs: dirReqs, askedRags: ragReqs };
          if (isViewing(tabId)) await showRequests(reqs, execClassified, dirReqs, tabId, ragReqs);
        }
        session.execData = { items: evaluatedExec };
        if (isViewing(tabId)) await showExecRequests(execReqs, tabId, evaluatedExec);
        session.handledReplies.add(fingerprint);
        const flagNote = repeatFlagged
          ? ` (repeated blocked command — paused to prevent a loop)`
          : flaggedCount > 0
          ? ` (${flaggedCount} flagged by guard — review reason below)`
          : '';
        stopSession(tabId, 'paused', `Auto-serve paused: AI requested running ${execReqs.length} command/code block${execReqs.length === 1 ? '' : 's'}${flagNote}.`, 'warn', { attention: 'paused' });
        return;
      }

      if (reqs.length === 0 && dirReqs.length === 0 && ragReqs.length === 0) {
        resetPendingExec(session);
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
        if ($('opt-exec').checked && st.oversizedExec) {
          if (st.files?.length) {
            session.stagedData = { files: st.files, replyId: st.replyId };
            if (isViewing(tabId)) {
              await stageReplyFiles(st.files, st.replyId, tabId);
              if (stale()) return;
            }
          }
          if (fingerprint) session.handledReplies.add(fingerprint);
          stopSession(tabId, 'paused', 'Auto-serve paused: RUN_CODE: block exceeds the 500 KB limit and was not executed.', 'warn', { attention: 'paused' });
          return;
        }
        if ($('opt-exec').checked && st.hasUnparsedExec) {
          if (session.execNudgeCount >= MAX_EXEC_NUDGES) {
            if (st.files?.length) {
              session.stagedData = { files: st.files, replyId: st.replyId };
              if (isViewing(tabId)) {
                await stageReplyFiles(st.files, st.replyId, tabId);
                if (stale()) return;
              }
            }
            session.handledReplies.add(fingerprint);
            stopSession(tabId, 'paused', `Auto-serve paused: chat emitted unparsed RUN_CODE: outside a fenced code block after ${MAX_EXEC_NUDGES} nudges.` + (st.files?.length ? ' Review staged changes below.' : ''), 'warn', { attention: 'paused' });
            return;
          }
          if (st.draftNonEmpty) {
            session.handledReplies.add(fingerprint);
            stopSession(tabId, 'paused', 'Auto-serve paused: unparsed RUN_CODE: detected, but chat box has an unsent draft.', 'warn', { attention: 'paused' });
            return;
          }
          if (session.rounds < MAX_AUTO_ROUNDS) {
            const nudgePrompt = withColabGuidance(EXEC_NUDGE_PROMPT);
            const fillRes = await agentOnTab(tabId, 'fill', { prompt: nudgePrompt, autoSend: true, rejectNonEmptyDraft: true, appendTaskMarker: false });
            if (stale()) return;
            if (fillRes?.ok && !fillRes?.sendFailed && !fillRes?.draftBlocked) {
              session.lastAutoSentPrompt = nudgePrompt;
              recordUsageTurnSent(session, nudgePrompt, st);
              session.handledReplies.add(fingerprint);
              session.execNudgeCount += 1;
              session.rounds += 1;
              session.autoSawGenerating = true;
              session.phase = 'Waiting for reply…';
              diagLog.warn('auto.exec_nudge', { tabId, attempt: session.execNudgeCount, round: session.rounds });
              notifyView(tabId, `Unparsed RUN_CODE: detected — nudged chat to re-emit inside a fenced block (${session.execNudgeCount}/${MAX_EXEC_NUDGES}).`, 'warn');
              if (isViewing(tabId)) updateAutoMeta();
              scheduleAutoPoll(session, runId);
              return;
            }
            session.handledReplies.add(fingerprint);
            pauseAfterAutoFill(tabId, fillRes, 'Auto-serve paused: ' + (fillRes?.error || 'unparsed RUN_CODE: detected, but could not send nudge message.'));
            return;
          }
          if (fingerprint) session.handledReplies.add(fingerprint);
          stopSession(tabId, 'paused', `Auto-serve paused: reached maximum of ${MAX_AUTO_ROUNDS} rounds with unparsed RUN_CODE: remaining.`, 'warn', { attention: 'paused' });
          return;
        }
        if (st.files?.length && $('opt-auto-apply').checked) {
          session.phase = 'Auto-applying edits…';
          if (isViewing(tabId)) updateAutoMeta();
          const applyRes = await autoApplyReplyFiles(session, tabId, st);
          if (stale()) return;
          if (applyRes?.paused) {
            session.handledReplies.add(fingerprint);
            stopSession(tabId, 'paused', 'Auto-apply paused: ' + applyRes.error, 'warn', { attention: 'paused' });
            return;
          }
          if (applyRes?.stopTooManyFailures) {
            session.handledReplies.add(fingerprint);
            stopSession(tabId, 'paused', `Auto-apply paused after ${MAX_AUTO_APPLY_FAILURES} consecutive failed edit turns. Last failure: ${applyRes.failed.map(f => f.path).join(', ')}`, 'warn', { attention: 'paused' });
            return;
          }
          if (applyRes && (applyRes.applied.length > 0 || applyRes.failed.length > 0 || applyRes.skipped.length > 0)) {
            const feedback = withColabGuidance(applyRes.feedbackPrompt);
            if (tokenUsage.used + estimateTokens(feedback) >= getThresholdTokens()) {
              const wrapUp = buildWrapUpPrompt({
                usedTokens: tokenUsage.used,
                limitTokens: tokenUsage.limit || DEFAULT_TOKEN_LIMIT,
                pendingRequests: session.deferredRequests,
                originalTask: session.lastOriginalTask,
                sectorNum: session.sectorNum || 1,
                branch: gitAutoState?.isAutoBranch ? gitAutoState.branch : '',
                commitCount: gitAutoState?.isAutoBranch ? (Number(gitAutoState.autoCommitCount) || 0) : 0,
                isSectorRollover: Boolean(gset.autoRollover)
              });
              const wrapPrompt = withColabGuidance(wrapUp);
              const fillWrap = await agentOnTab(tabId, 'fill', { prompt: wrapPrompt, autoSend: true, rejectNonEmptyDraft: true });
              if (stale()) return;
              if (fillWrap?.ok && !fillWrap?.sendFailed && !fillWrap?.draftBlocked) {
                session.lastAutoSentPrompt = wrapPrompt;
                recordUsageTurnSent(session, wrapPrompt, st);
                session.handledReplies.add(fingerprint);
                session.state = 'awaiting_wrap_up';
                session.phase = 'Waiting for wrap-up…';
                notifyView(tabId, `Auto-applied ${applyRes.applied.length} file(s); near token limit, sent wrap-up prompt…`, 'info');
                if (isViewing(tabId)) updateAutoMeta();
                scheduleAutoPoll(session, runId);
                return;
              }
              if (fillWrap?.sendFailed) {
                session.handledReplies.add(fingerprint);
                pauseAfterAutoFill(tabId, fillWrap, 'Auto-serve paused: ' + (fillWrap.error || 'near token limit, could not send wrap-up prompt.'));
                return;
              }
            }
            if (st.draftNonEmpty) {
              session.handledReplies.add(fingerprint);
              stopSession(tabId, 'paused', `Auto-applied ${applyRes.applied.length} file(s); paused because chat box has an unsent draft.`, 'warn', { attention: 'paused' });
              return;
            }
            if (session.rounds >= MAX_AUTO_ROUNDS) {
              session.handledReplies.add(fingerprint);
              stopSession(tabId, 'paused', `Auto-serve paused: reached maximum of ${MAX_AUTO_ROUNDS} rounds after auto-applying edits.`, 'warn', { attention: 'paused' });
              return;
            }
            const fillRes = await agentOnTab(tabId, 'fill', { prompt: feedback, autoSend: true, rejectNonEmptyDraft: true, appendTaskMarker: false });
            if (stale()) return;
            if (fillRes?.ok && !fillRes?.sendFailed && !fillRes?.draftBlocked) {
              session.lastAutoSentPrompt = feedback;
              recordUsageTurnSent(session, feedback, st);
              session.handledReplies.add(fingerprint);
              void persistHandledReply(fingerprint);
              session.rounds += 1;
              session.errorRetries = 0;
              session.execNudgeCount = 0;
              session.autoSawGenerating = true;
              session.phase = 'Waiting for reply…';
              const shaNote = applyRes.commitSha ? ` (${applyRes.commitSha})` : '';
              const failNote = applyRes.failed.length ? `, ${applyRes.failed.length} failed` : '';
              const skipNote = applyRes.skipped.length ? `, ${applyRes.skipped.length} skipped` : '';
              notifyView(tabId, `Auto-applied ${applyRes.applied.length} file${applyRes.applied.length === 1 ? '' : 's'}${shaNote}${failNote}${skipNote} (round ${session.rounds}).`, applyRes.failed.length ? 'warn' : 'ok');
              if (isViewing(tabId)) updateAutoMeta();
              scheduleAutoPoll(session, runId);
              return;
            }
            session.handledReplies.add(fingerprint);
            pauseAfterAutoFill(tabId, fillRes, `Auto-applied ${applyRes.applied.length} file(s), but could not send result to chat.` + (fillRes?.error ? ' ' + fillRes.error : ''));
            return;
          }
          session.handledReplies.add(fingerprint);
          session.execNudgeCount = 0;
          stopSession(tabId, 'done', 'Auto-serve complete: all proposed file edits already matched disk.', 'ok', { attention: 'done' });
          return;
        }
        if (st.files?.length) {
          session.stagedData = { files: st.files, replyId: st.replyId };
          if (isViewing(tabId)) {
            await stageReplyFiles(st.files, st.replyId, tabId);
            if (stale()) return;
          }
        }
        session.handledReplies.add(fingerprint);
        session.execNudgeCount = 0;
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
        ...[...new Set(dirReqs.map(d => 'D:' + pathKey(d)))].sort(),
        ...[...new Set(ragReqs.map(q => 'R:' + q.toLowerCase()))].sort()
      ]);
      if (session.seenRequestKeys.has(reqKey)) {
        const dupClassified = await classifyRequests(reqs, dirReqs, ragReqs);
        if (stale()) return;
        session.requestsData = { asked: reqs, classified: dupClassified, askedDirs: dirReqs, askedRags: ragReqs };
        if (isViewing(tabId)) await showRequests(reqs, dupClassified, dirReqs, tabId, ragReqs);
        stopSession(tabId, 'paused', 'Auto-serve paused: AI repeated a previous request batch.', 'warn', { attention: 'paused' });
        return;
      }

      const classified = await classifyRequests(reqs, dirReqs, ragReqs);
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

      const allowPossibleSecrets = Boolean($('opt-auto-send-secrets')?.checked);
      const secretRows = classified.filter(r => r.state === 'secret');
      if (secretRows.length && !allowPossibleSecrets) {
        session.requestsData = { asked: reqs, classified, askedDirs: dirReqs, askedRags: ragReqs };
        if (isViewing(tabId)) await showRequests(reqs, classified, dirReqs, tabId, ragReqs);
        if (stale()) return;
        stopSession(tabId, 'paused', 'Auto-serve paused: requested file may contain a secret. Review and send manually below.', 'warn', { attention: 'paused' });
        return;
      }
      if (secretRows.length) {
        diagLog.warn('auto.secret_override_sent', { tabId, count: secretRows.length, files: secretRows.map(r => r.path) });
      }
      if (st.draftNonEmpty) {
        session.requestsData = { asked: reqs, classified, askedDirs: dirReqs, askedRags: ragReqs };
        if (isViewing(tabId)) await showRequests(reqs, classified, dirReqs, tabId, ragReqs);
        if (stale()) return;
        stopSession(tabId, 'paused', 'Auto-serve paused: chat box has unsent draft text.', 'warn', { attention: 'paused' });
        return;
      }

      const foundFiles = classified.filter(r => r.kind === 'file' && (r.state === 'found' || (allowPossibleSecrets && r.state === 'secret'))).map(r => ({
        path: r.startLine ? `${r.path}:${r.startLine}-${r.endLine}` : r.path,
        filePath: r.path,
        fullContent: r.fullContent,
        isSlice: !!r.startLine,
        content: r.content
      }));
      const foundDirs = classified.filter(r => r.kind === 'dir' && r.state === 'found').map(r => r.dirListing);
      const foundRags = [];
      for (const r of classified.filter(x => x.kind === 'rag' && x.state === 'found')) {
        if (stale()) return;
        session.phase = 'Running RAG_SEARCH…';
        if (isViewing(tabId)) updateAutoMeta();
        try {
          const res = await hostRequest('ragSearch', {
            query: r.query,
            folder: dir?.name || '',
            cwd: $('exec-root').value.trim() || undefined,
            rerank: true,
            top: 12,
            candidates: 80
          }, { timeoutMs: 65_000 });
          hostInstalled = true;
          foundRags.push({ query: r.query, stdout: res.stdout, durationMs: res.durationMs, truncated: res.truncated });
        } catch (e) {
          foundRags.push({ query: r.query, error: e.message || String(e) });
        }
      }
      const unavailable = classified.filter(r => r.kind === 'file' && (r.state === 'missing' || r.state === 'blocked')).map(r => ({ path: r.spec || r.path, reason: r.note }));
      const unavailableDirs = classified.filter(r => r.kind === 'dir' && (r.state === 'missing' || r.state === 'blocked')).map(r => ({ path: r.spec || r.path, reason: r.note }));
      if (foundFiles.length === 0 && foundDirs.length === 0 && foundRags.length === 0 && unavailable.length === 0 && unavailableDirs.length === 0) {
        stopSession(tabId, 'paused', 'Auto-serve paused: no sendable files, folders, or RAG queries in request.', 'warn', { attention: 'paused' });
        return;
      }

      let reqApplyRes = null;
      if (st.files?.length && $('opt-auto-apply').checked) {
        session.phase = 'Auto-applying edits…';
        if (isViewing(tabId)) updateAutoMeta();
        reqApplyRes = await autoApplyReplyFiles(session, tabId, st);
        if (stale()) return;
        if (reqApplyRes?.paused) {
          session.handledReplies.add(fingerprint);
          stopSession(tabId, 'paused', 'Auto-apply paused: ' + reqApplyRes.error, 'warn', { attention: 'paused' });
          return;
        }
        if (reqApplyRes.applied.length > 0) {
          const appliedKeys = new Set(reqApplyRes.applied.map(p => pathKey(p)));
          for (const f of foundFiles) {
            const k = pathKey(f.filePath);
            if (appliedKeys.has(k) && baseline.has(k)) {
              const updated = baseline.get(k);
              f.fullContent = updated;
              f.content = f.isSlice ? f.content : updated;
            }
          }
        }
      }

      const rawContextPrompt = buildContext({ folder: dir.name, files: foundFiles, dirs: foundDirs, ragResults: foundRags, followUp: true, unavailable, unavailableDirs, execEnabled: $('opt-exec').checked, ragEnabled: $('opt-rag').checked });
      const prompt = withColabGuidance(reqApplyRes?.feedbackPrompt ? `${reqApplyRes.feedbackPrompt}\n\n${rawContextPrompt}` : rawContextPrompt);
      if (bytes(prompt) > LIMIT) {
        session.requestsData = { asked: reqs, classified, askedDirs: dirReqs, askedRags: ragReqs };
        if (isViewing(tabId)) await showRequests(reqs, classified, dirReqs, tabId, ragReqs);
        if (stale()) return;
        stopSession(tabId, 'paused', 'Auto-serve paused: requested items exceed 2 MB. Select fewer items manually below.', 'warn', { attention: 'paused' });
        return;
      }

      const thresholdTokens = getThresholdTokens();
      const projectedTokens = tokenUsage.used + estimateTokens(prompt);
      if (projectedTokens >= thresholdTokens) {
        session.deferredRequests = [...reqs, ...dirReqs.map(d => 'LIST_DIR: ' + d), ...ragReqs.map(q => 'RAG_SEARCH: ' + q)];
        const wrapUp = buildWrapUpPrompt({
          usedTokens: tokenUsage.used,
          limitTokens: tokenUsage.limit || DEFAULT_TOKEN_LIMIT,
          pendingRequests: session.deferredRequests,
          originalTask: session.lastOriginalTask,
          sectorNum: session.sectorNum || 1,
          branch: gitAutoState?.isAutoBranch ? gitAutoState.branch : '',
          commitCount: gitAutoState?.isAutoBranch ? (Number(gitAutoState.autoCommitCount) || 0) : 0,
          isSectorRollover: Boolean(gset.autoRollover)
        });
        if (stale()) return;
        if (busy) { scheduleAutoPoll(session, runId); return; }
        const wrapPrompt = withColabGuidance(wrapUp);
        const fillRes = await agentOnTab(tabId, 'fill', { prompt: wrapPrompt, autoSend: true, rejectNonEmptyDraft: true });
        if (stale()) return;
        if (fillRes?.draftBlocked) { stopSession(tabId, 'paused', 'Auto-serve paused: chat box has unsent draft text.', 'warn', { attention: 'paused' }); return; }
        if (fillRes?.sendFailed || !fillRes?.ok) { pauseAfterAutoFill(tabId, fillRes, 'Auto-serve paused: ' + (fillRes?.error || 'could not submit wrap-up prompt.')); return; }
        session.lastAutoSentPrompt = wrapPrompt;
        recordUsageTurnSent(session, wrapPrompt, st);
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
      if (fillRes?.sendFailed || !fillRes?.ok) { pauseAfterAutoFill(tabId, fillRes, 'Auto-serve paused: ' + (fillRes?.error || 'could not submit requested items.')); return; }
      if (busy) { scheduleAutoPoll(session, runId); return; }

      session.lastAutoSentPrompt = prompt;
      recordUsageTurnSent(session, prompt, st);
      session.handledReplies.add(fingerprint);
      void persistHandledReply(fingerprint);
      session.seenRequestKeys.add(reqKey);
      session.rounds += 1;
      session.errorRetries = 0;
      session.sentCount += foundFiles.length + foundDirs.length + foundRags.length;
      if (reqApplyRes?.stopTooManyFailures) {
        stopSession(tabId, 'paused', `Auto-apply paused after ${MAX_AUTO_APPLY_FAILURES} consecutive failed edit turns.`, 'warn', { attention: 'paused' });
        return;
      }
      session.phase = 'Waiting for reply…';
      diagLog.info('auto.sent', { tabId, round: session.rounds, files: foundFiles.length, dirs: foundDirs.length, rags: foundRags.length, unavailable: unavailable.length + unavailableDirs.length });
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
        foundDirs.length && `${foundDirs.length} folder${foundDirs.length === 1 ? '' : 's'}`,
        foundRags.length && `${foundRags.length} RAG ${foundRags.length === 1 ? 'search' : 'searches'}`
      ].filter(Boolean);
      const secretOverrideNote = secretRows.length ? ` (incl. ${secretRows.length} possible-secret match${secretRows.length === 1 ? '' : 'es'})` : '';
      notifyView(tabId, summaryParts.length
        ? `Auto-sent ${summaryParts.join(', ')}${secretOverrideNote} (round ${session.rounds}). Waiting for reply…`
        : `Auto-sent unavailable notice for ${unavailable.length + unavailableDirs.length} item${unavailable.length + unavailableDirs.length === 1 ? '' : 's'} (round ${session.rounds}). Waiting for reply…`, secretRows.length ? 'warn' : 'ok');
      scheduleAutoPoll(session, runId);
    } catch (e) {
      if (stale()) return;
      const isGoneOrUnsupported = Boolean(e.tabGone) || /not a supported AI chat|was closed/i.test(e.message || '');
      const isAccessLoss = !isGoneOrUnsupported && (Boolean(e.access) || /can't reach this tab/i.test(e.message || ''));
      if (isAccessLoss) {
        session.tabErrorRetries += 1;
        const firstAccessLoss = !session.waitingForTabAccess;
        session.waitingForTabAccess = true;
        session.phase = 'Waiting for tab access (focus tab or click Allow)…';
        const delayMs = Math.min(15_000, 2000 * session.tabErrorRetries);
        if (firstAccessLoss) {
          diagLog.warn('auto.tab_wait', { tabId, attempt: session.tabErrorRetries, error: e.message || String(e) });
          notifyView(tabId, 'Tab access lost in background — keeping Auto-serve armed. Focus this tab or click "Allow on AI chats" above to resume.', 'warn', 'retrying');
          updateChatState();
        }
        if (isViewing(tabId)) updateAutoMeta();
        scheduleAutoPoll(session, runId, delayMs);
        return;
      }
      const isTransientTabErr = !isGoneOrUnsupported && (Boolean(e.recoverableTabError) || /did not answer/i.test(e.message || ''));
      if (isTransientTabErr) {
        if (session.recoverErrors && gset.tabAutoReload) {
          if (await recoverCrashedTab(session, runId, e.rpcTimeout ? 'rpc_timeout' : 'tab_unreachable')) return;
        }
        if (session.tabErrorRetries < MAX_TRANSIENT_TAB_RETRIES) {
          session.tabErrorRetries += 1;
          const delayMs = Math.min(10_000, 2000 * session.tabErrorRetries);
          session.phase = `Tab busy — retrying (${session.tabErrorRetries}/${MAX_TRANSIENT_TAB_RETRIES})…`;
          diagLog.warn('auto.tab_retry', { tabId, attempt: session.tabErrorRetries, max: MAX_TRANSIENT_TAB_RETRIES, rpcTimeout: Boolean(e.rpcTimeout), error: e.message || String(e) });
          if (isViewing(tabId)) updateAutoMeta();
          scheduleAutoPoll(session, runId, delayMs);
          return;
        }
      }
      const tone = isGoneOrUnsupported ? 'warn' : 'error';
      stopSession(tabId, 'paused', (isGoneOrUnsupported ? 'Auto-serve stopped: ' : 'Auto-serve paused: ') + e.message, tone, { attention: 'paused', keepColab: false });
    } finally {
      session.inFlight = false;
    }
  }

  async function startSessionOnTab(tabId, { serveFiles = false, recoverErrors = false, preserveCounters = false, knownTab = null } = {}) {
    if (serveFiles) await permission();
    const tab = knownTab || await chrome.tabs.get(tabId);
    await ensureAgent(tab);
    let s = sessions.get(tab.id);
    // A duplicate Auto-serve enable can arrive while the first poll is already running on this tab.
    // Reuse that live session (and its in-flight Colab start) instead of replacing it mid-flight.
    if (serveFiles && !preserveCounters && s && s.serveFiles && isActiveState(s.state)) {
      s.recoverErrors = s.recoverErrors || !!recoverErrors;
      diagLog.info('auto.start_reused', { tabId: tab.id, host: s.tabHost, serveFiles: true, recoverErrors: s.recoverErrors });
      if (!pinnedTab || tab.id === pinnedTab) viewedTabId = tab.id;
      if (isViewing(tab.id)) {
        $('auto-toggle').checked = true;
        $('auto-recover').checked = s.recoverErrors;
        updateAutoMeta();
      }
      renderSessionStrip();
      await pollAutoStep(tab.id);
      return;
    }
    if (!s || !preserveCounters) {
      const lastResumePrompt = s?.lastResumePrompt || '';
      if (s) {
        if (s.activeUsageTurn) finishUsageTurn(s, 'aborted', null);
        s.runId++;
        clearSessionTimer(s);
      }
      s = createSession(tab.id, tab.url ? new URL(tab.url).hostname : 'chat tab');
      s.lastResumePrompt = lastResumePrompt;
      sessions.set(tab.id, s);
      seedSentFilesFromBaseline(s);
      await hydrateHandledReplies(s);
    } else {
      s.runId++;
      clearSessionTimer(s);
      resetPendingDone(s);
      resetPendingReq(s);
      resetPendingEmpty(s);
    }
    s.serveFiles = !!serveFiles;
    s.recoverErrors = !!recoverErrors;
    s.state = 'polling';
    s.phase = s.serveFiles ? 'Watching…' : 'Armed — watching for errors…';
    s.colabStopState = null;
    s.justStarted = s.serveFiles;
    s.attention = null;
    s.requestsData = null;
    s.tabErrorRetries = 0;
    s.waitingForTabAccess = false;
    diagLog.info('auto.start', { tabId: tab.id, host: s.tabHost, serveFiles: s.serveFiles, recoverErrors: s.recoverErrors, preserveCounters });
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
        await stopSession(viewedTabId, 'paused', 'Auto-serve stopped.', 'info', { explicit: true });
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
        if (!s.serveFiles) await stopSession(s.tabId, 'paused', 'Error auto-recover stopped.', 'info', { explicit: true });
        else { updateAutoMeta(); renderSessionStrip(); say('Error auto-recover disabled (Auto-serve still active).', 'info'); }
      }
      return;
    }
    if (s && isActiveState(s.state)) {
      s.recoverErrors = true;
      updateAutoMeta();
      renderSessionStrip();
      say('Error auto-recover enabled for this session.', 'info');
      return;
    }
    if (busy || s?.inFlight) {
      $('auto-recover').checked = false;
      say('Wait for the current action to finish before arming Error auto-recover.', 'warn');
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
    if (viewedTabId != null && sessions.has(viewedTabId)) return stopSession(viewedTabId, 'paused', 'Auto-serve stopped.', 'info', { explicit: true });
    else { $('auto-toggle').checked = false; $('auto-recover').checked = false; updateAutoMeta(); }
  };
  action('build-handoff', async () => {
    if (!dir) throw Error('Link a folder first.');
    let st = null, targetId = viewedTabId, tab = null;
    try {
      const payload = { inventoryPaths: cachedInventoryPaths };
      tab = await chatTab();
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
      limitTokens: tokenUsage.limit || DEFAULT_TOKEN_LIMIT,
      sourceUrl: tab?.url || ''
    }, targetId);
    updateAutoMeta();
    say('Fresh-chat continuation prompt ready below.' + (review.length ? ' Save staged changes above before switching chats.' : ''), 'ok');
  });
  action('copy-handoff', async () => {
    const text = $('handoff-prompt').value;
    if (!text.trim()) throw Error('Nothing to copy.');
    await navigator.clipboard.writeText(withColabGuidance(text, [], { full: true }));
    say('Copied continuation prompt.', 'ok');
  });
  action('fill-handoff', async () => {
    const text = $('handoff-prompt').value;
    if (!text.trim()) throw Error('Nothing to fill.');
    await agent('fill', { ...fillPayload(text, withColabGuidance(text, [], { full: true })), appendTaskMarker: false });
    say('Filled continuation prompt into the current chat draft.', 'ok');
  });
  action('launch-fresh-chat', async () => {
    const text = $('handoff-prompt').value;
    if (!text.trim()) throw Error('Nothing to continue with.');
    const rawTargetUrl = $('handoff-target-url').value.trim();
    if (rawTargetUrl && !normalizeSupportedChatUrl(rawTargetUrl)) {
      throw Error('Target chat URL must be a supported HTTPS AI chat URL.');
    }
    const s = handoffTabId != null ? sessions.get(handoffTabId) : activeSession();
    const nextSector = s?.handoffData?.sectorNum || savedSectorHandoff?.sectorNum || ((s?.sectorNum || 1) + 1);
    const newTab = await launchFreshChatWithPrompt({
      promptText: text,
      sourceTabHost: s?.tabHost || '',
      targetUrl: rawTargetUrl,
      nextSectorNum: nextSector,
      autoServe: Boolean(dir && !needsReconnect),
      autoRecover: true,
      originalTask: s?.lastOriginalTask || savedSectorHandoff?.originalTask || ''
    });
    if (s) { s.handoffData = null; if (s.attention === 'handoff') s.attention = null; }
    handoffTabId = null;
    $('handoff-pane').hidden = true;
    renderSessionStrip();
    say(rawTargetUrl
      ? `Opened target URL (Sector ${nextSector}) and started Auto-serve + Auto-recover.`
      : `Opened fresh chat (Sector ${nextSector}) and started Auto-serve + Auto-recover.`, 'ok');
    return newTab;
  });
  action('resume-here-handoff', async () => {
    const text = $('handoff-prompt').value;
    if (!text.trim()) throw Error('Nothing to continue with.');
    const s = handoffTabId != null ? sessions.get(handoffTabId) : activeSession();
    const nextSector = s?.handoffData?.sectorNum || savedSectorHandoff?.sectorNum || ((s?.sectorNum || 1) + 1);
    const originalTask = s?.lastOriginalTask || savedSectorHandoff?.originalTask || '';
    const targetTab = await chatTab();
    if (!targetTab?.id) throw Error('Open a supported AI chat tab first.');
    await ensureAgent(targetTab);
    const outbound = withColabGuidance(text, [], { full: true });
    const fillRes = await agentOnTab(targetTab.id, 'fill', { prompt: outbound, autoSend: true, rejectNonEmptyDraft: false, appendTaskMarker: false }, targetTab, { rpcTimeoutMs: 15_000 });
    if (!fillRes?.ok || fillRes?.sendFailed) {
      throw Error(fillRes?.error || 'Could not submit continuation prompt in the current chat tab.');
    }
    const autoServe = Boolean(dir && !needsReconnect);
    await startSessionOnTab(targetTab.id, { serveFiles: autoServe, recoverErrors: true, knownTab: targetTab });
    const ns = sessions.get(targetTab.id);
    if (ns) {
      ns.sectorNum = nextSector;
      ns.autoSawGenerating = true;
      ns.justStarted = false;
      ns.handoffData = null;
      markAutoPromptSent(ns, outbound, null, { freshChat: true });
      if (ns.attention === 'handoff') ns.attention = null;
      if (originalTask) ns.lastOriginalTask = originalTask;
      if (isViewing(targetTab.id)) updateAutoMeta();
    }
    if (s && s !== ns) { s.handoffData = null; if (s.attention === 'handoff') s.attention = null; }
    handoffTabId = null;
    $('handoff-pane').hidden = true;
    renderSessionStrip();
    say(autoServe
      ? `Submitted Sector ${nextSector} continuation in this chat and started Auto-serve + Auto-recover.`
      : `Submitted Sector ${nextSector} continuation in this chat and armed Auto-recover.`, 'ok');
    return targetTab;
  });
  $('resume-sector').onclick = async () => {
    const prevPkg = savedSectorHandoff;
    const pkg = await loadSavedHandoff(dir?.name || undefined) || prevPkg;
    if (!pkg?.promptText) return say('No saved sector handoff found for this folder.', 'warn');
    $('handoff-prompt').value = pkg.promptText;
    if (pkg.targetUrl) $('handoff-target-url').value = pkg.targetUrl;
    $('handoff-pane').hidden = false;
    handoffTabId = viewedTabId;
    say(`Loaded saved Sector ${pkg.sectorNum || 2} handoff. Click "Open URL & resume", "Fill & start auto here", or "Fill into chat".`, 'info');
  };
  $('close-handoff').onclick = () => {
    const s = handoffTabId != null ? sessions.get(handoffTabId) : activeSession();
    if (s) { s.handoffData = null; if (s.attention === 'handoff') s.attention = null; }
    handoffTabId = null;
    $('handoff-pane').hidden = true;
    renderSessionStrip();
    if (lastUsageSummary) renderUsageSummary(lastUsageSummary);
  };

  // ---- Diagnostics & logs UI ------------------------------------------------
  function renderDiagnostics() {
    const counts = diagLog.getCounts();
    const sinkState = diagLog.getHostSinkState();
    const sinkLabel = sinkState === true ? 'host log: on' : sinkState === false ? 'host log: offline' : 'host log: standby';
    const fileLabel = hostLogDir ? ` · ${hostLogDir}` : '';
    const warnLabel = counts.bufferedWarn !== counts.warn ? `${counts.bufferedWarn} (${counts.warn} total)` : String(counts.warn);
    const errLabel = counts.bufferedError !== counts.error ? `${counts.bufferedError} (${counts.error} total)` : String(counts.error);
    diagMetaEl.textContent = `${counts.buffered} panel events · ${warnLabel} warn · ${errLabel} err · ${sinkLabel}${fileLabel}`;
    const perf = diagLog.getPerfTable();
    diagPerfEl.replaceChildren();
    if (perf.length) {
      const rows = perf.slice(0, 8).map(p => h('div', { className: 'diag-perf-row' },
        h('span', { className: 'diag-op', text: p.op }),
        h('span', { className: 'diag-num', text: `${p.count}×` }),
        h('span', { className: 'diag-num', text: `avg ${p.avgMs}ms` }),
        h('span', { className: 'diag-num', text: `p95 ${p.p95Ms}ms` }),
        p.errors ? h('span', { className: 'diag-err', text: `${p.errors} err` }) : null));
      diagPerfEl.append(...rows);
    }
    const minLevel = diagErrOnlyInput.checked ? 'warn' : 'debug';
    const combined = [...diagLog.getEntries({ minLevel, limit: 150 }), ...lastDiagHostEntries.filter(e => !diagErrOnlyInput.checked || e.level === 'warn' || e.level === 'error')]
      .sort((a, b) => String(a.ts || '').localeCompare(String(b.ts || '')))
      .slice(-150);
    diagLogEl.replaceChildren();
    if (!combined.length) {
      diagLogEl.textContent = diagErrOnlyInput.checked ? 'No warnings or errors recorded.' : 'No events recorded yet.';
      return;
    }
    const frag = document.createDocumentFragment ? document.createDocumentFragment() : null;
    for (const e of combined) {
      const line = h('div', { className: 'diag-line', 'data-level': e.level || 'info', text: diagLog.formatEntryLine(e) });
      if (frag) frag.append(line);
      else diagLogEl.append(line);
    }
    if (frag) diagLogEl.append(frag);
    diagLogEl.scrollTop = diagLogEl.scrollHeight;
  }
  async function refreshDiagnosticsFromHost() {
    if (typeof chrome?.runtime?.connectNative === 'function' && hostInstalled !== false) {
      try {
        await diagLog.flush();
        const res = await hostRequest('logTail', { source: 'host', limit: 120 }, { timeoutMs: 4000, silent: true });
        hostInstalled = true;
        if (res.logDir) hostLogDir = res.logDir;
        lastDiagHostEntries = Array.isArray(res.entries) ? res.entries : [];
      } catch {}
    }
    renderDiagnostics();
  }
  diagDebugInput.onchange = () => {
    const val = diagDebugInput.checked;
    diagLog.setDebug(val);
    if (store) store.set({ 'prefs:log-debug': val }).catch(() => {});
    diagLog.info('diag.debug_toggle', { enabled: val });
    renderDiagnostics();
  };
  diagErrOnlyInput.onchange = () => renderDiagnostics();
  $('advanced').ontoggle = () => { if ($('advanced').open) void refreshDiagnosticsFromHost(); };
  $('diag-refresh').onclick = () => void refreshDiagnosticsFromHost();
  $('diag-copy').onclick = async () => {
    await refreshDiagnosticsFromHost();
    const report = diagLog.formatReport({
      meta: {
        folder: dir?.name || '(none)',
        hostInstalled: String(hostInstalled),
        hostDcg: String(hostDcg),
        logDir: hostLogDir || '(unavailable)',
        ragEnabled: String($('opt-rag').checked),
        execEnabled: String($('opt-exec').checked),
        execAuto: String($('opt-exec-auto').checked)
      },
      extraEntries: lastDiagHostEntries
    });
    try {
      await navigator.clipboard.writeText(report);
      say('Copied diagnostics report to clipboard.', 'ok');
    } catch (e) {
      say('Could not copy report: ' + (e.message || String(e)), 'warn');
    }
  };
  $('diag-export').onclick = async () => {
    await refreshDiagnosticsFromHost();
    const combined = [...diagLog.getEntries({ limit: 500 }), ...lastDiagHostEntries]
      .sort((a, b) => String(a.ts || '').localeCompare(String(b.ts || '')));
    const jsonl = combined.map(e => JSON.stringify(e)).join('\n') + '\n';
    const blob = new Blob([jsonl], { type: 'application/x-ndjson' });
    const url = URL.createObjectURL(blob);
    const anchor = h('a', { href: url, download: 'prompt-fs-logs-' + new Date().toISOString().replace(/[:.]/g, '-') + '.jsonl' });
    root.append(anchor); anchor.click(); anchor.remove();
    setTimeout(() => URL.revokeObjectURL(url), 10000);
    say(`Exported ${combined.length} log event(s) as JSONL.`, 'ok');
  };
  $('diag-path').onclick = async () => {
    if (!hostLogDir && typeof chrome?.runtime?.connectNative === 'function' && hostInstalled !== false) {
      try {
        const res = await hostRequest('logStats', { limit: 20 }, { timeoutMs: 4000, silent: true });
        if (res.logDir) hostLogDir = res.logDir;
      } catch {}
    }
    const target = hostLogDir || '%APPDATA%\\prompt-fs\\logs';
    try {
      await navigator.clipboard.writeText(target);
      say(`Copied log folder path: ${target}`, 'ok');
    } catch {
      say(`Log folder: ${target}`, 'info');
    }
  };
  $('diag-clear').onclick = async () => {
    diagLog.clear();
    lastDiagHostEntries = [];
    if (typeof chrome?.runtime?.connectNative === 'function' && hostInstalled !== false) {
      try { await hostRequest('logClear', {}, { timeoutMs: 4000, silent: true }); } catch {}
    }
    renderDiagnostics();
    say('Cleared diagnostics logs.', 'info');
  };

  $('usage-refresh').onclick = () => void refreshUsageSummary();
  usageDetailsEl.ontoggle = () => { if (usageDetailsEl.open) void refreshUsageSummary(); };
  promptFs.autoStep = async (tabId = null) => {
    if (tabId != null) return await pollAutoStep(tabId);
    const active = [...sessions.values()].filter(s => isActiveState(s.state));
    await Promise.all(active.map(s => pollAutoStep(s.tabId)));
  };
  loadSession();
  if (hostInstalled !== false) void refreshUsageSummary();
})();
