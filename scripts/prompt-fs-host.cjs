'use strict';
// Chrome/Firefox Native Messaging host for prompt-fs.
// Spawned on demand by the browser over stdio — no background server, no open TCP port.
// Handles: ping, root mapping (setRoot/listRoots), exec, kill, and chunked pxpipe export.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomUUID, createHash } = require('node:crypto');
const { spawn, execFile, execFileSync } = require('node:child_process');
const { isSafeRelativePath, resolvePxpipeBin, runPxpipe, normalizePxpipeModel, defaultPxpipeModel } = require('./pxpipe-shared.cjs');

const HOST_VERSION = '1.5.0';
const DEFAULT_MODEL = defaultPxpipeModel();
const DEFAULT_REPORAG_SCRIPT = String(process.env.REPORAG_SCRIPT || '').trim();
const REPORAG_API_KEY_ENV = String(process.env.REPORAG_API_KEY_ENV || '').trim();
const DEFAULT_TIMEOUT_MS = 240_000;
const COLAB_START_BUDGET_MS = 1_080_000;     // soft total budget (18 min); MIN_ATTEMPTS overrides it
const COLAB_START_MAX_BUDGET_MS = 1_800_000; // hard cap on a requested budget
const COLAB_START_MIN_ATTEMPTS = 5;          // always try at least this many times before reporting failure
const COLAB_START_ATTEMPT_MS = 180_000;      // per `colab new` attempt
const COLAB_START_RETRY_DELAYS_MS = [10_000, 20_000, 30_000, 45_000];
const COLAB_START_NON_RETRYABLE_RE = /not (?:logged|signed) in|unauthenticated|oauth|credentials|permission|forbidden|entitle|subscription|insufficient|quota|unsupported|invalid|unknown (?:option|accelerator)|requires colab pro/i;
const MAX_TIMEOUT_MS = 600_000;
const MAX_OUTPUT_CHARS = 40_000; // combined stdout+stderr preview cap (fits easily inside 1 MB Native Messaging limit)
const EXPORT_CHUNK_BYTES = 512 * 1024; // stay well below Chrome's 1 MB host->extension message limit
const LOG_MAX_BYTES = 2 * 1024 * 1024; // rotate each JSONL log to .1 at 2 MB
const LOG_STR_CAP = 400;
const ANSI_RE = /\x1B\[[0-?]*[ -/]*[@-~]|\x1B\][^\x07\x1B]*(?:\x07|\x1B\\)/g;
const SECRET_SCRUB_RES = [
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/g,
  /((?<!\b(?:has|is))(?:api[_-]?key|secret|password|access[_-]?token|authorization)["']?\s*[:=]\s*["']?(?:(?:bearer|basic)\s+)?|\bbearer\s+)(?!\[REDACTED\])([^\s"',;}{]{8,})/gi,
  /\b(?:ghp_|gho_|ghu_|ghs_|sk_live_|sk_test_|sk-|AKIA|AIza)[A-Za-z0-9_-]{10,}/g
];
const SECRET_ENV_KEY_RE = /(?:^|_)(?:API_KEY|APIKEY|SECRET_KEY|SECRET|TOKEN|PASSWORD|PASSWD|PASSPHRASE|AUTH_TOKEN|ACCESS_KEY|PRIVATE_KEY|CREDENTIALS?|COOKIE)$/i;

const CONFIG_DIR = process.platform === 'win32'
  ? path.join(process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming'), 'prompt-fs')
  : path.join(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config'), 'prompt-fs');
const CONFIG_PATH = path.join(CONFIG_DIR, 'config.json');
const LOG_DIR = path.join(CONFIG_DIR, 'logs');
const HOST_LOG_PATH = path.join(LOG_DIR, 'host.jsonl');
const PANEL_LOG_PATH = path.join(LOG_DIR, 'panel.jsonl');
const HANDOFFS_DIR = path.join(CONFIG_DIR, 'handoffs');
const HANDOFF_MAX_BYTES = 256 * 1024;
const USAGE_DIR = path.join(CONFIG_DIR, 'usage');
const USAGE_MAX_EVENT_BYTES = 16 * 1024;

function redactSecrets(text) {
  let s = String(text ?? '');
  if (!s) return s;
  s = s.replace(SECRET_SCRUB_RES[0], '[REDACTED_PRIVATE_KEY]');
  s = s.replace(SECRET_SCRUB_RES[1], '$1[REDACTED]');
  s = s.replace(SECRET_SCRUB_RES[2], '[REDACTED_TOKEN]');
  return s;
}

function sanitizeLogValue(value, depth = 0) {
  if (value == null || typeof value === 'number' || typeof value === 'boolean') return value;
  if (typeof value === 'string') {
    const clean = redactSecrets(stripAnsi(value)).replace(/\r?\n/g, '\\n');
    return clean.length > LOG_STR_CAP ? clean.slice(0, LOG_STR_CAP) + `…[${clean.length}c]` : clean;
  }
  if (value instanceof Error) return sanitizeLogValue(value.message || String(value), depth);
  if (depth >= 3) return '[max-depth]';
  if (Array.isArray(value)) return value.slice(0, 30).map(v => sanitizeLogValue(v, depth + 1));
  if (typeof value === 'object') {
    const out = {};
    const keys = Object.keys(value).slice(0, 30);
    for (const k of keys) {
      if (/^(?:env|apiKey|password|secret|token|authorization|content|base64|data|stdout|stderr)$/i.test(k)) {
        out[k] = typeof value[k] === 'string' ? `[omitted:${value[k].length}c]` : '[omitted]';
      } else {
        out[k] = sanitizeLogValue(value[k], depth + 1);
      }
    }
    return out;
  }
  return sanitizeLogValue(String(value), depth);
}

function warnStderr(msg) {
  try { process.stderr.write(`[prompt-fs-host] ${String(msg)}\n`); } catch {}
}

function sleepSync(ms) {
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  } catch {
    const end = Date.now() + ms;
    while (Date.now() < end) {}
  }
}

function withFileLock(lockPath, fn, { timeoutMs = 2000, staleMs = 5000 } = {}) {
  fs.mkdirSync(path.dirname(lockPath), { recursive: true });
  const deadline = Date.now() + timeoutMs;
  let fd = null;
  while (fd === null) {
    try {
      fd = fs.openSync(lockPath, 'wx');
      try { fs.writeSync(fd, `${process.pid}:${Date.now()}\n`); } catch {}
    } catch (e) {
      if (e.code === 'EEXIST') {
        try {
          const st = fs.statSync(lockPath);
          if (Date.now() - st.mtimeMs > staleMs) {
            // Re-stat right before unlinking isn't atomic on POSIX/Windows, so swallow ENOENT
            // and immediately retry 'wx' to avoid clobbering another process's new lock.
            try { fs.unlinkSync(lockPath); } catch {}
            continue;
          }
        } catch {}
        if (Date.now() >= deadline) {
          throw new Error(`Timed out waiting for lock: ${path.basename(lockPath)}`);
        }
        sleepSync(15);
        continue;
      }
      throw e;
    }
  }
  try {
    return fn();
  } finally {
    try { fs.closeSync(fd); } catch {}
    try { fs.unlinkSync(lockPath); } catch {}
  }
}

function appendJsonlLines(filePath, entries, maxBytes = LOG_MAX_BYTES) {
  if (!entries || !entries.length) return { ok: true };
  try {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    withFileLock(filePath + '.lock', () => {
      try {
        const st = fs.statSync(filePath);
        if (st.size >= maxBytes) {
          const rotated = filePath + '.1';
          try {
            fs.renameSync(filePath, rotated);
          } catch (renameErr) {
            // On Windows, renameSync can fail if the target exists and is momentarily held.
            try { if (fs.existsSync(rotated)) fs.unlinkSync(rotated); } catch {}
            try { fs.renameSync(filePath, rotated); } catch (e2) {
              warnStderr(`log rotate failed for ${path.basename(filePath)}: ${e2.message || renameErr.message}`);
            }
          }
        }
      } catch (statErr) {
        if (statErr.code !== 'ENOENT') {
          warnStderr(`log stat failed for ${path.basename(filePath)}: ${statErr.message}`);
        }
      }
      const payload = entries.map(e => JSON.stringify(e)).join('\n') + '\n';
      fs.appendFileSync(filePath, payload, 'utf8');
    });
    return { ok: true };
  } catch (e) {
    const errMsg = e.message || String(e);
    warnStderr(`log append failed for ${path.basename(filePath)}: ${errMsg}`);
    return { ok: false, error: errMsg };
  }
}

function logHost(level, event, data = null, durationMs = undefined) {
  const entry = {
    ts: new Date().toISOString(),
    src: 'host',
    level,
    event
  };
  if (Number.isFinite(durationMs)) entry.ms = Math.round(durationMs);
  if (data && typeof data === 'object' && Object.keys(data).length) entry.data = sanitizeLogValue(data);
  else if (data != null) entry.data = sanitizeLogValue(data);
  appendJsonlLines(HOST_LOG_PATH, [entry]);
}

function readLogTail(filePath, limit = 100) {
  const maxLines = Math.max(1, Math.min(1000, Math.round(Number(limit) || 100)));
  try {
    if (!fs.existsSync(filePath)) return [];
    const st = fs.statSync(filePath);
    const readBytes = Math.min(st.size, 512 * 1024);
    const fd = fs.openSync(filePath, 'r');
    let chunk = '';
    try {
      const buf = Buffer.alloc(readBytes);
      fs.readSync(fd, buf, 0, readBytes, Math.max(0, st.size - readBytes));
      chunk = buf.toString('utf8');
    } finally {
      fs.closeSync(fd);
    }
    const lines = chunk.split(/\r?\n/).filter(Boolean);
    const sliced = st.size > readBytes ? lines.slice(1) : lines;
    const out = [];
    for (const line of sliced.slice(-maxLines)) {
      try { out.push(JSON.parse(line)); } catch {}
    }
    return out;
  } catch {
    return [];
  }
}

function computeLogStats(entries) {
  const byLevel = { debug: 0, info: 0, warn: 0, error: 0 };
  const byOp = new Map();
  const recentErrors = [];
  for (const e of entries) {
    if (!e || typeof e !== 'object') continue;
    const lvl = byLevel[e.level] != null ? e.level : 'info';
    byLevel[lvl]++;
    if (lvl === 'error') recentErrors.push({ ts: e.ts, src: e.src, event: e.event, data: e.data });
    if (Number.isFinite(e.ms)) {
      const key = `${e.src || '?'}:${e.event || '?'}`;
      let rec = byOp.get(key);
      if (!rec) { rec = { op: key, count: 0, errors: 0, sum: 0, maxMs: 0, samples: [] }; byOp.set(key, rec); }
      rec.count++;
      if (lvl === 'error' || e.data?.ok === false) rec.errors++;
      rec.sum += e.ms;
      if (e.ms > rec.maxMs) rec.maxMs = e.ms;
      rec.samples.push(e.ms);
    }
  }
  const perf = [...byOp.values()].map(r => {
    const sorted = r.samples.slice().sort((a, b) => a - b);
    const p95 = sorted.length ? sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.95))] : 0;
    return { op: r.op, count: r.count, errors: r.errors, avgMs: Math.round(r.sum / r.count), p95Ms: Math.round(p95), maxMs: Math.round(r.maxMs) };
  }).sort((a, b) => b.p95Ms - a.p95Ms);
  return { total: entries.length, byLevel, perf, recentErrors: recentErrors.slice(-10) };
}

function fileSizeSafe(filePath) {
  try { return fs.statSync(filePath).size; } catch { return 0; }
}

let activeExec = null; // { id, child, killed, timer, tmpDir }
let activeExport = false;

function defaultColabState() {
  return { sessions: {}, starts: {}, stopAll: null, balanceEpoch: 0, lastUsageCheckAt: 0, dailyCu: { date: new Date().toISOString().slice(0, 10), spent: 0 } };
}

function loadConfig({ strict = false } = {}) {
  try {
    const raw = fs.readFileSync(CONFIG_PATH, 'utf8');
    const parsed = JSON.parse(raw);
    const colabRaw = parsed?.colab && typeof parsed.colab === 'object' && !Array.isArray(parsed.colab) ? parsed.colab : {};
    const colab = {
      sessions: colabRaw.sessions && typeof colabRaw.sessions === 'object' && !Array.isArray(colabRaw.sessions) ? colabRaw.sessions : {},
      starts: colabRaw.starts && typeof colabRaw.starts === 'object' && !Array.isArray(colabRaw.starts) ? colabRaw.starts : {},
      stopAll: colabRaw.stopAll || null,
      balanceEpoch: Number(colabRaw.balanceEpoch) || 0,
      lastUsageCheckAt: Number(colabRaw.lastUsageCheckAt) || 0,
      dailyCu: colabRaw.dailyCu && typeof colabRaw.dailyCu === 'object' && !Array.isArray(colabRaw.dailyCu)
        ? { date: String(colabRaw.dailyCu.date || new Date().toISOString().slice(0, 10)), spent: Number(colabRaw.dailyCu.spent) || 0 }
        : { date: new Date().toISOString().slice(0, 10), spent: 0 }
    };
    const out = {
      roots: parsed && typeof parsed.roots === 'object' && !Array.isArray(parsed.roots) ? parsed.roots : {},
      autoBranches: parsed && typeof parsed.autoBranches === 'object' && !Array.isArray(parsed.autoBranches) ? parsed.autoBranches : {},
      colab
    };
    if (typeof parsed?.colabBin === 'string' && parsed.colabBin.trim()) out.colabBin = parsed.colabBin.trim();
    return out;
  } catch (e) {
    if (e.code === 'ENOENT') return { roots: {}, autoBranches: {}, colab: defaultColabState() };
    warnStderr(`config load failed (${CONFIG_PATH}): ${e.message || String(e)}`);
    if (strict) throw new Error(`Could not read existing config.json: ${e.message || String(e)}`);
    return { roots: {}, autoBranches: {}, colab: defaultColabState() };
  }
}

function saveConfig(cfg) {
  fs.mkdirSync(CONFIG_DIR, { recursive: true });
  const data = {
    roots: cfg.roots || {},
    autoBranches: cfg.autoBranches || {},
    colab: cfg.colab || defaultColabState()
  };
  if (typeof cfg.colabBin === 'string' && cfg.colabBin.trim()) data.colabBin = cfg.colabBin.trim();
  const payload = JSON.stringify(data, null, 2) + '\n';
  const tmpPath = `${CONFIG_PATH}.${process.pid}.${Date.now()}.tmp`;
  try {
    fs.writeFileSync(tmpPath, payload, 'utf8');
    let lastErr = null;
    for (let attempt = 0; attempt < 4; attempt++) {
      try {
        fs.renameSync(tmpPath, CONFIG_PATH);
        lastErr = null;
        break;
      } catch (e) {
        lastErr = e;
        if ((e.code === 'EPERM' || e.code === 'EBUSY' || e.code === 'EACCES') && attempt < 3) {
          sleepSync(25 * (attempt + 1));
          continue;
        }
        throw e;
      }
    }
    if (lastErr) throw lastErr;
  } catch (e) {
    try { if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath); } catch {}
    throw e;
  }
}

let stdoutBroken = false;
function sendMessage(msg) {
  if (stdoutBroken) return;
  const payload = Buffer.from(JSON.stringify(msg), 'utf8');
  const header = Buffer.alloc(4);
  header.writeUInt32LE(payload.length, 0);
  try {
    process.stdout.write(header);
    process.stdout.write(payload);
  } catch (e) {
    warnStderr(`stdout write failed: ${e.message || String(e)}`);
    if (e.code === 'EPIPE' || e.code === 'ERR_STREAM_DESTROYED') {
      stdoutBroken = true;
      cleanupActiveExecSync();
      process.exit(1);
    }
  }
}

function stripAnsi(text) {
  return String(text || '').replace(ANSI_RE, '');
}

function truncateMiddle(text, maxChars = MAX_OUTPUT_CHARS) {
  const s = String(text || '');
  if (s.length <= maxChars) return { text: s, truncated: false };
  const head = Math.floor(maxChars * 0.45);
  const tail = maxChars - head - 80;
  return {
    text: `${s.slice(0, head)}\n\n… [truncated ${s.length - head - tail} chars] …\n\n${s.slice(-tail)}`,
    truncated: true
  };
}

function killProcessTree(child) {
  if (!child || !child.pid) return;
  if (process.platform === 'win32') {
    try {
      execFile('taskkill', ['/T', '/F', '/PID', String(child.pid)], { timeout: 5000 }, () => {
        try { child.kill('SIGKILL'); } catch {}
      });
    } catch {
      try { child.kill('SIGKILL'); } catch {}
    }
  } else {
    try { process.kill(-child.pid, 'SIGKILL'); } catch {
      try { child.kill('SIGKILL'); } catch {}
    }
  }
}

function readWindowsUserEnv(name) {
  if (process.platform !== 'win32' || !name) return '';
  try {
    const out = execFileSync('reg', ['query', 'HKCU\\Environment', '/v', String(name)], {
      encoding: 'utf8',
      timeout: 3000,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'ignore']
    });
    const m = out.match(new RegExp(`^\\s*${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s+REG_(?:EXPAND_)?SZ\\s+(.+?)\\s*$`, 'im'));
    return m ? m[1].trim() : '';
  } catch {
    return '';
  }
}

function resolvePythonBin() {
  if (process.platform !== 'win32') return 'python3';
  const localAppData = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
  const candidates = [
    path.join(localAppData, 'Programs', 'Python', 'Python313', 'python.exe'),
    path.join(localAppData, 'Programs', 'Python', 'Python312', 'python.exe'),
    path.join(localAppData, 'Programs', 'Python', 'Python311', 'python.exe')
  ];
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  return 'python';
}

let dcgBinCache = { value: null, checkedAt: 0 };
const DCG_CACHE_TTL_MS = 60_000;

function resolveDcgBin({ forceRefresh = false } = {}) {
  const explicit = String(process.env.DCG_BIN || '').trim();
  if (explicit && fs.existsSync(explicit)) return explicit;
  if (!forceRefresh && dcgBinCache.value !== null && Date.now() - dcgBinCache.checkedAt < DCG_CACHE_TTL_MS) {
    return dcgBinCache.value;
  }
  const cmd = process.platform === 'win32' ? 'where.exe' : 'which';
  let found = '';
  try {
    const out = execFileSync(cmd, ['dcg'], { encoding: 'utf8', timeout: 2000, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] });
    const first = String(out || '').split(/\r?\n/).map(s => s.trim()).find(Boolean);
    found = first && fs.existsSync(first) ? first : '';
  } catch {
    found = '';
  }
  dcgBinCache = { value: found, checkedAt: Date.now() };
  return found;
}

function runDcgCheckAsync(command, bin) {
  return new Promise(resolve => {
    if (!bin) return resolve({ used: false, blocked: false, reason: '' });
    const payload = JSON.stringify({ tool_name: 'Bash', tool_input: { command: String(command || '') } });
    let child;
    try {
      child = execFile(bin, [], {
        encoding: 'utf8',
        timeout: 3000,
        windowsHide: true,
        maxBuffer: 512 * 1024
      }, (err, stdout, stderr) => {
        if (!err) return resolve({ used: true, blocked: false, reason: '' });
        const detail = String(stderr || stdout || err.message || 'Blocked by dcg').trim().split(/\r?\n/).slice(0, 3).join(' ');
        const reason = err.killed ? `dcg timed out: ${detail || 'check killed'}` : (detail || 'Blocked by dcg');
        resolve({ used: true, blocked: true, reason });
      });
      if (child.stdin) {
        child.stdin.on('error', () => {});
        child.stdin.end(payload, 'utf8');
      }
    } catch (err) {
      resolve({ used: true, blocked: true, reason: `dcg spawn failed: ${err.message || String(err)}` });
    }
  });
}

async function handleGuardCheck(id, msg) {
  const startedAt = Date.now();
  const items = Array.isArray(msg.items) ? msg.items : [];
  const dcgBin = resolveDcgBin();
  if (!dcgBin) {
    logHost('debug', 'guard.check', { engine: 'builtin', count: items.length, blocked: 0 }, Date.now() - startedAt);
    return sendMessage({ id, ok: true, engine: 'builtin', dcg: false, results: items.map(() => ({ blocked: false, reasons: [] })) });
  }
  const results = await Promise.all(items.map(async it => {
    const cmd = String(it?.code || it?.command || '').trim();
    if (!cmd) return { blocked: false, reasons: [] };
    const r = await runDcgCheckAsync(cmd, dcgBin);
    return { blocked: r.blocked, reasons: r.blocked && r.reason ? [r.reason] : [] };
  }));
  const blockedCount = results.filter(r => r.blocked).length;
  logHost(blockedCount ? 'warn' : 'info', 'guard.check', {
    engine: 'dcg',
    count: items.length,
    blocked: blockedCount,
    reasons: results.flatMap(r => r.reasons).slice(0, 5)
  }, Date.now() - startedAt);
  sendMessage({ id, ok: true, engine: 'dcg', dcg: true, results });
}

function resolveReporagScript() {
  if (DEFAULT_REPORAG_SCRIPT && fs.existsSync(DEFAULT_REPORAG_SCRIPT)) return DEFAULT_REPORAG_SCRIPT;
  return '';
}

function killProcessTreeSync(child) {
  if (!child || !child.pid) return;
  if (process.platform === 'win32') {
    try {
      execFileSync('taskkill', ['/T', '/F', '/PID', String(child.pid)], { timeout: 5000, windowsHide: true, stdio: 'ignore' });
    } catch {
      try { child.kill('SIGKILL'); } catch {}
    }
  } else {
    try { process.kill(-child.pid, 'SIGKILL'); } catch {
      try { child.kill('SIGKILL'); } catch {}
    }
  }
}

function cleanupActiveExecSync() {
  if (!activeExec) return;
  const exec = activeExec;
  activeExec = null;
  killProcessTreeSync(exec.child);
  if (exec.tmpDir) {
    try { fs.rmSync(exec.tmpDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }); } catch {}
  }
}

function buildExecEnv({ refreshKeys = [], stripSecrets = true, allowKeys = [] } = {}) {
  const allowSet = new Set((allowKeys || []).map(k => String(k).toUpperCase()));
  const env = { ...process.env };
  if (stripSecrets) {
    for (const k of Object.keys(env)) {
      if (SECRET_ENV_KEY_RE.test(k) && !allowSet.has(k.toUpperCase())) delete env[k];
    }
  }
  // Refresh selected API keys from HKCU\Environment only for trusted tools (e.g. reporag.py).
  if (process.platform === 'win32' && Array.isArray(refreshKeys) && refreshKeys.length) {
    for (const k of refreshKeys) {
      const fresh = readWindowsUserEnv(k);
      if (fresh) env[k] = fresh;
    }
  }
  // Non-interactive defaults so test/diagnostic tools never hang waiting for stdin or prompts.
  env.CI = 'true';
  env.GIT_TERMINAL_PROMPT = '0';
  env.PYTHONUTF8 = '1';
  env.PYTHONIOENCODING = 'utf-8';
  env.NO_COLOR = '1';
  env.TERM = 'dumb';
  return env;
}

function resolveCommandSpec(msg, tmpDir) {
  const kind = msg.kind === 'code' ? 'code' : 'cmd';
  if (kind === 'cmd') {
    const command = String(msg.command || msg.code || '').trim();
    if (!command) throw new Error('Empty command.');
    if (process.platform === 'win32') {
      const shell = String(msg.lang || msg.shell || 'cmd').toLowerCase();
      if (shell === 'ps' || shell === 'ps1' || shell === 'powershell') {
        return { cmd: 'powershell.exe', args: ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', command], display: command };
      }
      return { cmd: 'cmd.exe', args: ['/d', '/s', '/c', `"${command}"`], display: command, verbatim: true };
    }
    return { cmd: '/bin/sh', args: ['-c', command], display: command };
  }

  const rawLang = String(msg.lang || 'js').toLowerCase();
  const code = String(msg.code || '');
  if (!code.trim()) throw new Error('Empty code block.');
  let ext = '.js';
  let cmd = process.execPath;
  let args = [];
  if (rawLang === 'js' || rawLang === 'javascript' || rawLang === 'node' || rawLang === 'mjs' || rawLang === 'cjs') {
    ext = rawLang === 'mjs' ? '.mjs' : rawLang === 'cjs' ? '.cjs' : '.js';
    cmd = process.execPath;
    const file = path.join(tmpDir, 'snippet' + ext);
    fs.writeFileSync(file, code, 'utf8');
    args = [file];
  } else if (rawLang === 'py' || rawLang === 'python' || rawLang === 'python3') {
    ext = '.py';
    cmd = resolvePythonBin();
    const file = path.join(tmpDir, 'snippet' + ext);
    fs.writeFileSync(file, code, 'utf8');
    args = [file];
  } else if (rawLang === 'ps' || rawLang === 'ps1' || rawLang === 'powershell') {
    ext = '.ps1';
    cmd = 'powershell.exe';
    const file = path.join(tmpDir, 'snippet' + ext);
    fs.writeFileSync(file, code, 'utf8');
    args = ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', file];
  } else if (rawLang === 'sh' || rawLang === 'bash') {
    ext = '.sh';
    cmd = rawLang === 'bash' ? 'bash' : 'sh';
    const file = path.join(tmpDir, 'snippet' + ext);
    fs.writeFileSync(file, code, 'utf8');
    args = [file];
  } else {
    throw new Error('Unsupported RUN_CODE language: ' + rawLang);
  }
  return { cmd, args, display: `RUN_CODE: ${rawLang}` };
}

function validateDirectory(dirPath) {
  const raw = String(dirPath || '').trim();
  if (!raw) throw new Error('Directory path is empty.');
  if (!path.isAbsolute(raw)) throw new Error('Project path must be an absolute path (e.g. E:\\projects\\my-app).');
  const resolved = path.resolve(raw);
  let st;
  try { st = fs.statSync(resolved); }
  catch { throw new Error('Project path does not exist: ' + resolved); }
  if (!st.isDirectory()) throw new Error('Project path is not a directory: ' + resolved);
  return resolved;
}

function resolveExecCwd(msg, tmpDir) {
  const cfg = loadConfig();
  const explicit = String(msg.cwd || '').trim();
  if (explicit) return validateDirectory(explicit);
  const folder = String(msg.folder || '').trim();
  if (folder && cfg.roots[folder]) return validateDirectory(cfg.roots[folder]);
  if (msg.kind === 'code') return tmpDir;
  throw new Error(folder
    ? `No local path mapped for "${folder}". Enter the project path above once and retry.`
    : 'No project path configured. Enter the project path above once and retry.');
}

async function handlePing(id) {
  const startedAt = Date.now();
  const cfg = loadConfig();
  let pxpipe = false;
  let pxpipeVersion = '';
  try {
    const { stdout } = await runPxpipe(['--version'], { timeoutMs: 8000 });
    pxpipe = true;
    pxpipeVersion = stdout.split(/\r?\n/)[0] || 'ok';
  } catch {}
  const reporagScript = resolveReporagScript();
  const dcgBin = resolveDcgBin({ forceRefresh: true });
  logHost('debug', 'ping', { pxpipe, reporag: Boolean(reporagScript), dcg: Boolean(dcgBin), rootCount: Object.keys(cfg.roots || {}).length }, Date.now() - startedAt);
  sendMessage({
    id,
    ok: true,
    version: HOST_VERSION,
    node: process.version,
    platform: process.platform,
    configPath: CONFIG_PATH,
    logDir: LOG_DIR,
    hostLogPath: HOST_LOG_PATH,
    panelLogPath: PANEL_LOG_PATH,
    pxpipe,
    pxpipeVersion,
    reporag: Boolean(reporagScript),
    reporagScript,
    dcg: Boolean(dcgBin),
    dcgBin,
    model: DEFAULT_MODEL,
    roots: cfg.roots
  });
}

function handleRagStatus(id, msg) {
  const script = resolveReporagScript();
  if (!script) return sendMessage({ id, ok: false, error: 'reporag.py not configured (set the REPORAG_SCRIPT environment variable).' });
  let cwd;
  try {
    cwd = resolveExecCwd({ kind: 'cmd', folder: msg.folder, cwd: msg.cwd }, '');
  } catch (e) {
    return sendMessage({ id, ok: false, error: e.message || String(e), needsRoot: true });
  }
  const startedAt = Date.now();
  const ragKeys = REPORAG_API_KEY_ENV ? [REPORAG_API_KEY_ENV] : [];
  execFile(resolvePythonBin(), [script, 'status', cwd], {
    cwd,
    env: buildExecEnv({ refreshKeys: ragKeys, stripSecrets: true, allowKeys: ragKeys }),
    timeout: 15_000,
    maxBuffer: 2 * 1024 * 1024,
    windowsHide: true
  }, (err, stdout, stderr) => {
    const durationMs = Date.now() - startedAt;
    if (err) {
      const msgErr = (stderr || stdout || err.message || 'reporag status failed').trim();
      logHost('warn', 'rag.status', { cwd, ok: false, error: msgErr.slice(0, 300) }, durationMs);
      return sendMessage({ id, ok: false, error: msgErr });
    }
    try {
      const parsed = JSON.parse(String(stdout || '').trim());
      logHost('info', 'rag.status', {
        cwd,
        indexed: Boolean(parsed.indexed),
        indexedFiles: parsed.indexed_files ?? 0,
        totalChunks: parsed.total_chunks ?? 0,
        changedFiles: parsed.changed_or_new_files ?? 0
      }, durationMs);
      sendMessage({
        id,
        ok: true,
        repoRoot: parsed.repo_root || cwd,
        indexDir: parsed.index_dir || '',
        indexed: Boolean(parsed.indexed),
        indexedFiles: parsed.indexed_files ?? 0,
        totalChunks: parsed.total_chunks ?? 0,
        changedFiles: parsed.changed_or_new_files ?? 0,
        removedFiles: parsed.removed_files ?? 0
      });
    } catch (e) {
      logHost('error', 'rag.status', { cwd, error: 'Invalid JSON from reporag status' }, durationMs);
      sendMessage({ id, ok: false, error: 'Invalid reporag status output: ' + String(stdout || '').slice(0, 300) });
    }
  });
}

function handleRagSearch(id, msg) {
  const script = resolveReporagScript();
  if (!script) return sendMessage({ id, ok: false, error: 'reporag.py not configured (set the REPORAG_SCRIPT environment variable).' });
  const query = String(msg.query || '').trim();
  if (!query) return sendMessage({ id, ok: false, error: 'Empty RAG query.' });
  let cwd;
  try {
    cwd = resolveExecCwd({ kind: 'cmd', folder: msg.folder, cwd: msg.cwd }, '');
  } catch (e) {
    return sendMessage({ id, ok: false, error: e.message || String(e), needsRoot: true });
  }
  const top = Math.max(1, Math.min(30, Math.round(Number(msg.top) || 12)));
  const candidates = Math.max(top, Math.min(200, Math.round(Number(msg.candidates) || 80)));
  const rerank = msg.rerank !== false;
  const maxPerFile = Math.max(0, Math.min(10, Number.isFinite(Number(msg.maxPerFile)) ? Math.round(Number(msg.maxPerFile)) : 3));
  const args = [script, 'search', '--repo', cwd, '--top', String(top), '--candidates', String(candidates), '--max-per-file', String(maxPerFile)];
  if (rerank) args.push('--rerank');
  args.push('--', query);
  const startedAt = Date.now();
  const ragKeys = REPORAG_API_KEY_ENV ? [REPORAG_API_KEY_ENV] : [];
  execFile(resolvePythonBin(), args, {
    cwd,
    env: buildExecEnv({ refreshKeys: ragKeys, stripSecrets: true, allowKeys: ragKeys }),
    timeout: 60_000,
    maxBuffer: 4 * 1024 * 1024,
    windowsHide: true
  }, (err, stdout, stderr) => {
    const durationMs = Date.now() - startedAt;
    const cleanOut = truncateMiddle(stripAnsi(stdout), Math.floor(MAX_OUTPUT_CHARS * 0.8));
    const cleanErr = truncateMiddle(stripAnsi(stderr), Math.floor(MAX_OUTPUT_CHARS * 0.2));
    if (err) {
      const errMsg = (cleanErr.text || cleanOut.text || err.message || 'reporag search failed').trim();
      const exitCode = typeof err.code === 'number' ? err.code : 1;
      logHost('error', 'rag.search', { cwd, query: query.slice(0, 160), rerank, top, candidates, exitCode, error: errMsg.slice(0, 300) }, durationMs);
      return sendMessage({
        id,
        ok: false,
        error: errMsg,
        exitCode,
        durationMs,
        cwd
      });
    }
    logHost('info', 'rag.search', {
      cwd,
      query: query.slice(0, 160),
      rerank,
      top,
      candidates,
      exitCode: 0,
      outChars: String(stdout || '').length,
      errChars: String(stderr || '').length,
      truncated: cleanOut.truncated || cleanErr.truncated
    }, durationMs);
    sendMessage({
      id,
      ok: true,
      query,
      rerank,
      top,
      candidates,
      exitCode: 0,
      durationMs,
      cwd,
      stdout: cleanOut.text,
      stderr: cleanErr.text,
      truncated: cleanOut.truncated || cleanErr.truncated
    });
  });
}

function handleSetRoot(id, msg) {
  const folder = String(msg.folder || '').trim();
  if (!folder) return sendMessage({ id, ok: false, error: 'Missing folder name.' });
  const rawPath = String(msg.path || '').trim();
  const resolved = rawPath ? validateDirectory(rawPath) : '';
  const cfg = withFileLock(CONFIG_PATH + '.lock', () => {
    const current = loadConfig({ strict: true });
    if (!rawPath) delete current.roots[folder];
    else current.roots[folder] = resolved;
    saveConfig(current);
    return current;
  });
  if (!rawPath) return sendMessage({ id, ok: true, roots: cfg.roots });
  sendMessage({ id, ok: true, folder, path: resolved, roots: cfg.roots });
}

function handleListRoots(id) {
  sendMessage({ id, ok: true, configPath: CONFIG_PATH, roots: loadConfig().roots });
}

async function handleExec(id, msg) {
  if (activeExec) {
    return sendMessage({ id, ok: false, error: 'Another command is already running. Wait for it to finish or click Kill.' });
  }
  let aborted = false;
  activeExec = {
    id,
    pending: true,
    kill() { aborted = true; }
  };
  let tmpDir = null;
  let cwd = null;
  let spec = null;
  try {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pfs-exec-'));
    cwd = resolveExecCwd(msg, tmpDir);
    spec = resolveCommandSpec(msg, tmpDir);
  } catch (e) {
    if (activeExec && activeExec.id === id) activeExec = null;
    if (tmpDir) { try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {} }
    return sendMessage({ id, ok: false, error: e.message || String(e) });
  }

  // Server-side dcg safety gate unless caller explicitly marks the command as user-approved.
  if (msg.userApproved !== true) {
    const dcgBin = resolveDcgBin();
    if (dcgBin) {
      const target = msg.kind === 'code' ? String(msg.code || '') : String(msg.command || msg.code || '');
      const check = await runDcgCheckAsync(target, dcgBin);
      if (aborted) {
        if (activeExec && activeExec.id === id) activeExec = null;
        if (tmpDir) { try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {} }
        return sendMessage({ id, ok: true, exitCode: -1, durationMs: 0, timedOut: false, killed: true, cwd, stdout: '', stderr: '', truncated: false });
      }
      if (check.blocked) {
        if (activeExec && activeExec.id === id) activeExec = null;
        if (tmpDir) { try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {} }
        logHost('warn', 'exec.blocked', {
          kind: msg.kind === 'code' ? 'code' : 'cmd',
          lang: String(msg.lang || (msg.kind === 'code' ? 'js' : 'cmd')),
          reason: String(check.reason || '').slice(0, 240)
        });
        return sendMessage({ id, ok: false, blocked: true, reason: check.reason, error: `Blocked by dcg safety guard: ${check.reason}` });
      }
    }
  }
  if (aborted) {
    if (activeExec && activeExec.id === id) activeExec = null;
    if (tmpDir) { try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {} }
    return sendMessage({ id, ok: true, exitCode: -1, durationMs: 0, timedOut: false, killed: true, cwd, stdout: '', stderr: '', truncated: false });
  }

  const rawTimeout = Number(msg.timeoutMs);
  const timeoutMs = Number.isFinite(rawTimeout) && rawTimeout > 0
    ? Math.max(1000, Math.min(MAX_TIMEOUT_MS, Math.round(rawTimeout)))
    : DEFAULT_TIMEOUT_MS;
  const startedAt = Date.now();
  let stdout = '';
  let stderr = '';
  let timedOut = false;
  let killed = false;
  let finished = false;
  const HARD_BUF_CHARS = 512_000;

  let child;
  try {
    child = spawn(spec.cmd, spec.args, {
      cwd,
      env: buildExecEnv(),
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
      windowsVerbatimArguments: Boolean(spec.verbatim),
      detached: process.platform !== 'win32'
    });
  } catch (e) {
    if (activeExec && activeExec.id === id) activeExec = null;
    if (tmpDir) { try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {} }
    return sendMessage({ id, ok: false, error: e.message || String(e) });
  }

  const finish = (exitCode, spawnError) => {
    if (finished) return;
    finished = true;
    clearTimeout(timer);
    if (activeExec && activeExec.id === id) activeExec = null;
    if (tmpDir) { try { fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }); } catch {} }
    const durationMs = Date.now() - startedAt;
    const cleanOut = truncateMiddle(stripAnsi(stdout), Math.floor(MAX_OUTPUT_CHARS * 0.65));
    const cleanErr = truncateMiddle(stripAnsi(spawnError ? (stderr + '\n' + spawnError.message) : stderr), Math.floor(MAX_OUTPUT_CHARS * 0.35));
    const finalExit = exitCode == null ? -1 : exitCode;
    logHost(timedOut || spawnError || finalExit !== 0 ? 'warn' : 'info', 'exec.done', {
      kind: msg.kind === 'code' ? 'code' : 'cmd',
      lang: String(msg.lang || (msg.kind === 'code' ? 'js' : 'cmd')),
      cwd,
      exitCode: finalExit,
      timedOut,
      killed,
      outChars: stdout.length,
      errChars: stderr.length,
      truncated: cleanOut.truncated || cleanErr.truncated,
      preview: spec?.display === 'RUN_CODE: ' + String(msg.lang || 'js').toLowerCase()
        ? String(msg.code || '').split(/\r?\n/)[0]?.slice(0, 180)
        : String(spec?.display || '').slice(0, 260),
      errPreview: spawnError ? String(spawnError.message || '').slice(0, 200) : (finalExit !== 0 ? cleanErr.text.slice(0, 200) : '')
    }, durationMs);
    sendMessage({
      id,
      ok: true,
      exitCode: finalExit,
      durationMs,
      timedOut,
      killed,
      cwd,
      stdout: cleanOut.text,
      stderr: cleanErr.text,
      truncated: cleanOut.truncated || cleanErr.truncated
    });
  };

  const timer = setTimeout(() => {
    timedOut = true;
    killProcessTree(child);
  }, timeoutMs);

  activeExec = {
    id,
    child,
    tmpDir,
    kill() {
      killed = true;
      killProcessTree(child);
    }
  };

  child.stdout.on('data', chunk => {
    if (stdout.length < HARD_BUF_CHARS) stdout += chunk.toString('utf8');
  });
  child.stderr.on('data', chunk => {
    if (stderr.length < HARD_BUF_CHARS) stderr += chunk.toString('utf8');
  });
  child.on('error', err => finish(-1, err));
  child.on('close', code => finish(code, null));
}

function handleKill(id, msg = {}) {
  let killedLocal = false;
  if (activeExec && msg.target !== 'colab') {
    activeExec.kill();
    killedLocal = true;
  }
  const killedColab = [];
  if (msg.target !== 'local' && activeColabOps.size > 0) {
    const reqSession = typeof msg.session === 'string' && msg.session.trim() ? msg.session.trim() : '';
    for (const [sess, op] of activeColabOps.entries()) {
      if (reqSession && sess !== reqSession) continue;
      op.stopRuntimeOnCancel = msg.stopRuntime !== false;
      op.cancel('user_killed');
      killedColab.push(sess);
    }
  }
  sendMessage({ id, ok: true, killed: killedLocal || killedColab.length > 0, killedLocal, killedColab });
}

async function handleExport(id, msg) {
  if (activeExport) {
    return sendMessage({ id, ok: false, error: 'Another pxpipe export is already running. Wait a moment and retry.' });
  }
  activeExport = true;
  const exportStartedAt = Date.now();
  let tmpRoot = null;
  let exportFileCount = 0;
  try {
    const files = Array.isArray(msg.files) ? msg.files : [];
    exportFileCount = files.length;
    if (!files.length) return sendMessage({ id, ok: false, error: 'No files provided.' });

    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'pfs-px-'));
    const srcDir = path.join(tmpRoot, 's');
    const outBase = path.join(tmpRoot, 'o');
    fs.mkdirSync(srcDir, { recursive: true });
    fs.mkdirSync(outBase, { recursive: true });

    for (const f of files) {
      if (!f || !isSafeRelativePath(f.path) || typeof f.content !== 'string') {
        return sendMessage({ id, ok: false, error: 'Invalid file entry: ' + String(f?.path || '') });
      }
      const norm = f.path.replace(/\\/g, '/');
      const dest = path.resolve(srcDir, norm);
      if (!dest.startsWith(srcDir + path.sep) || dest.length > 250) {
        return sendMessage({ id, ok: false, error: 'Unsafe or too-long path: ' + norm });
      }
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.writeFileSync(dest, f.content, 'utf8');
    }

    const model = normalizePxpipeModel(msg.model, DEFAULT_MODEL);
    const { stdout } = await runPxpipe(['export', '--model', model, '--out', outBase, '--json', '.'], { cwd: srcDir });
    const jsonLine = stdout.split(/\r?\n/).reverse().find(l => l.trim().startsWith('{'));
    if (!jsonLine) throw new Error('pxpipe did not return JSON report: ' + stdout.slice(0, 300));
    const report = JSON.parse(jsonLine);
    const exportDir = report.outDir;
    if (!exportDir || !fs.existsSync(exportDir)) throw new Error('pxpipe output directory missing.');

    const pngNames = fs.readdirSync(exportDir)
      .filter(name => /^page-\d+\.png$/i.test(name))
      .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));

    // Stream PNG pages in chunks to stay safely below Chrome's 1 MB Native Messaging limit.
    for (let pIdx = 0; pIdx < pngNames.length; pIdx++) {
      const name = pngNames[pIdx];
      const b64 = fs.readFileSync(path.join(exportDir, name)).toString('base64');
      const chunkTotal = Math.max(1, Math.ceil(b64.length / EXPORT_CHUNK_BYTES));
      for (let cIdx = 0; cIdx < chunkTotal; cIdx++) {
        sendMessage({
          id,
          event: 'pageChunk',
          pageIndex: pIdx,
          pageCount: pngNames.length,
          name,
          mimeType: 'image/png',
          chunkIndex: cIdx,
          chunkTotal,
          data: b64.slice(cIdx * EXPORT_CHUNK_BYTES, (cIdx + 1) * EXPORT_CHUNK_BYTES)
        });
      }
    }

    const factsheetPath = path.join(exportDir, 'factsheet.txt');
    const factsheet = fs.existsSync(factsheetPath) ? fs.readFileSync(factsheetPath, 'utf8').trim() : '';
    const trimmedFact = truncateMiddle(factsheet, 200_000).text;
    const stats = {
      fileCount: report.fileCount ?? files.length,
      pageCount: pngNames.length,
      textTokens: report.textTokens ?? 0,
      imageTokens: report.imageTokens ?? 0,
      percentSaved: report.percentSaved ?? 0,
      totalPngBytes: report.totalPngBytes ?? 0,
      factsheetItemCount: report.factsheetItemCount ?? 0,
      factsheetDropped: report.factsheetDropped ?? 0,
      model: report.model || model
    };
    logHost('info', 'pxpipe.export', { ok: true, ...stats }, Date.now() - exportStartedAt);
    sendMessage({
      id,
      ok: true,
      pageCount: pngNames.length,
      factsheet: trimmedFact,
      stats
    });
  } catch (e) {
    logHost('error', 'pxpipe.export', { ok: false, fileCount: exportFileCount, error: e.message || String(e) }, Date.now() - exportStartedAt);
    sendMessage({ id, ok: false, error: e.message || String(e) });
  } finally {
    activeExport = false;
    if (tmpRoot) {
      try { fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch {}
    }
  }
}

function handleLog(id, msg) {
  const raw = Array.isArray(msg.entries) ? msg.entries : (msg.entry ? [msg.entry] : []);
  const clean = raw.slice(0, 100).map(e => {
    if (!e || typeof e !== 'object') return null;
    const out = {
      ts: typeof e.ts === 'string' ? e.ts : new Date().toISOString(),
      src: 'panel',
      level: /^(?:debug|info|warn|error)$/.test(e.level) ? e.level : 'info',
      event: String(e.event || 'event').slice(0, 80)
    };
    if (Number.isFinite(e.ms)) out.ms = Math.round(e.ms);
    if (e.data !== undefined) out.data = sanitizeLogValue(e.data);
    return out;
  }).filter(Boolean);
  const writeRes = appendJsonlLines(PANEL_LOG_PATH, clean);
  if (id != null) {
    sendMessage(writeRes.ok
      ? { id, ok: true, written: clean.length }
      : { id, ok: false, error: writeRes.error || 'Failed to write panel log.' });
  }
}

function handleLogTail(id, msg) {
  const source = String(msg.source || 'all').toLowerCase();
  const limit = Math.max(1, Math.min(500, Math.round(Number(msg.limit) || 120)));
  let entries = [];
  if (source === 'host') entries = readLogTail(HOST_LOG_PATH, limit);
  else if (source === 'panel') entries = readLogTail(PANEL_LOG_PATH, limit);
  else {
    entries = [...readLogTail(HOST_LOG_PATH, limit), ...readLogTail(PANEL_LOG_PATH, limit)]
      .sort((a, b) => String(a.ts || '').localeCompare(String(b.ts || '')))
      .slice(-limit);
  }
  // Cap serialized response well below Chrome's 1 MB Native Messaging limit.
  const MAX_TAIL_BYTES = 700 * 1024;
  while (entries.length > 0 && Buffer.byteLength(JSON.stringify(entries), 'utf8') > MAX_TAIL_BYTES) {
    entries.shift();
  }
  sendMessage({
    id,
    ok: true,
    logDir: LOG_DIR,
    hostBytes: fileSizeSafe(HOST_LOG_PATH),
    panelBytes: fileSizeSafe(PANEL_LOG_PATH),
    entries
  });
}

function handleLogStats(id, msg) {
  const limit = Math.max(20, Math.min(1000, Math.round(Number(msg.limit) || 500)));
  const hostEntries = readLogTail(HOST_LOG_PATH, limit);
  const panelEntries = readLogTail(PANEL_LOG_PATH, limit);
  const merged = [...hostEntries, ...panelEntries].sort((a, b) => String(a.ts || '').localeCompare(String(b.ts || '')));
  sendMessage({
    id,
    ok: true,
    logDir: LOG_DIR,
    hostLogPath: HOST_LOG_PATH,
    panelLogPath: PANEL_LOG_PATH,
    hostBytes: fileSizeSafe(HOST_LOG_PATH),
    panelBytes: fileSizeSafe(PANEL_LOG_PATH),
    stats: computeLogStats(merged)
  });
}

function handleLogClear(id) {
  for (const base of [HOST_LOG_PATH, PANEL_LOG_PATH]) {
    try {
      withFileLock(base + '.lock', () => {
        for (const p of [base, base + '.1']) {
          try { if (fs.existsSync(p)) fs.unlinkSync(p); } catch {}
        }
      });
    } catch (e) {
      warnStderr(`log clear lock failed for ${path.basename(base)}: ${e.message || String(e)}`);
    }
  }
  sendMessage({ id, ok: true, cleared: true, logDir: LOG_DIR });
}

// ---- Shared cross-profile handoff records (<CONFIG_DIR>/handoffs/) ---------
function safeHandoffKey(folder) {
  const raw = String(folder || '').trim();
  if (!raw) return '';
  const slug = raw.normalize('NFC').toLowerCase().replace(/[^a-z0-9._-]+/g, '_').replace(/^[_.-]+|[_.-]+$/g, '').slice(0, 48) || 'folder';
  const hash = createHash('sha256').update(raw).digest('hex').slice(0, 12);
  return `${slug}-${hash}`;
}

function sanitizeHandoffUrl(raw) {
  const s = String(raw || '').trim();
  if (!s) return '';
  try {
    const u = new URL(s);
    if (u.protocol !== 'https:') return '';
    return redactSecrets(u.href).slice(0, 2000);
  } catch {
    return '';
  }
}

function writeFileAtomic(targetPath, content, { mode = 0o600 } = {}) {
  const dirPath = path.dirname(targetPath);
  fs.mkdirSync(dirPath, { recursive: true });
  if (process.platform !== 'win32') {
    try { fs.chmodSync(dirPath, 0o700); } catch {}
  }
  const tmpPath = `${targetPath}.${process.pid}.${Date.now()}.${randomUUID().slice(0, 8)}.tmp`;
  try {
    fs.writeFileSync(tmpPath, content, { encoding: 'utf8', mode });
    if (process.platform !== 'win32') {
      try { fs.chmodSync(tmpPath, mode); } catch {}
    }
    let lastErr = null;
    for (let attempt = 0; attempt < 4; attempt++) {
      try {
        fs.renameSync(tmpPath, targetPath);
        lastErr = null;
        break;
      } catch (e) {
        lastErr = e;
        if ((e.code === 'EPERM' || e.code === 'EBUSY' || e.code === 'EACCES') && attempt < 3) {
          sleepSync(25 * (attempt + 1));
          continue;
        }
        throw e;
      }
    }
    if (lastErr) throw lastErr;
    if (process.platform !== 'win32') {
      try { fs.chmodSync(targetPath, mode); } catch {}
    }
  } catch (e) {
    try { if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath); } catch {}
    throw e;
  }
}

function normalizeHandoffRecord(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const folder = String(raw.folder || '').trim().slice(0, 200);
  const promptText = redactSecrets(String(raw.promptText || ''));
  if (!folder || !promptText.trim()) return null;
  const sectorNum = Math.max(1, Math.min(10_000, Math.round(Number(raw.sectorNum) || 2)));
  const createdAtDate = raw.createdAt ? new Date(raw.createdAt) : new Date();
  const createdAt = Number.isFinite(createdAtDate.getTime()) ? createdAtDate.toISOString() : new Date().toISOString();
  const rec = {
    version: 1,
    folder,
    sectorNum,
    reason: redactSecrets(String(raw.reason || 'handoff')).trim().slice(0, 80) || 'handoff',
    createdAt,
    usedTokens: Math.max(0, Math.round(Number(raw.usedTokens) || 0)),
    branch: redactSecrets(String(raw.branch || '')).trim().slice(0, 200),
    commitCount: Math.max(0, Math.round(Number(raw.commitCount) || 0)),
    originalTask: redactSecrets(String(raw.originalTask || '')).slice(0, 2000),
    promptText,
    sourceUrl: sanitizeHandoffUrl(raw.sourceUrl),
    targetUrl: sanitizeHandoffUrl(raw.targetUrl)
  };
  let truncated = false;
  let json = JSON.stringify(rec, null, 2) + '\n';
  if (Buffer.byteLength(json, 'utf8') > HANDOFF_MAX_BYTES) {
    truncated = true;
    const suffix = '\n...[truncated]';
    const overhead = Buffer.byteLength(JSON.stringify({ ...rec, promptText: '' }, null, 2) + '\n', 'utf8');
    const budget = Math.max(0, HANDOFF_MAX_BYTES - overhead - 200);
    if (budget <= 0) return null;
    let trimmed = rec.promptText.slice(0, budget);
    while (trimmed.length > 0 && Buffer.byteLength(JSON.stringify({ ...rec, promptText: trimmed + suffix }, null, 2) + '\n', 'utf8') > HANDOFF_MAX_BYTES) {
      trimmed = trimmed.slice(0, Math.max(0, trimmed.length - 512));
    }
    rec.promptText = trimmed + suffix;
    json = JSON.stringify(rec, null, 2) + '\n';
  }
  if (Buffer.byteLength(json, 'utf8') > HANDOFF_MAX_BYTES) return null;
  return { record: rec, json, truncated };
}

function saveHandoffRecord(raw) {
  const rawPromptLen = Buffer.byteLength(String(raw?.promptText || ''), 'utf8');
  if (rawPromptLen > HANDOFF_MAX_BYTES * 4) {
    throw new Error(`Handoff payload too large (${rawPromptLen} bytes).`);
  }
  const normalized = normalizeHandoffRecord(raw);
  if (!normalized) throw new Error('Invalid handoff record (requires folder and promptText).');
  const key = safeHandoffKey(normalized.record.folder);
  if (!key) throw new Error('Invalid handoff folder name.');
  const dirResolved = path.resolve(HANDOFFS_DIR);
  const filePath = path.resolve(dirResolved, key + '.json');
  if (!filePath.startsWith(dirResolved + path.sep)) throw new Error('Invalid handoff path.');
  withFileLock(filePath + '.lock', () => {
    writeFileAtomic(filePath, normalized.json, { mode: 0o600 });
  });
  return { key, bytes: Buffer.byteLength(normalized.json, 'utf8'), truncated: normalized.truncated, handoff: normalized.record };
}

function readHandoffFile(filePath) {
  try {
    const st = fs.statSync(filePath);
    if (!st.isFile() || st.size > HANDOFF_MAX_BYTES + 1024) return null;
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    if (typeof parsed.folder !== 'string' || !parsed.folder.trim()) return null;
    if (typeof parsed.promptText !== 'string' || !parsed.promptText.trim()) return null;
    return parsed;
  } catch {
    return null;
  }
}

function loadHandoffRecord(folder = '') {
  const trimmedFolder = String(folder || '').trim();
  const dirResolved = path.resolve(HANDOFFS_DIR);
  if (trimmedFolder) {
    const key = safeHandoffKey(trimmedFolder);
    if (!key) return null;
    const filePath = path.resolve(dirResolved, key + '.json');
    if (!filePath.startsWith(dirResolved + path.sep)) return null;
    return readHandoffFile(filePath);
  }
  let entries;
  try { entries = fs.readdirSync(dirResolved, { withFileTypes: true }); } catch { return null; }
  let best = null;
  let bestMs = -1;
  for (const ent of entries) {
    if (!ent.isFile() || !ent.name.endsWith('.json')) continue;
    const filePath = path.resolve(dirResolved, ent.name);
    if (!filePath.startsWith(dirResolved + path.sep)) continue;
    const rec = readHandoffFile(filePath);
    if (!rec) continue;
    const ts = Date.parse(rec.createdAt || '') || 0;
    if (!best || ts > bestMs) { best = rec; bestMs = ts; }
  }
  return best;
}

function handleHandoffSave(id, msg) {
  try {
    const saved = saveHandoffRecord(msg?.handoff || msg);
    logHost('info', 'handoff.save', { folder: saved.handoff.folder, sectorNum: saved.handoff.sectorNum, bytes: saved.bytes, truncated: saved.truncated });
    sendMessage({ id, ok: true, key: saved.key, bytes: saved.bytes, truncated: saved.truncated, handoff: saved.handoff });
  } catch (e) {
    sendMessage({ id, ok: false, error: redactSecrets(e.message || String(e)) });
  }
}

function handleHandoffLoad(id, msg) {
  try {
    const handoff = loadHandoffRecord(msg?.folder || '');
    sendMessage({ id, ok: true, handoff: handoff || null });
  } catch (e) {
    sendMessage({ id, ok: false, error: redactSecrets(e.message || String(e)) });
  }
}

// ---- Empirical AI Studio usage ledger (append-only JSONL, DST-safe Pacific day) ----
const PACIFIC_DAY_FMT = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'America/Los_Angeles',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit'
});
const USAGE_KINDS = new Set(['turn_sent', 'turn_end', 'quota_hit']);
const USAGE_OUTCOMES = new Set(['ok', 'quota', 'error', 'safety', 'aborted', 'pending']);
const USAGE_TOKEN_SOURCES = new Set(['page', 'estimated']);
const USAGE_BILLING_MODES = new Set(['paid_key', 'free', 'pro', 'unknown']);
const USAGE_QUOTA_KINDS = new Set(['token_cap', 'rate_or_rpd', 'unknown']);
const RATE_OR_RPD_RE = /\b(?:tpm|rpm|rpd|429|too\s+many\s+requests?|per\s+minute|per\s+second|rate\s+limit|requests?\s+per\s+day|requests?\s*\/\s*(?:day|min|sec)|tokens?\s*\/\s*min|daily\s+request\s+limit|daily\s+limit\s+of\s+requests?)\b/i;

function isValidCalendarDay(day) {
  const m = String(day || '').match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) return false;
  const y = Number(m[1]), mo = Number(m[2]), d = Number(m[3]);
  const dt = new Date(Date.UTC(y, mo - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === mo - 1 && dt.getUTCDate() === d;
}

function scrubEmails(text) {
  return String(text || '').replace(/\S+@\S+\.\S+/g, '[REDACTED_EMAIL]');
}

function scrubUsageSecrets(text) {
  return redactSecrets(scrubEmails(text))
    .replace(/\bya29\.[A-Za-z0-9_-]+/g, '[REDACTED_OAUTH]')
    .replace(/\beyJ[A-Za-z0-9_-]+\.eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/g, '[REDACTED_JWT]')
    .replace(/([?&](?:key|api_key|access_token|refresh_token)=)[^&\s]+/gi, '$1[REDACTED]');
}

function classifyQuotaKind(errorSnippet) {
  const s = String(errorSnippet || '').trim();
  if (!s) return 'unknown';
  if (RATE_OR_RPD_RE.test(s)) return 'rate_or_rpd';
  if (/\b(?:tokens?|context\s+budget|quota\s+exceeded|daily\s+limit|usage\s+limit|try\s+again\s+tomorrow|free\s+plan\s+limit|pro\s+limit|token\s+quota|token\s+limit)\b/i.test(s)) {
    return 'token_cap';
  }
  return 'unknown';
}

function isDomHashAccountKey(k) {
  return typeof k === 'string' && /^[a-f0-9]{8}$/i.test(k);
}

function preferAccountKey(a, b) {
  const sa = sanitizeUsageAccountKey(a);
  const sb = sanitizeUsageAccountKey(b);
  if (isDomHashAccountKey(sa)) return sa;
  if (isDomHashAccountKey(sb)) return sb;
  if (sa !== 'unknown') return sa;
  return sb;
}

function pacificDayKey(tsMs = Date.now()) {
  const d = new Date(Number.isFinite(Number(tsMs)) ? Number(tsMs) : Date.now());
  const parts = PACIFIC_DAY_FMT.formatToParts(d);
  const y = parts.find(p => p.type === 'year')?.value || '1970';
  const m = parts.find(p => p.type === 'month')?.value || '01';
  const day = parts.find(p => p.type === 'day')?.value || '01';
  return `${y}-${m}-${day}`;
}

function usageMonthFile(pacificDay, usageDir = USAGE_DIR) {
  const match = String(pacificDay || '').match(/^(\d{4}-\d{2})-\d{2}$/);
  const ym = match ? match[1] : pacificDayKey().slice(0, 7);
  return path.join(usageDir, `events-${ym}.jsonl`);
}

function sanitizeUsageAccountKey(raw) {
  const s = String(raw || '').trim();
  if (!s || /[@\s]/.test(s)) return 'unknown';
  if (/^[a-f0-9]{8}$/i.test(s)) return s.toLowerCase();
  if (/^(?:prof|slot|local):[a-zA-Z0-9_-]{1,24}$/.test(s)) return s;
  return 'unknown';
}

function safeNonNegInt(v) {
  if (v === null || v === undefined || v === '') return null;
  const n = Math.round(Number(v));
  return Number.isFinite(n) && n >= 0 ? n : null;
}

function sanitizeUsageEvent(raw = {}) {
  const kind = String(raw?.kind || '').trim();
  if (!USAGE_KINDS.has(kind)) throw Error(`Unsupported usage event kind: ${kind || '(empty)'}`);
  const tsNum = Number(raw?.ts);
  const ts = Number.isFinite(tsNum) && tsNum > 0 ? Math.round(tsNum) : Date.now();
  const pacificDay = isValidCalendarDay(raw?.pacificDay)
    ? String(raw.pacificDay)
    : pacificDayKey(ts);
  const accountKey = sanitizeUsageAccountKey(raw?.accountKey);
  const model = scrubUsageSecrets(String(raw?.model || '').replace(/[\r\n\t]+/g, ' ').trim()).slice(0, 80) || 'unknown';
  const promptId = /^[A-Za-z0-9_-]{1,80}$/.test(String(raw?.promptId || '')) ? String(raw.promptId) : '';
  const turnId = /^[A-Za-z0-9_.:-]{1,80}$/.test(String(raw?.turnId || '')) ? String(raw.turnId) : '';
  const replyFingerprint = /^[A-Za-z0-9_.:-]{1,80}$/.test(String(raw?.replyFingerprint || '')) ? String(raw.replyFingerprint) : '';
  const outcomeRaw = String(raw?.outcome || (kind === 'quota_hit' ? 'quota' : 'pending')).trim().toLowerCase();
  const outcome = USAGE_OUTCOMES.has(outcomeRaw) ? outcomeRaw : 'pending';
  const sourceRaw = String(raw?.tokenSource || 'estimated').trim().toLowerCase();
  const tokenSource = USAGE_TOKEN_SOURCES.has(sourceRaw) ? sourceRaw : 'estimated';
  const billingRaw = String(raw?.billingMode || 'unknown').trim().toLowerCase();
  const billingMode = USAGE_BILLING_MODES.has(billingRaw) ? billingRaw : 'unknown';
  const thinkingLevel = scrubUsageSecrets(String(raw?.thinkingLevel || '').replace(/[\r\n\t]+/g, ' ').trim()).slice(0, 24);
  const ev = {
    v: 1,
    kind,
    ts,
    pacificDay,
    accountKey,
    model,
    tokenSource,
    outcome,
    billingMode
  };
  if (turnId) ev.turnId = turnId;
  if (replyFingerprint) ev.replyFingerprint = replyFingerprint;
  if (promptId) ev.promptId = promptId;
  const turnSeq = safeNonNegInt(raw?.turnSeqInChat);
  if (turnSeq !== null) ev.turnSeqInChat = turnSeq;
  if (thinkingLevel) ev.thinkingLevel = thinkingLevel;
  if (typeof raw?.groundingOn === 'boolean') ev.groundingOn = raw.groundingOn;
  if (typeof raw?.preReplyCaptured === 'boolean') ev.preReplyCaptured = raw.preReplyCaptured;
  const preReplyTokens = safeNonNegInt(raw?.preReplyTokens);
  if (preReplyTokens !== null) ev.preReplyTokens = preReplyTokens;
  const beforeSendTokens = safeNonNegInt(raw?.beforeSendTokens);
  if (beforeSendTokens !== null) ev.beforeSendTokens = beforeSendTokens;
  const postReplyTokens = safeNonNegInt(raw?.postReplyTokens);
  if (postReplyTokens !== null) ev.postReplyTokens = postReplyTokens;
  const visibleOutTok = safeNonNegInt(raw?.visibleOutTok);
  if (visibleOutTok !== null) ev.visibleOutTok = visibleOutTok;
  const estUserTokens = safeNonNegInt(raw?.estUserTokens);
  if (estUserTokens !== null) ev.estUserTokens = estUserTokens;
  const thinkingDurationMs = safeNonNegInt(raw?.thinkingDurationMs);
  if (thinkingDurationMs !== null) ev.thinkingDurationMs = thinkingDurationMs;
  const resetMs = safeNonNegInt(raw?.resetMs);
  if (resetMs !== null && resetMs > 0) ev.resetMs = resetMs;
  if (raw?.errorSnippet) {
    const cleanErr = scrubUsageSecrets(String(raw.errorSnippet).replace(/\s+/g, ' ').trim()).slice(0, 200);
    if (cleanErr) ev.errorSnippet = cleanErr;
  }
  if (kind === 'quota_hit') {
    const qkRaw = String(raw?.quotaKind || '').trim().toLowerCase();
    ev.quotaKind = USAGE_QUOTA_KINDS.has(qkRaw) ? qkRaw : classifyQuotaKind(ev.errorSnippet);
  }
  const line = JSON.stringify(ev);
  if (Buffer.byteLength(line, 'utf8') > USAGE_MAX_EVENT_BYTES) {
    delete ev.errorSnippet;
  }
  if (Buffer.byteLength(JSON.stringify(ev), 'utf8') > USAGE_MAX_EVENT_BYTES) {
    throw Error('Usage event exceeds max size.');
  }
  return ev;
}

function appendUsageEvent(raw, { usageDir = USAGE_DIR } = {}) {
  const ev = sanitizeUsageEvent(raw);
  try {
    const st = fs.lstatSync(usageDir);
    if (st.isSymbolicLink() || !st.isDirectory()) throw Error('Usage directory must be a real directory.');
  } catch (e) {
    if (e.code !== 'ENOENT') throw e;
    fs.mkdirSync(usageDir, { recursive: true, mode: 0o700 });
  }
  const filePath = usageMonthFile(ev.pacificDay, usageDir);
  const line = JSON.stringify(ev) + '\n';
  withFileLock(filePath + '.lock', () => {
    try {
      const fst = fs.lstatSync(filePath);
      if (fst.isSymbolicLink() || !fst.isFile()) throw Error('Usage ledger file must be a regular file.');
    } catch (e) {
      if (e.code !== 'ENOENT') throw e;
    }
    const flags = fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_APPEND | (fs.constants.O_NOFOLLOW || 0);
    const fd = fs.openSync(filePath, flags, 0o600);
    try {
      fs.writeSync(fd, line, undefined, 'utf8');
    } finally {
      fs.closeSync(fd);
    }
    if (process.platform !== 'win32') {
      try { fs.chmodSync(filePath, 0o600); } catch {}
    }
  });
  return { filePath, event: ev };
}

function readUsageEvents({ usageDir = USAGE_DIR, maxFiles = 3, targetDay = '' } = {}) {
  let entries;
  try { entries = fs.readdirSync(usageDir, { withFileTypes: true }); } catch { return []; }
  const all = entries
    .filter(e => e.isFile() && /^events-\d{4}-\d{2}\.jsonl$/.test(e.name))
    .map(e => e.name)
    .sort();
  const picked = new Set(all.slice(-Math.max(1, Math.min(24, Number(maxFiles) || 3))));
  if (isValidCalendarDay(targetDay)) {
    const want = `events-${targetDay.slice(0, 7)}.jsonl`;
    if (all.includes(want)) picked.add(want);
  }
  const files = [...picked].sort();
  const out = [];
  for (const name of files) {
    const filePath = path.join(usageDir, name);
    let content = '';
    try { content = fs.readFileSync(filePath, 'utf8'); } catch { continue; }
    for (const line of content.split(/\r?\n/)) {
      if (!line.trim()) continue;
      try {
        const obj = JSON.parse(line);
        if (obj && typeof obj === 'object' && USAGE_KINDS.has(obj.kind)) out.push(obj);
      } catch {}
    }
  }
  return out;
}

function summarizeUsage({ pacificDay = '', accountKey = '', model = '', maxFiles = 3, usageDir = USAGE_DIR } = {}) {
  const targetDay = isValidCalendarDay(pacificDay) ? String(pacificDay) : pacificDayKey();
  const filterAccRaw = String(accountKey || '').trim();
  const filterAcc = filterAccRaw ? sanitizeUsageAccountKey(filterAccRaw) : '';
  const invalidFilter = Boolean(filterAccRaw && filterAcc === 'unknown' && filterAccRaw.toLowerCase() !== 'unknown');
  const filterModel = String(model || '').trim().toLowerCase();
  const events = invalidFilter ? [] : readUsageEvents({ usageDir, maxFiles, targetDay });

  // Merge turn_sent + turn_end by turnId so each logical turn is counted once.
  // Always prefer a real captured page-sourced preReplyTokens over an estimated one.
  const isCapturedPage = ev => ev && ev.tokenSource === 'page' && safeNonNegInt(ev.preReplyTokens) !== null && ev.preReplyCaptured !== false;
  const pickPreAndSource = (sentEv, endEv) => {
    const sentPage = isCapturedPage(sentEv);
    const endPage = isCapturedPage(endEv);
    if (endPage) return { preReplyTokens: safeNonNegInt(endEv.preReplyTokens), preReplyCaptured: true, tokenSource: 'page' };
    if (sentPage) return { preReplyTokens: safeNonNegInt(sentEv.preReplyTokens), preReplyCaptured: true, tokenSource: 'page' };
    const fallbackPre = safeNonNegInt(endEv?.preReplyTokens) ?? safeNonNegInt(sentEv?.preReplyTokens) ?? null;
    return { preReplyTokens: fallbackPre, preReplyCaptured: false, tokenSource: 'estimated' };
  };

  const turns = new Map();
  let anonSeq = 0;
  const rawQuotaHits = [];
  for (const ev of events) {
    if (ev.kind === 'quota_hit') { rawQuotaHits.push(ev); continue; }
    const key = ev.turnId || `${ev.pacificDay}:${ev.accountKey}:${ev.ts}:${++anonSeq}`;
    const prev = turns.get(key);
    if (!prev) {
      const cap = isCapturedPage(ev);
      turns.set(key, {
        ...ev,
        sentTs: ev.kind === 'turn_sent' ? ev.ts : ev.ts,
        preReplyCaptured: cap,
        tokenSource: cap ? 'page' : 'estimated',
        outcome: ev.kind === 'turn_end' ? (ev.outcome || 'ok') : 'pending'
      });
    } else if (ev.kind === 'turn_sent') {
      const picked = pickPreAndSource(ev, prev);
      turns.set(key, {
        ...prev,
        sentTs: ev.ts,
        pacificDay: ev.pacificDay || prev.pacificDay,
        model: ev.model && ev.model !== 'unknown' ? ev.model : prev.model,
        accountKey: preferAccountKey(ev.accountKey, prev.accountKey),
        promptId: ev.promptId || prev.promptId || '',
        turnSeqInChat: ev.turnSeqInChat ?? prev.turnSeqInChat ?? null,
        thinkingLevel: prev.thinkingLevel || ev.thinkingLevel || '',
        groundingOn: typeof prev.groundingOn === 'boolean' ? prev.groundingOn : ev.groundingOn,
        billingMode: prev.billingMode && prev.billingMode !== 'unknown' ? prev.billingMode : (ev.billingMode || 'unknown'),
        beforeSendTokens: ev.beforeSendTokens ?? prev.beforeSendTokens ?? null,
        estUserTokens: ev.estUserTokens ?? prev.estUserTokens ?? null,
        ...picked
      });
    } else {
      // turn_end arrives after turn_sent: preserve turn_sent's pacificDay/model, upgrade accountKey to DOM hash if available.
      const picked = pickPreAndSource(prev, ev);
      turns.set(key, {
        ...prev,
        accountKey: preferAccountKey(prev.accountKey, ev.accountKey),
        outcome: ev.outcome || prev.outcome || 'ok',
        postReplyTokens: safeNonNegInt(ev.postReplyTokens) ?? safeNonNegInt(prev.postReplyTokens) ?? null,
        visibleOutTok: picked.tokenSource === 'page' ? (safeNonNegInt(ev.visibleOutTok) ?? safeNonNegInt(prev.visibleOutTok) ?? null) : null,
        thinkingDurationMs: ev.thinkingDurationMs ?? prev.thinkingDurationMs ?? null,
        resetMs: ev.resetMs ?? prev.resetMs ?? null,
        ...picked
      });
    }
  }

  // Reconcile quota_hit accountKey with merged turns before deduplicating and summing.
  const seenQuotaKeys = new Set();
  const quotaHits = [];
  for (const rawQ of rawQuotaHits) {
    const linked = rawQ.turnId ? turns.get(rawQ.turnId) : null;
    const q = linked ? {
      ...rawQ,
      accountKey: preferAccountKey(linked.accountKey, rawQ.accountKey),
      model: linked.model && linked.model !== 'unknown' ? linked.model : rawQ.model,
      pacificDay: linked.pacificDay || rawQ.pacificDay
    } : rawQ;
    const dk = q.turnId
      ? `t:${q.pacificDay}:${q.accountKey}:${q.model}:${q.turnId}`
      : q.replyFingerprint
      ? `fp:${q.pacificDay}:${q.accountKey}:${q.model}:${q.replyFingerprint}`
      : `ts:${q.pacificDay}:${q.accountKey}:${q.model}:${Math.floor((q.ts || 0) / 60_000)}`;
    if (seenQuotaKeys.has(dk)) continue;
    seenQuotaKeys.add(dk);
    quotaHits.push(q);
  }

  const pageTurnList = [];
  const today = {
    pacificDay: targetDay,
    inputTokensPage: 0,
    visibleOutTokPage: 0,
    inputTokensEst: 0,
    turns: 0,
    pageTurns: 0,
    estTurns: 0,
    errors: 0,
    safetyBlocks: 0,
    aborts: 0,
    quotaHits: 0
  };
  const byBucket = new Map();
  const ensureBucket = (acc, mod) => {
    const k = `${acc}\t${mod}`;
    if (!byBucket.has(k)) {
      byBucket.set(k, {
        accountKey: acc,
        model: mod,
        inputTokensPage: 0,
        visibleOutTokPage: 0,
        inputTokensEst: 0,
        turns: 0,
        pageTurns: 0,
        estTurns: 0,
        errors: 0,
        safetyBlocks: 0,
        aborts: 0,
        quotaHits: 0
      });
    }
    return byBucket.get(k);
  };

  for (const t of turns.values()) {
    const realPageIn = safeNonNegInt(t.preReplyTokens);
    const isPage = t.tokenSource === 'page' && realPageIn !== null;
    const inTok = isPage ? realPageIn : (safeNonNegInt(t.preReplyTokens) ?? safeNonNegInt(t.estUserTokens) ?? 0);
    const outTok = isPage ? (safeNonNegInt(t.visibleOutTok) ?? 0) : 0;
    if (isPage) {
      pageTurnList.push({
        pacificDay: t.pacificDay,
        accountKey: t.accountKey,
        model: t.model,
        ts: t.sentTs || t.ts || 0,
        pageIn: realPageIn
      });
    }
    if (t.pacificDay !== targetDay) continue;
    if (filterAcc && t.accountKey !== filterAcc) continue;
    if (filterModel && String(t.model || '').toLowerCase() !== filterModel) continue;

    today.turns += 1;
    const b = ensureBucket(t.accountKey, t.model);
    b.turns += 1;
    if (isPage) {
      today.pageTurns += 1;
      today.inputTokensPage += realPageIn;
      today.visibleOutTokPage += outTok;
      b.pageTurns += 1;
      b.inputTokensPage += realPageIn;
      b.visibleOutTokPage += outTok;
    } else {
      today.estTurns += 1;
      today.inputTokensEst += inTok;
      b.estTurns += 1;
      b.inputTokensEst += inTok;
    }
    if (t.outcome === 'error') { today.errors += 1; b.errors += 1; }
    else if (t.outcome === 'safety') { today.safetyBlocks += 1; b.safetyBlocks += 1; }
    else if (t.outcome === 'aborted') { today.aborts += 1; b.aborts += 1; }
  }

  // Learn empirical caps using cumulative page-source input tokens UP TO q.ts (never post-hit turns),
  // and exclude TPM/RPM/RPD rate-limit hits from poisoning minObservedPageInputTokens.
  const learnedMap = new Map();
  for (const q of quotaHits) {
    if (filterAcc && q.accountKey !== filterAcc) continue;
    if (filterModel && String(q.model || '').toLowerCase() !== filterModel) continue;
    if (q.pacificDay === targetDay) {
      today.quotaHits += 1;
      const b = ensureBucket(q.accountKey, q.model);
      b.quotaHits += 1;
    }
    const qKind = q.quotaKind || classifyQuotaKind(q.errorSnippet);
    const qTs = q.ts || 0;
    let observedPageTokens = 0;
    for (const pt of pageTurnList) {
      if (pt.pacificDay === q.pacificDay && pt.accountKey === q.accountKey && pt.model === q.model && pt.ts <= qTs) {
        observedPageTokens += pt.pageIn;
      }
    }
    if (observedPageTokens === 0 && isCapturedPage(q)) {
      observedPageTokens = safeNonNegInt(q.preReplyTokens) || 0;
    }
    const ck = `${q.accountKey}\t${q.model}`;
    const prev = learnedMap.get(ck) || {
      accountKey: q.accountKey,
      model: q.model,
      hits: 0,
      rpdHits: 0,
      unknownHits: 0,
      minObservedPageInputTokens: null,
      latestObservedPageInputTokens: null,
      lastHitAt: 0,
      lastTokenCapHitAt: 0,
      lastResetMs: null
    };
    prev.hits += 1;
    // ONLY confirmed token_cap hits update minObservedPageInputTokens (never rate_or_rpd or unknown).
    if (qKind === 'rate_or_rpd') {
      prev.rpdHits += 1;
    } else if (qKind === 'token_cap' && observedPageTokens > 0) {
      prev.minObservedPageInputTokens = prev.minObservedPageInputTokens == null
        ? observedPageTokens
        : Math.min(prev.minObservedPageInputTokens, observedPageTokens);
      if (qTs >= prev.lastTokenCapHitAt) {
        prev.lastTokenCapHitAt = qTs;
        prev.latestObservedPageInputTokens = observedPageTokens;
        prev.lastResetMs = safeNonNegInt(q.resetMs);
      }
    } else if (qKind === 'unknown') {
      prev.unknownHits += 1;
    }
    if (qTs >= prev.lastHitAt) prev.lastHitAt = qTs;
    learnedMap.set(ck, prev);
  }

  return {
    pacificDay: targetDay,
    today,
    buckets: [...byBucket.values()].sort((a, b) => (b.inputTokensPage + b.inputTokensEst) - (a.inputTokensPage + a.inputTokensEst)),
    learnedCaps: [...learnedMap.values()].filter(c => c.hits >= 1),
    totalEvents: events.length
  };
}

function handleUsageAppend(id, msg) {
  try {
    const saved = appendUsageEvent(msg?.event || msg);
    sendMessage({ id, ok: true, event: saved.event });
  } catch (e) {
    sendMessage({ id, ok: false, error: redactSecrets(e.message || String(e)) });
  }
}

function handleUsageSummary(id, msg) {
  try {
    const summary = summarizeUsage({
      pacificDay: msg?.pacificDay || '',
      accountKey: msg?.accountKey || '',
      model: msg?.model || '',
      maxFiles: msg?.maxFiles || 3
    });
    sendMessage({ id, ok: true, summary });
  } catch (e) {
    sendMessage({ id, ok: false, error: redactSecrets(e.message || String(e)) });
  }
}

// ---- Git auto-branch helpers (in-place branch, never discards dirty edits) ---
const AUTO_BRANCH_PREFIX = 'prompt-fs/auto-';
const MAX_GIT_LIST = 50;

function runGit(cwd, args, { timeoutMs = 15_000, input = undefined } = {}) {
  try {
    const stdout = execFileSync('git', args, {
      cwd,
      encoding: 'utf8',
      windowsHide: true,
      timeout: timeoutMs,
      maxBuffer: 4 * 1024 * 1024,
      input,
      stdio: ['pipe', 'pipe', 'pipe']
    });
    return { ok: true, stdout: String(stdout || ''), stderr: '' };
  } catch (e) {
    const stdout = e.stdout ? String(e.stdout) : '';
    const stderr = e.stderr ? String(e.stderr) : '';
    const msg = (stderr || stdout || e.message || 'git command failed').trim();
    return { ok: false, stdout, stderr, message: msg, status: e.status ?? null };
  }
}

function parsePorcelainZ(stdout) {
  const parts = String(stdout || '').split('\0');
  const files = [];
  for (let i = 0; i < parts.length; i++) {
    const entry = parts[i];
    if (!entry || entry.length < 4) continue;
    const x = entry[0], y = entry[1];
    const rel = entry.slice(3).replace(/\\/g, '/');
    if (rel) files.push(rel);
    if (x === 'R' || x === 'C' || y === 'R' || y === 'C') i += 1; // skip orig path
  }
  return [...new Set(files)];
}

function parsePorcelainZDetailed(stdout) {
  const parts = String(stdout || '').split('\0');
  const entries = [];
  for (let i = 0; i < parts.length; i++) {
    const entry = parts[i];
    if (!entry || entry.length < 4) continue;
    const x = entry[0], y = entry[1];
    const rel = entry.slice(3).replace(/\\/g, '/');
    if (rel) entries.push({ rel, x, y, isUntracked: x === '?' && y === '?' });
    if (x === 'R' || x === 'C' || y === 'R' || y === 'C') i += 1;
  }
  const map = new Map();
  for (const e of entries) {
    const prev = map.get(e.rel);
    if (!prev) { map.set(e.rel, e); continue; }
    if (prev.isUntracked && !e.isUntracked) map.set(e.rel, e);
  }
  return [...map.values()];
}

function isSafeAutoApplyGitPath(relPath) {
  const norm = String(relPath || '').replace(/\\/g, '/').replace(/^\.\//, '').trim();
  if (!norm || !isSafeRelativePath(norm)) return false;
  const lower = norm.toLowerCase();
  if (lower === '.git' || lower.startsWith('.git/')) return false;
  if (lower === '.github/workflows' || lower.startsWith('.github/workflows/')) return false;
  return true;
}

function formatAutoBranchName(date = new Date()) {
  const pad = n => String(n).padStart(2, '0');
  return `${AUTO_BRANCH_PREFIX}${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}-${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`;
}

function resolveGitRepoRoot(cwd) {
  const res = runGit(cwd, ['rev-parse', '--show-toplevel']);
  if (!res.ok) return null;
  const top = res.stdout.trim();
  return top ? path.resolve(top) : null;
}

function listDirtyFiles(repoRoot) {
  const res = runGit(repoRoot, ['status', '--porcelain=v1', '-z', '-uall']);
  if (!res.ok) return [];
  return parsePorcelainZ(res.stdout);
}

function listDirtyFilesDetailed(repoRoot) {
  const res = runGit(repoRoot, ['status', '--porcelain=v1', '-z', '-uall']);
  if (!res.ok) return [];
  return parsePorcelainZDetailed(res.stdout);
}

function getGitInfo({ folder = '', cwd = '' } = {}) {
  const resolvedCwd = resolveExecCwd({ kind: 'cmd', folder, cwd }, '');
  const repoRoot = resolveGitRepoRoot(resolvedCwd);
  if (!repoRoot) return { ok: true, isRepo: false, cwd: resolvedCwd };
  const branchRes = runGit(repoRoot, ['branch', '--show-current']);
  const branch = branchRes.ok ? branchRes.stdout.trim() : '';
  const headRes = runGit(repoRoot, ['rev-parse', 'HEAD']);
  const head = headRes.ok ? headRes.stdout.trim() : '';
  const shortHead = head ? head.slice(0, 7) : '';
  const allDirty = listDirtyFiles(repoRoot);
  const statRes = runGit(repoRoot, ['diff', '--shortstat', 'HEAD']);
  const dirtyStat = (statRes.ok ? statRes.stdout : (runGit(repoRoot, ['diff', '--shortstat']).stdout || '')).trim();
  const cfg = loadConfig();
  const stored = folder && cfg.autoBranches ? cfg.autoBranches[folder] || null : null;
  const isAutoBranch = branch.startsWith(AUTO_BRANCH_PREFIX);
  const meta = isAutoBranch && stored && stored.autoBranch === branch ? stored : null;
  let autoCommitCount = 0;
  let autoCommits = [];
  if (isAutoBranch && meta?.baseRef) {
    const cntRes = runGit(repoRoot, ['rev-list', '--count', `${meta.baseRef}..HEAD`]);
    if (cntRes.ok) autoCommitCount = Math.max(0, Number.parseInt(cntRes.stdout.trim(), 10) || 0);
    const logRes = runGit(repoRoot, ['log', '--oneline', `-n`, String(MAX_GIT_LIST), `${meta.baseRef}..HEAD`]);
    if (logRes.ok) autoCommits = logRes.stdout.split(/\r?\n/).map(l => l.trim()).filter(Boolean);
  }
  return {
    ok: true,
    isRepo: true,
    cwd: resolvedCwd,
    repoRoot,
    branch,
    detached: !branch,
    head,
    shortHead,
    isAutoBranch,
    baseBranch: meta?.baseBranch || null,
    baseRef: meta?.baseRef || null,
    dirtyAtStart: Array.isArray(meta?.dirtyAtStart) ? meta.dirtyAtStart.slice(0, MAX_GIT_LIST) : [],
    dirtyAtStartCount: Array.isArray(meta?.dirtyAtStart) ? meta.dirtyAtStart.length : 0,
    dirtyFiles: allDirty.slice(0, MAX_GIT_LIST),
    dirtyCount: allDirty.length,
    dirtyStat,
    autoCommitCount,
    autoCommits
  };
}

function gitStartAutoBranch({ folder = '', cwd = '' } = {}) {
  const key = String(folder || '').trim();
  if (!key) throw new Error('Missing folder name.');
  const info = getGitInfo({ folder: key, cwd });
  if (!info.isRepo) throw new Error('Linked folder is not a git repository.');
  if (info.detached) throw new Error('Repository is in detached HEAD state. Check out a branch first.');
  const repoRoot = info.repoRoot;
  const allDirty = listDirtyFiles(repoRoot);
  if (info.isAutoBranch) {
    const updated = withFileLock(CONFIG_PATH + '.lock', () => {
      const cfg = loadConfig({ strict: true });
      cfg.autoBranches = cfg.autoBranches || {};
      const existing = cfg.autoBranches[key];
      if (!existing || existing.autoBranch !== info.branch) {
        cfg.autoBranches[key] = {
          autoBranch: info.branch,
          baseBranch: null,
          baseRef: info.head,
          dirtyAtStart: allDirty.slice(0, 200),
          createdAt: new Date().toISOString()
        };
        saveConfig(cfg);
      }
      return cfg.autoBranches[key];
    });
    logHost('info', 'git.auto_branch_reuse', { folder: key, branch: updated.autoBranch, dirtyCount: allDirty.length });
    return { ...getGitInfo({ folder: key, cwd: info.cwd }), reused: true };
  }
  let target = formatAutoBranchName();
  for (let n = 2; n < 50; n++) {
    const exists = runGit(repoRoot, ['rev-parse', '--verify', '--quiet', `refs/heads/${target}`]);
    if (!exists.ok) break;
    target = `${formatAutoBranchName()}-${n}`;
  }
  // Never stash, reset, or drop uncommitted changes: git checkout -b carries them intact.
  const checkoutRes = runGit(repoRoot, ['checkout', '-b', target]);
  if (!checkoutRes.ok) throw new Error(`Could not create auto branch "${target}": ${checkoutRes.message}`);
  withFileLock(CONFIG_PATH + '.lock', () => {
    const cfg = loadConfig({ strict: true });
    cfg.autoBranches = cfg.autoBranches || {};
    cfg.autoBranches[key] = {
      autoBranch: target,
      baseBranch: info.branch,
      baseRef: info.head,
      dirtyAtStart: allDirty.slice(0, 200),
      createdAt: new Date().toISOString()
    };
    saveConfig(cfg);
  });
  logHost('info', 'git.auto_branch_start', { folder: key, branch: target, baseBranch: info.branch, baseRef: info.shortHead, dirtyCount: allDirty.length });
  return { ...getGitInfo({ folder: key, cwd: info.cwd }), reused: false, created: true };
}

function gitCommitApplied({ folder = '', cwd = '', files = [], message = '' } = {}) {
  const key = String(folder || '').trim();
  const resolvedCwd = resolveExecCwd({ kind: 'cmd', folder: key, cwd }, '');
  const repoRoot = resolveGitRepoRoot(resolvedCwd);
  if (!repoRoot) throw new Error('Linked folder is not a git repository.');
  const branchRes = runGit(repoRoot, ['branch', '--show-current']);
  const branch = branchRes.ok ? branchRes.stdout.trim() : '';
  if (!branch.startsWith(AUTO_BRANCH_PREFIX)) {
    throw new Error(`Refusing to auto-commit on non-auto branch "${branch || 'DETACHED'}".`);
  }
  const normalized = [];
  const skippedUnsafe = [];
  const seen = new Set();
  for (const raw of (Array.isArray(files) ? files : [])) {
    const rel = String(raw || '').replace(/\\/g, '/').replace(/^\.\//, '').trim();
    if (!rel || seen.has(rel)) continue;
    seen.add(rel);
    if (!isSafeAutoApplyGitPath(rel)) { skippedUnsafe.push(rel); continue; }
    const abs = path.resolve(repoRoot, rel);
    const back = path.relative(repoRoot, abs);
    if (!back || back.startsWith('..') || path.isAbsolute(back)) { skippedUnsafe.push(rel); continue; }
    normalized.push(back.replace(/\\/g, '/'));
  }
  if (!normalized.length) {
    return { ok: true, committed: false, reason: 'no_valid_files', branch, files: [], skippedIgnored: [], skippedUnsafe };
  }
  // Skip files matched by .gitignore cleanly instead of failing git add.
  const ignRes = runGit(repoRoot, ['check-ignore', '-z', '--stdin'], { input: normalized.join('\0') + '\0' });
  const ignoredSet = new Set(ignRes.stdout ? ignRes.stdout.split('\0').filter(Boolean).map(p => p.replace(/\\/g, '/')) : []);
  const skippedIgnored = normalized.filter(p => ignoredSet.has(p));
  const stagePaths = normalized.filter(p => !ignoredSet.has(p));
  if (!stagePaths.length) {
    return { ok: true, committed: false, reason: 'all_ignored', branch, files: [], skippedIgnored, skippedUnsafe };
  }
  const addRes = runGit(repoRoot, ['add', '--', ...stagePaths]);
  if (!addRes.ok) {
    return { ok: true, committed: false, reason: 'add_failed', warning: addRes.message, branch, files: [], skippedIgnored, skippedUnsafe };
  }
  const stagedRes = runGit(repoRoot, ['diff', '--cached', '--name-only', '-z', '--', ...stagePaths]);
  const staged = stagedRes.ok ? stagedRes.stdout.split('\0').filter(Boolean).map(p => p.replace(/\\/g, '/')) : [];
  if (!staged.length) {
    return { ok: true, committed: false, reason: 'no_changes', branch, files: [], skippedIgnored, skippedUnsafe };
  }
  const commitMsg = String(message || `prompt-fs: apply ${staged.length} file${staged.length === 1 ? '' : 's'}`).slice(0, 200);
  // --only commits ONLY the AI-applied paths, leaving any other agent's staged/unstaged work untouched.
  const commitRes = runGit(repoRoot, ['commit', '--only', '-m', commitMsg, '--', ...staged]);
  if (!commitRes.ok) {
    logHost('warn', 'git.commit_failed', { folder: key, branch, error: commitRes.message.slice(0, 300) });
    return { ok: true, committed: false, reason: 'commit_failed', warning: commitRes.message, branch, files: staged, skippedIgnored, skippedUnsafe };
  }
  const headRes = runGit(repoRoot, ['rev-parse', 'HEAD']);
  const sha = headRes.ok ? headRes.stdout.trim() : '';
  const shortSha = sha ? sha.slice(0, 7) : '';
  logHost('info', 'git.commit_applied', { folder: key, branch, sha: shortSha, count: staged.length });
  return { ok: true, committed: true, sha, shortSha, branch, files: staged, skippedIgnored, skippedUnsafe };
}

function gitFinishAutoBranch({ folder = '', cwd = '', mode = '' } = {}) {
  const key = String(folder || '').trim();
  if (!key) throw new Error('Missing folder name.');
  if (mode !== 'merge' && mode !== 'discard') throw new Error('Invalid mode (expected "merge" or "discard").');
  const info = getGitInfo({ folder: key, cwd });
  if (!info.isRepo) throw new Error('Linked folder is not a git repository.');
  if (!info.isAutoBranch) throw new Error(`Current branch "${info.branch || 'DETACHED'}" is not a prompt-fs auto branch.`);
  const baseBranch = info.baseBranch;
  if (!baseBranch) throw new Error('Base branch is not recorded for this auto branch. Switch/merge manually via git.');
  if (baseBranch === info.branch) throw new Error('Base branch matches current auto branch.');
  const baseVerify = runGit(info.repoRoot, ['rev-parse', '--verify', '--quiet', `refs/heads/${baseBranch}`]);
  if (!baseVerify.ok) throw new Error(`Base branch "${baseBranch}" no longer exists.`);

  const autoBranch = info.branch;
  const repoRoot = info.repoRoot;
  if (mode === 'discard') {
    // Never run git reset --hard or git clean: refuse if dirty files overlap branch commits.
    const diffRes = runGit(repoRoot, ['diff', '--name-only', '-z', `${baseBranch}..HEAD`]);
    const branchFiles = new Set(diffRes.ok ? diffRes.stdout.split('\0').filter(Boolean).map(p => p.replace(/\\/g, '/')) : []);
    const dirtyNow = listDirtyFiles(repoRoot);
    const overlap = dirtyNow.filter(p => branchFiles.has(p));
    if (overlap.length) {
      throw new Error(`Uncommitted changes overlap this auto branch (${overlap.slice(0, 5).join(', ')}). Commit or review them first so nothing is lost.`);
    }
    const coRes = runGit(repoRoot, ['checkout', baseBranch]);
    if (!coRes.ok) throw new Error(`Could not switch back to "${baseBranch}": ${coRes.message}`);
    const delRes = runGit(repoRoot, ['branch', '-D', autoBranch]);
    if (!delRes.ok) throw new Error(`Switched to "${baseBranch}", but could not delete "${autoBranch}": ${delRes.message}`);
    withFileLock(CONFIG_PATH + '.lock', () => {
      const cfg = loadConfig({ strict: true });
      if (cfg.autoBranches) delete cfg.autoBranches[key];
      saveConfig(cfg);
    });
    logHost('info', 'git.auto_branch_discard', { folder: key, discarded: autoBranch, baseBranch });
    return { ok: true, mode: 'discard', discardedBranch: autoBranch, baseBranch, ...getGitInfo({ folder: key, cwd: info.cwd }) };
  }

  // mode === 'merge'
  const coRes = runGit(repoRoot, ['checkout', baseBranch]);
  if (!coRes.ok) throw new Error(`Could not switch to "${baseBranch}": ${coRes.message}`);
  const mergeRes = runGit(repoRoot, ['merge', '--no-ff', '-m', `Merge ${autoBranch} into ${baseBranch}`, autoBranch]);
  if (!mergeRes.ok) {
    runGit(repoRoot, ['merge', '--abort']);
    runGit(repoRoot, ['checkout', autoBranch]);
    throw new Error(`Merge conflict or failure (aborted cleanly; still on ${autoBranch}): ${mergeRes.message}`);
  }
  const delRes = runGit(repoRoot, ['branch', '-d', autoBranch]);
  withFileLock(CONFIG_PATH + '.lock', () => {
    const cfg = loadConfig({ strict: true });
    if (cfg.autoBranches) delete cfg.autoBranches[key];
    saveConfig(cfg);
  });
  logHost('info', 'git.auto_branch_merge', { folder: key, merged: autoBranch, baseBranch, deleted: delRes.ok });
  return {
    ok: true,
    mode: 'merge',
    mergedBranch: autoBranch,
    baseBranch,
    branchDeleted: delRes.ok,
    ...getGitInfo({ folder: key, cwd: info.cwd })
  };
}

function handleGitInfo(id, msg) {
  try { sendMessage({ id, ...getGitInfo({ folder: msg.folder, cwd: msg.cwd }) }); }
  catch (e) { sendMessage({ id, ok: false, error: e.message || String(e), needsRoot: /No local path mapped|No project path/i.test(e.message || '') }); }
}
function handleGitStartAutoBranch(id, msg) {
  try { sendMessage({ id, ...gitStartAutoBranch({ folder: msg.folder, cwd: msg.cwd }) }); }
  catch (e) { sendMessage({ id, ok: false, error: e.message || String(e), needsRoot: /No local path mapped|No project path/i.test(e.message || '') }); }
}
function handleGitCommitApplied(id, msg) {
  try { sendMessage({ id, ...gitCommitApplied({ folder: msg.folder, cwd: msg.cwd, files: msg.files, message: msg.message }) }); }
  catch (e) { sendMessage({ id, ok: false, error: e.message || String(e) }); }
}
function handleGitFinishAutoBranch(id, msg) {
  try { sendMessage({ id, ...gitFinishAutoBranch({ folder: msg.folder, cwd: msg.cwd, mode: msg.mode }) }); }
  catch (e) { sendMessage({ id, ok: false, error: e.message || String(e) }); }
}

// ---- Colab Remote Sandbox helpers & handlers --------------------------------
const COLAB_SESSION_PREFIX = 'pfs-';
const COLAB_PROFILES = ['cpu', 'cpu-highmem', 't4', 't4-highmem', 'l4', 'a100', 'h100'];
const COLAB_PROFILE_RANK = Object.fromEntries(COLAB_PROFILES.map((p, i) => [p, i]));
const COLAB_PROFILE_ARGS = {
  cpu: [],
  'cpu-highmem': ['--high-mem'],
  t4: ['--gpu', 'T4'],
  't4-highmem': ['--gpu', 'T4', '--high-mem'],
  l4: ['--gpu', 'L4'],
  a100: ['--gpu', 'A100'],
  h100: ['--gpu', 'H100']
};
const COLAB_SYNC_MAX_BYTES = 200 * 1024 * 1024;
// Narrow: only exclude the observed untracked DuckDB spill dir (.tmp/duckdb_temp_*).
// Matches ONLY .tmp/duckdb_temp_* — not entire .tmp/ — to preserve legitimate untracked dirty inputs.
const COLAB_SYNC_IGNORE_RE = /(^|\/)\.tmp\/duckdb_temp_.*$/i;
// No silent per-file cap — oversized dirty files must error clearly.
const COLAB_SYNC_TIMEOUT_MS = 600_000; // 10 min: archive 60s + python 180s + upload 180s + extract 150s + margin
const COLAB_DEFAULT_IDLE_MIN = 45;
const COLAB_REAPER_INTERVAL_MS = 60_000;
const COLAB_OPERATION_LEASE_MS = 15 * 60_000; // exceeds the longest bounded exec or sync sequence
const COLAB_START_LEASE_MS = 120 * 60_000; // covers ten maximum-length attempts, probes and backoffs
const COLAB_DEFAULT_MAX_PROFILE = 't4';
const COLAB_DEFAULT_DAILY_CAP = 15;
const COLAB_DEFAULT_SESSION_CAP = 5;
const COLAB_DEFAULT_MIN_BALANCE = 20;
const COLAB_DEFAULT_MAX_CONCURRENT = 1;
const COLAB_SENSITIVE_PATH_RE = /(^|\/)(\.env(?:\..*)?|.*\.(pem|key|p12|pfx)|credentials(?:\..*)?|secrets?(?:\..*)?|id_(?:rsa|ed25519)|package-lock\.json|yarn\.lock)$/i;
const COLAB_ALWAYS_BLOCK_RES = [
  { label: 'Google Drive mount/access blocked on Colab', re: /\bdrivemount\b|\/content\/drive\b/i },
  { label: 'git push blocked on Colab', re: /\bgit\s+push\b/i },
  { label: 'Reading ~/.config blocked on Colab', re: /(?:~|\$HOME|%USERPROFILE%)\/\.config\b|\/root\/\.config\b|\.config\/colab-cli\b/i },
  { label: 'Printing env tokens/secrets blocked on Colab', re: /\b(?:printenv|env\s*$|os\.environ\b.*(?:print|json|dump)|echo\s+["']?\$\w*(?:TOKEN|SECRET|KEY|PASS|AUTH))/im }
];

let colabBinCache = { value: null, checkedAt: 0 };
let colabReaperTimer = null;
const activeColabOps = new Map();     // session -> { session, claim, kind, child, tmpDir, cancelled, cancelReason, stopRuntimeOnCancel, cancel }
const activeColabStarts = new Set();  // { profile, name, child, cancelled, cancel }
const activeColabChildren = new Set();

function cleanupActiveColabChildrenSync() {
  for (const op of activeColabOps.values()) {
    op.cancelled = true;
    op.cancelReason = 'host_shutdown';
    if (op.child) killProcessTreeSync(op.child);
    if (op.tmpDir) {
      try { fs.rmSync(op.tmpDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }); } catch {}
    }
  }
  activeColabOps.clear();
  for (const st of activeColabStarts) {
    st.cancelled = true;
    if (st.child) killProcessTreeSync(st.child);
  }
  activeColabStarts.clear();
  for (const child of activeColabChildren) {
    killProcessTreeSync(child);
  }
  activeColabChildren.clear();
}

function todayIsoDate() {
  return new Date().toISOString().slice(0, 10);
}

function isOwnedColabSession(name) {
  return typeof name === 'string' && name.startsWith(COLAB_SESSION_PREFIX);
}

function normalizeColabProfile(raw) {
  const p = String(raw || 'cpu').trim().toLowerCase();
  if (Object.prototype.hasOwnProperty.call(COLAB_PROFILE_RANK, p)) return p;
  return null;
}

function formatColabSessionName(profile, date = new Date()) {
  const pad = n => String(n).padStart(2, '0');
  const ts = `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}-${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`;
  return `${COLAB_SESSION_PREFIX}${profile}-${ts}`;
}

function resolveColabBin({ forceRefresh = false } = {}) {
  const cfg = loadConfig();
  if (cfg.colabBin && fs.existsSync(cfg.colabBin)) return cfg.colabBin;
  if (!forceRefresh && colabBinCache.value !== null && Date.now() - colabBinCache.checkedAt < DCG_CACHE_TTL_MS) {
    return colabBinCache.value;
  }
  const cmd = process.platform === 'win32' ? 'where.exe' : 'which';
  let found = '';
  try {
    const out = execFileSync(cmd, ['colab'], { encoding: 'utf8', timeout: 3000, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] });
    const first = String(out || '').split(/\r?\n/).map(s => s.trim()).find(Boolean);
    found = first && fs.existsSync(first) ? first : '';
  } catch {
    found = '';
  }
  colabBinCache = { value: found, checkedAt: Date.now() };
  return found;
}

function buildColabEnv() {
  const env = buildExecEnv({ stripSecrets: true });
  env.COLUMNS = '200';
  env.NO_COLOR = '1';
  env.PYTHONIOENCODING = 'utf-8';
  return env;
}

function colabSpawnSpec(bin, args) {
  if (/\.(?:cjs|mjs|js)$/i.test(bin)) {
    return { cmd: process.execPath, args: [bin, ...args], shell: false };
  }
  if (process.platform === 'win32' && /\.(?:cmd|bat)$/i.test(bin)) {
    return { cmd: bin, args, shell: true };
  }
  return { cmd: bin, args, shell: false };
}

function createBoundedCapture(limitChars = 1_500_000) {
  const half = Math.max(1024, Math.floor(limitChars / 2));
  const tailCap = Math.max(half, limitChars - half);
  let head = '';
  let tail = '';
  let total = 0;
  return {
    push(chunk) {
      const s = String(chunk || '');
      if (!s) return;
      total += s.length;
      if (head.length < half) {
        const take = Math.min(half - head.length, s.length);
        head += s.slice(0, take);
        const rest = s.slice(take);
        if (rest) {
          tail += rest;
          if (tail.length > tailCap) tail = tail.slice(-tailCap);
        }
      } else {
        tail += s;
        if (tail.length > tailCap) tail = tail.slice(-tailCap);
      }
    },
    text() {
      if (total <= limitChars) return head + tail;
      return `${head}\n… [${total - head.length - tail.length} chars omitted] …\n${tail}`;
    }
  };
}

function runColab(args, { timeoutMs = 60_000, cwd = undefined, bin = undefined, onSpawn = null, stallMs = 0, onOutput = null, capture = true } = {}) {
  const resolved = bin || resolveColabBin();
  if (!resolved) return Promise.resolve({ ok: false, notInstalled: true, exitCode: -1, stdout: '', stderr: 'Colab CLI (colab) not found.' });
  const spec = colabSpawnSpec(resolved, args);
  return new Promise(resolve => {
    const outCap = capture ? createBoundedCapture() : null;
    const errCap = capture ? createBoundedCapture() : null;
    let settled = false;
    let timedOut = false;
    let stalled = false;
    let timer = null;
    let stallTimer = null;
    let child = null;
    const getOut = () => (outCap ? outCap.text() : '');
    const getErr = () => (errCap ? errCap.text() : '');
    const finish = result => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (stallTimer) clearTimeout(stallTimer);
      if (child) activeColabChildren.delete(child);
      resolve(result);
    };
    const armStall = () => {
      if (!(stallMs > 0)) return;
      if (stallTimer) clearTimeout(stallTimer);
      stallTimer = setTimeout(() => {
        stalled = true;
        killProcessTree(child);
        const force = setTimeout(() => {
          finish({
            ok: false,
            exitCode: -1,
            stdout: getOut(),
            stderr: getErr() || `colab command stalled (no output for ${Math.round(stallMs / 1000)}s)`,
            timedOut: false,
            stalled: true
          });
        }, 5000);
        if (typeof force.unref === 'function') force.unref();
      }, stallMs);
    };
    const noteOutput = (chunk, stream) => {
      if (typeof onOutput === 'function') { try { onOutput(chunk, stream); } catch {} }
      armStall();
    };
    try {
      child = spawn(spec.cmd, spec.args, {
        cwd,
        env: buildColabEnv(),
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
        detached: process.platform !== 'win32',
        ...(spec.shell ? { shell: true } : {})
      });
    } catch (e) {
      return finish({ ok: false, exitCode: -1, stdout: '', stderr: e.message || String(e), timedOut: false });
    }
    activeColabChildren.add(child);
    if (typeof onSpawn === 'function') { try { onSpawn(child); } catch {} }
    if (child.stdout) {
      child.stdout.setEncoding('utf8');
      child.stdout.on('data', chunk => { if (outCap) outCap.push(chunk); noteOutput(chunk, 'stdout'); });
    }
    if (child.stderr) {
      child.stderr.setEncoding('utf8');
      child.stderr.on('data', chunk => { if (errCap) errCap.push(chunk); noteOutput(chunk, 'stderr'); });
    }
    armStall();
    if (timeoutMs > 0) {
      timer = setTimeout(() => {
        timedOut = true;
        if (stallTimer) clearTimeout(stallTimer);
        killProcessTree(child);
        const force = setTimeout(() => {
          finish({
            ok: false,
            exitCode: -1,
            stdout: getOut(),
            stderr: getErr() || 'colab command timed out',
            timedOut: true,
            stalled: false
          });
        }, 5000);
        if (typeof force.unref === 'function') force.unref();
      }, timeoutMs);
    }
    child.on('error', err => {
      finish({
        ok: false,
        exitCode: -1,
        stdout: getOut(),
        stderr: getErr() || err.message || 'colab command failed',
        timedOut,
        stalled
      });
    });
    child.on('close', (code, signal) => {
      const exitCode = typeof code === 'number' ? code : (signal ? 128 : -1);
      const ok = exitCode === 0 && !timedOut && !stalled;
      const errText = getErr();
      finish({
        ok,
        exitCode,
        stdout: getOut(),
        stderr: ok ? errText : (errText || (stalled ? `colab command stalled (no output for ${Math.round(stallMs / 1000)}s)` : timedOut ? 'colab command timed out' : 'colab command failed')),
        timedOut,
        stalled
      });
    });
  });
}

function parseColabUsage(text) {
  const clean = stripAnsi(String(text || ''));
  const balMatch = clean.match(/Current balance:\s*([\d.]+)\s*compute units/i);
  const rateMatch = clean.match(/Usage rate:\s*([\d.]+)\s*\/hr/i);
  const activeMatch = clean.match(/Active assignments:\s*(\d+)/i);
  if (!balMatch || !rateMatch || !activeMatch) {
    throw new Error('Unrecognized colab usage output: ' + clean.trim().slice(0, 200));
  }
  return {
    balance: Number.parseFloat(balMatch[1]),
    ratePerHr: Number.parseFloat(rateMatch[1]),
    active: Number.parseInt(activeMatch[1], 10)
  };
}

function parseColabSessions(text) {
  const clean = stripAnsi(String(text || '')).trim();
  if (!clean) throw new Error('Empty colab sessions output.');
  if (/No active sessions found/i.test(clean)) return [];
  const lines = clean.split(/\r?\n/).map(l => l.trim()).filter(Boolean);
  const sessions = [];
  const seen = new Set();
  for (const line of lines) {
    if (/^[┌├└│─┬┼┴+\-=\s]+$/.test(line)) continue;
    // Real CLI format: "[session-name] endpoint | Hardware: T4 | Shape: Standard | Variant: GPU"
    const br = line.match(/^\[([a-zA-Z0-9][a-zA-Z0-9._-]{1,120})\]\s*(.*)$/);
    if (br && !/^colab$/i.test(br[1])) {
      const rest = br[2].split('|').map(c => c.trim()).filter(Boolean);
      const hw = (rest.find(c => /^Hardware:/i.test(c)) || '').replace(/^Hardware:\s*/i, '');
      if (!seen.has(br[1])) {
        seen.add(br[1]);
        sessions.push({ name: br[1], accelerator: hw, status: 'running', endpoint: rest[0] || '', raw: line });
      }
      continue;
    }
    // Strip Rich box-drawing borders into pipe-delimited columns.
    if (line.includes('│') || line.includes('|')) {
      const cols = line.split(/[│|]/).map(c => c.trim()).filter(Boolean);
      if (!cols.length) continue;
      if (/^(?:name|session|id|endpoint)$/i.test(cols[0])) continue;
      const name = cols[0];
      if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]{1,120}$/.test(name)) continue;
      if (!seen.has(name)) {
        seen.add(name);
        sessions.push({ name, accelerator: cols[1] || '', status: cols[2] || '', raw: line });
      }
      continue;
    }
    if (/^\[colab\]/i.test(line)) continue;
    if (/^(?:name|session|id|endpoint)\b/i.test(line) && /\b(?:gpu|accelerator|status|runtime|created)\b/i.test(line)) continue;
    const parts = line.split(/\s{2,}|\t+/).map(c => c.trim()).filter(Boolean);
    if (parts.length >= 1 && /^(?:pfs-[a-z0-9._-]+|[a-zA-Z0-9][a-zA-Z0-9._-]{2,80})$/i.test(parts[0])) {
      // Avoid mis-parsing arbitrary error sentences as a session row when there's only 1 token with no hint.
      if (parts.length === 1 && !parts[0].startsWith(COLAB_SESSION_PREFIX)) continue;
      const name = parts[0];
      if (!seen.has(name)) {
        seen.add(name);
        sessions.push({ name, accelerator: parts[1] || '', status: parts[2] || '', raw: line });
      }
    }
  }
  if (!sessions.length) {
    throw new Error('Unrecognized colab sessions output: ' + clean.slice(0, 200));
  }
  return sessions;
}

function checkColabRemoteGuard(kind, code) {
  const text = String(code || '').trim();
  const reasons = [];
  for (const rule of COLAB_ALWAYS_BLOCK_RES) {
    if (rule.re.test(text)) reasons.push(rule.label);
  }
  return { blocked: reasons.length > 0, reasons };
}

function getDailyCuState(cfg) {
  const today = todayIsoDate();
  if (!cfg.colab) cfg.colab = defaultColabState();
  if (!cfg.colab.dailyCu || cfg.colab.dailyCu.date !== today) {
    cfg.colab.dailyCu = { date: today, spent: 0 };
  }
  return cfg.colab.dailyCu;
}

function normalizeColabIdleMin(value, fallback = COLAB_DEFAULT_IDLE_MIN) {
  const n = Number(value);
  return value != null && value !== '' && Number.isFinite(n)
    ? Math.max(5, Math.min(120, Math.round(n)))
    : fallback;
}

function colabCap(value, fallback) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

function isLiveHostPid(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); } catch (e) { return e.code !== 'ESRCH'; }
  return true;
}

function isLiveColabClaim(op) {
  return Boolean(op && op.expiresAt > Date.now() && isLiveHostPid(op.pid));
}

function newColabClaim(durationMs = COLAB_OPERATION_LEASE_MS) {
  return { pid: process.pid, token: randomUUID(), expiresAt: Date.now() + durationMs };
}

function hasColabOperation(meta) {
  return isLiveColabClaim(meta?.operation);
}

function addColabOwner(meta) {
  meta.ownerPids = [...new Set([...(meta.ownerPids || []).filter(isLiveHostPid), process.pid])];
}

// Use the config lock only for claiming/releasing work, never while waiting for the CLI.
function claimColabOperation({ name, requested, prepare, allowUntracked = false, participate = false, forceOwnPid = false }) {
  return withFileLock(CONFIG_PATH + '.lock', () => {
    const cfg = loadConfig({ strict: true });
    const { sessions, starts, stopAll } = cfg.colab;
    const session = name || pickOwnedSession(requested, cfg);
    if (isLiveColabClaim(stopAll) || isLiveColabClaim(starts?.[session])) return null;
    const meta = sessions[session] || (allowUntracked ? { startedAt: new Date().toISOString() } : null);
    const liveOp = hasColabOperation(meta);
    const canPreempt = liveOp && forceOwnPid && meta?.operation?.pid === process.pid;
    if (!meta || (liveOp && !canPreempt) || (prepare && !prepare(meta, cfg))) return null;
    const op = newColabClaim();
    if (participate) addColabOwner(meta);
    meta.sessionId ||= randomUUID();
    meta.operation = op;
    sessions[session] = meta;
    saveConfig(cfg);
    return { session, op, meta };
  });
}

function releaseColabOperation({ session, op }, { touch = false } = {}) {
  try {
    withFileLock(CONFIG_PATH + '.lock', () => {
      const cfg = loadConfig({ strict: true });
      const meta = cfg.colab.sessions[session];
      if (meta?.operation?.token !== op.token) return;
      delete meta.operation;
      if (touch) meta.lastExecAt = new Date().toISOString();
      saveConfig(cfg);
    });
  } catch (e) {
    logHost('warn', 'colab.release_failed', { session, error: e.message || String(e) });
  }
}

function renewColabOperation({ session, op }, { durationMs = COLAB_OPERATION_LEASE_MS, touch = true } = {}) {
  try {
    return withFileLock(CONFIG_PATH + '.lock', () => {
      const cfg = loadConfig({ strict: true });
      const meta = cfg.colab.sessions[session];
      if (!meta || meta.operation?.token !== op.token) return false;
      const now = Date.now();
      meta.operation.expiresAt = now + durationMs;
      if (touch) meta.lastExecAt = new Date(now).toISOString();
      saveConfig(cfg);
      return true;
    });
  } catch (e) {
    logHost('warn', 'colab.renew_failed', { session, error: e.message || String(e) });
    return false;
  }
}

function markColabBalanceAmbiguous(colab) {
  colab.balanceEpoch++;
  for (const [name, meta] of Object.entries(colab.sessions)) {
    if (isOwnedColabSession(name)) meta.balanceNeedsRebase = true;
  }
}

function colabUsageTarget(colab) {
  const names = Object.keys(colab.sessions).filter(isOwnedColabSession);
  if (names.length !== 1 || Object.values(colab.starts).some(isLiveColabClaim)) return null;
  const name = names[0];
  const meta = colab.sessions[name];
  return { name, identity: meta.sessionId || meta.startedAt, epoch: colab.balanceEpoch };
}

function recordColabUsage(target, usageText, sessionsText) {
  if (!target) return;
  const usage = parseColabUsage(usageText);
  const sessions = parseColabSessions(sessionsText);
  withFileLock(CONFIG_PATH + '.lock', () => {
    const cfg = loadConfig({ strict: true });
    const colab = cfg.colab;
    const current = colabUsageTarget(colab);
    if (current?.name !== target.name || current.identity !== target.identity || current.epoch !== target.epoch) return;
    const meta = colab.sessions[target.name];
    if (usage.active !== 1 || sessions.length !== 1 || sessions[0].name !== target.name) {
      if (!meta.balanceNeedsRebase && (usage.active > 1 || sessions.length > 1)) {
        markColabBalanceAmbiguous(colab);
        saveConfig(cfg);
      }
      return;
    }
    const previous = Number(meta.sessionSpent) || 0;
    if (meta.balanceNeedsRebase || !Number.isFinite(meta.spentStartBalance)) {
      // The account's drop during an overlap cannot be assigned to either session.
      meta.spentStartBalance = usage.balance + previous;
      delete meta.balanceNeedsRebase;
      colab.balanceEpoch++;
      saveConfig(cfg);
      return;
    }
    const total = Math.max(previous, meta.spentStartBalance - usage.balance);
    if (total > previous) {
      meta.sessionSpent = total;
      getDailyCuState(cfg).spent += total - previous;
      saveConfig(cfg);
    }
  });
}

async function sampleColabUsage(bin, timeoutMs, target = colabUsageTarget(loadConfig().colab)) {
  if (!target || timeoutMs <= 0) return;
  const [usage, sessions] = await Promise.all([
    runColab(['usage'], { timeoutMs, bin }),
    runColab(['sessions'], { timeoutMs, bin })
  ]);
  if (usage.ok && sessions.ok) {
    try { recordColabUsage(target, usage.stdout, sessions.stdout); } catch {}
  }
}

function colabSpent(name) {
  const { sessions, dailyCu } = loadConfig().colab;
  return {
    sessionSpent: Number(sessions[name]?.sessionSpent) || 0,
    dailySpent: dailyCu.date === todayIsoDate() ? dailyCu.spent : 0
  };
}

function colabCapReason(session, sessionSpent, dailySpent, perSessionCap, dailyCap) {
  if (sessionSpent >= perSessionCap) {
    return `Per-session CU cap reached (${sessionSpent.toFixed(2)} / ${perSessionCap} CU); auto-stopping "${session}".`;
  }
  if (dailySpent >= dailyCap) {
    return `Daily CU cap reached (${dailySpent.toFixed(2)} / ${dailyCap} CU); auto-stopping "${session}".`;
  }
  return '';
}

async function fetchColabStatus() {
  const bin = resolveColabBin();
  if (!bin) {
    return { ok: true, installed: false, signedIn: false, usage: null, sessions: [], dailyCu: defaultColabState().dailyCu };
  }
  const [usageRes, sessRes] = await Promise.all([
    runColab(['usage'], { timeoutMs: 20_000, bin }),
    runColab(['sessions'], { timeoutMs: 20_000, bin })
  ]);
  const combinedErr = `${usageRes.stderr}\n${usageRes.stdout}\n${sessRes.stderr}\n${sessRes.stdout}`;
  const notSignedIn = /(?:not logged in|not signed in|oauth|authenticate|login required|no credentials|unauthenticated)/i.test(combinedErr);
  if (!usageRes.ok || !sessRes.ok) {
    if (notSignedIn) {
      return { ok: true, installed: true, signedIn: false, usage: null, sessions: [], error: 'Colab CLI is not signed in. Run `colab usage` in a terminal to sign in.', dailyCu: loadConfig().colab?.dailyCu || defaultColabState().dailyCu };
    }
    const errMsg = (usageRes.stderr || sessRes.stderr || usageRes.stdout || sessRes.stdout || 'Failed to query Colab CLI').trim().slice(0, 300);
    return { ok: false, installed: true, signedIn: true, usage: null, sessions: [], error: errMsg, dailyCu: loadConfig().colab?.dailyCu || defaultColabState().dailyCu };
  }
  let usage, parsedSessions;
  try {
    usage = parseColabUsage(usageRes.stdout);
    parsedSessions = parseColabSessions(sessRes.stdout);
  } catch (e) {
    return { ok: false, installed: true, signedIn: true, usage: null, sessions: [], error: e.message || String(e), dailyCu: loadConfig().colab?.dailyCu || defaultColabState().dailyCu };
  }
  const cfg = loadConfig();
  const stored = cfg.colab?.sessions || {};
  const sessions = parsedSessions.map(s => {
    const owned = isOwnedColabSession(s.name);
    const meta = stored[s.name] || null;
    const sessionSpent = Number(meta?.sessionSpent) || 0;
    return {
      ...s,
      owned,
      profile: meta?.profile || (owned ? s.name.slice(COLAB_SESSION_PREFIX.length).replace(/-\d{8}-\d{6}$/, '') : ''),
      startedAt: meta?.startedAt || null,
      lastExecAt: meta?.lastExecAt || null,
      idleMin: owned ? normalizeColabIdleMin(meta?.idleMin) : null,
      sessionSpent
    };
  });
  logHost('debug', 'colab.usage', { balance: usage.balance, ratePerHr: usage.ratePerHr, active: usage.active, ownedCount: sessions.filter(s => s.owned).length });
  return {
    ok: true,
    installed: true,
    signedIn: true,
    usage,
    sessions,
    dailyCu: cfg.colab?.dailyCu || defaultColabState().dailyCu
  };
}

async function handleColabStatus(id) {
  const status = await fetchColabStatus();
  sendMessage({ id, ...status });
}

function forgetStoppedColabSession({ session, op }) {
  withFileLock(CONFIG_PATH + '.lock', () => {
    const cfg = loadConfig({ strict: true });
    const { colab } = cfg;
    if (colab.sessions[session]?.operation?.token !== op.token) return;
    if (Object.keys(colab.sessions).filter(isOwnedColabSession).length > 1) markColabBalanceAmbiguous(colab);
    delete colab.sessions[session];
    saveConfig(cfg);
  });
}

function confirmsColabAbsence(stdout, name) {
  try {
    const sessions = parseColabSessions(stdout);
    return name ? sessions.every(s => s.name !== name) : sessions.length === 0;
  } catch { return false; }
}

async function runColabStop(bin, name, deadline) {
  const remaining = deadline - Date.now();
  if (remaining <= 0) return { ok: false, stderr: 'Colab stop deadline elapsed.' };
  const args = name ? ['stop', '-s', name] : ['stop', '--all'];
  const res = await runColab(args, { timeoutMs: Math.max(1, remaining - 2000), bin });
  const probeMs = Math.min(3000, deadline - Date.now());
  if (res.ok || probeMs <= 0) return res;
  const probe = await runColab(['sessions'], { timeoutMs: probeMs, bin });
  return probe.ok && confirmsColabAbsence(probe.stdout, name) ? { ...res, ok: true } : res;
}

async function stopOneColabSession(claim, bin, deadline = Date.now() + 25_000, { sample = true } = {}) {
  if (sample) await sampleColabUsage(bin, Math.min(4000, deadline - Date.now()));
  const res = await runColabStop(bin, claim.session, deadline);
  if (res.ok) forgetStoppedColabSession(claim);
  return res;
}

function reserveColabStart(name, maxConcurrent, status, profile) {
  return withFileLock(CONFIG_PATH + '.lock', () => {
    const cfg = loadConfig({ strict: true });
    const { colab } = cfg;
    if (isLiveColabClaim(colab.stopAll)) return { reason: 'Colab Stop all is in progress.' };
    for (const [pendingName, claim] of Object.entries(colab.starts)) {
      if (!isLiveColabClaim(claim)) delete colab.starts[pendingName];
    }
    const owned = new Set([
      ...status.sessions.filter(s => s.owned).map(s => s.name),
      ...Object.keys(colab.sessions).filter(isOwnedColabSession),
      ...Object.keys(colab.starts)
    ]);
    if (owned.size >= maxConcurrent || owned.has(name)) {
      return {
        ownedCount: owned.size,
        reason: `Max concurrent owned Colab sessions reached or start already in progress (${owned.size}/${maxConcurrent}: ${[...owned].join(', ')}). Stop one first or wait for it to start.`
      };
    }
    const overlaps = owned.size > 0 || status.usage.active > 0;
    if (overlaps) markColabBalanceAmbiguous(colab);
    const claim = newColabClaim(COLAB_START_LEASE_MS);
    claim.profile = profile;
    colab.starts[name] = claim;
    saveConfig(cfg);
    return { claim, overlaps };
  });
}

function finishColabStart(name, claim, meta) {
  withFileLock(CONFIG_PATH + '.lock', () => {
    const cfg = loadConfig({ strict: true });
    const { colab } = cfg;
    if (colab.starts[name]?.token !== claim.token) throw new Error('Colab start reservation no longer matches.');
    delete colab.starts[name];
    if (meta) {
      getDailyCuState(cfg);
      colab.sessions[name] = meta;
    }
    saveConfig(cfg);
  });
}

const colabStartInFlight = new Map();
const colabStartProgressIds = new Map();
const colabStartProgressLast = new Map();

function emitColabStartProgress(profile, payload) {
  const ids = colabStartProgressIds.get(profile);
  if (!ids || !ids.size) return;
  const message = { event: 'colabProgress', profile, ...payload };
  colabStartProgressLast.set(profile, message);
  for (const id of [...ids]) {
    try { sendMessage({ id, ...message }); } catch {}
  }
}

function formatColabEta(ms) {
  const totalSec = Math.max(0, Math.round(ms / 1000));
  const min = Math.floor(totalSec / 60);
  const sec = totalSec % 60;
  return min ? `${min}m ${String(sec).padStart(2, '0')}s` : `${sec}s`;
}

function colabStartLog(res) {
  const text = [res?.stdout, res?.stderr]
    .map(s => stripAnsi(String(s || '')).trim())
    .filter(Boolean)
    .join('\n');
  return text ? truncateMiddle(redactSecrets(text), 4000).text.trim() : '';
}

function stripColabSessionNames(text, names) {
  let out = String(text || '');
  for (const name of names) {
    if (name) out = out.split(name).join('<owned-runtime>');
  }
  return out;
}

function colabStartInfoLine(status, session) {
  const usage = status?.usage;
  const parts = [];
  if (usage) {
    parts.push(`balance ${Number(usage.balance).toFixed(2)} CU, rate ${Number(usage.ratePerHr).toFixed(2)} CU/hr, active assignments ${usage.active}`);
  }
  const observed = status?.sessions?.find(s => s.name === session);
  if (observed) {
    parts.push(`runtime observed${observed.accelerator ? ` (${observed.accelerator})` : ''}${observed.status ? ` — ${observed.status}` : ''}`);
  }
  return parts.length ? `Colab CLI: ${parts.join('; ')}.` : '';
}

function pendingForeignColabStart(profile) {
  const starts = loadConfig().colab?.starts || {};
  for (const [name, claim] of Object.entries(starts)) {
    if (!isLiveColabClaim(claim) || claim.pid === process.pid) continue;
    const claimProfile = claim.profile || name.slice(COLAB_SESSION_PREFIX.length).replace(/-\d{8}-\d{6}$/, '');
    if (claimProfile === profile) return name;
  }
  return '';
}

async function resolveColabStart(msg, profile, bin) {
  const budgetMs = Number.isFinite(Number(msg.startBudgetMs)) && Number(msg.startBudgetMs) > 0
    ? Math.min(COLAB_START_MAX_BUDGET_MS, Math.round(Number(msg.startBudgetMs)))
    : COLAB_START_BUDGET_MS;
  const clampInt = (v, lo, hi, d) => { const n = Math.round(Number(v)); return Number.isFinite(n) ? Math.max(lo, Math.min(hi, n)) : d; };
  const minAttempts = clampInt(msg.minAttempts, 5, 10, COLAB_START_MIN_ATTEMPTS);
  const attemptMs = clampInt(msg.attemptMs, 60_000, 600_000, COLAB_START_ATTEMPT_MS);
  const totalStepsFor = attempt => 1 + Math.max(minAttempts, attempt) + 1;
  const emit = payload => emitColabStartProgress(profile, payload);
  emit({
    phase: 'status', state: 'running', step: 1, totalSteps: 1 + minAttempts + 1,
    pct: Math.round(100 / (1 + minAttempts + 1)),
    message: 'Checking Colab CLI and account status…', detail: `Requested profile: ${profile}`
  });
  const trackedBeforeStatus = loadConfig().colab.sessions;
  const status = await fetchColabStatus();
  if (!status.ok || !status.signedIn || !status.usage) {
    return { ok: false, error: status.error || 'Could not verify Colab CLI status.' };
  }
  const minBalance = Number.isFinite(Number(msg.minBalance)) ? Number(msg.minBalance) : COLAB_DEFAULT_MIN_BALANCE;
  if (status.usage.balance < minBalance) {
    const reason = `Colab balance (${status.usage.balance.toFixed(2)} CU) is below minimum threshold (${minBalance} CU).`;
    logHost('warn', 'colab.guard_block', { action: 'start', profile, balance: status.usage.balance, minBalance, reason });
    return { ok: false, guardBlocked: true, reason, error: `Blocked by Colab guard: ${reason}` };
  }
  const dailyCap = colabCap(msg.dailyCap, COLAB_DEFAULT_DAILY_CAP);
  const idleMin = normalizeColabIdleMin(msg.idleMin);
  const perSessionCap = colabCap(msg.perSessionCap, COLAB_DEFAULT_SESSION_CAP);
  const dailySpent = status.dailyCu?.date === todayIsoDate() ? (Number(status.dailyCu?.spent) || 0) : 0;
  if (dailySpent >= dailyCap) {
    const reason = `Daily CU cap reached (${dailySpent.toFixed(2)} / ${dailyCap} CU).`;
    logHost('warn', 'colab.guard_block', { action: 'start', profile, dailySpent, dailyCap, reason });
    return { ok: false, guardBlocked: true, reason, error: `Blocked by Colab guard: ${reason}` };
  }

  // Reuse existing owned session of same profile if running.
  const ownedRunning = status.sessions.filter(s => s.owned);
  const existingSame = ownedRunning.find(s => s.profile === profile);
  if (existingSame) {
    const effectiveIdleMin = withFileLock(CONFIG_PATH + '.lock', () => {
      const cfg = loadConfig({ strict: true });
      const name = existingSame.name;
      const stored = cfg.colab.sessions[name];
      if (isLiveColabClaim(cfg.colab.stopAll) || isLiveColabClaim(cfg.colab.starts[name]) ||
          (!stored && (trackedBeforeStatus[name] || existingSame.startedAt)) ||
          (existingSame.startedAt && stored?.startedAt !== existingSame.startedAt) || hasColabOperation(stored)) return null;
      const nowIso = new Date().toISOString();
      const meta = stored || {
        profile, sessionId: randomUUID(), startedAt: nowIso, sessionSpent: 0, balanceNeedsRebase: true
      };
      delete cfg.colab.starts[name];
      addColabOwner(meta);
      meta.idleMin = normalizeColabIdleMin(msg.idleMin, normalizeColabIdleMin(meta.idleMin));
      meta.dailyCap = colabCap(msg.dailyCap, meta.dailyCap || COLAB_DEFAULT_DAILY_CAP);
      meta.perSessionCap = colabCap(msg.perSessionCap, meta.perSessionCap || COLAB_DEFAULT_SESSION_CAP);
      meta.lastExecAt = nowIso;
      cfg.colab.sessions[name] = meta;
      saveConfig(cfg);
      return meta.idleMin;
    });
    if (effectiveIdleMin === null) {
      return { ok: false, error: `Colab session "${existingSame.name}" is busy or stopping. Try again shortly.` };
    }
    emit({ phase: 'done', state: 'done', step: 1 + minAttempts + 1, totalSteps: 1 + minAttempts + 1, pct: 100, message: 'Reusing existing Colab runtime…', detail: `Session ${existingSame.name}`, session: existingSame.name });
    logHost('info', 'colab.start', { reused: true, session: existingSame.name, profile });
    const log = [stripColabSessionNames(String(existingSame.raw || '').trim(), [existingSame.name]), colabStartInfoLine(status, existingSame.name)].filter(Boolean).join('\n');
    return { ok: true, reused: true, session: existingSame.name, profile, idleMin: effectiveIdleMin, usage: status.usage, log };
  }

  const maxConcurrent = Number.isFinite(Number(msg.maxConcurrent)) && Number(msg.maxConcurrent) > 0
    ? Math.max(1, Math.min(2, Math.round(Number(msg.maxConcurrent))))
    : COLAB_DEFAULT_MAX_CONCURRENT;
  const name = formatColabSessionName(profile);
  const { claim, overlaps, reason, ownedCount } = reserveColabStart(name, maxConcurrent, status, profile);
  if (!claim) {
    logHost('warn', 'colab.guard_block', { action: 'start', profile, ownedCount, maxConcurrent, reason });
    return { ok: false, guardBlocked: true, reason, error: `Blocked by Colab guard: ${reason}` };
  }

  const args = ['new', '-s', name, ...(COLAB_PROFILE_ARGS[profile] || [])];
  const startedAtMs = Date.now();
  // High-end GPUs (L4/A100/H100) are often unavailable on the first try. Retry within a total budget,
  // reusing ONE session name so a late-finishing orphan `colab new` is adopted instead of leaking CU.
  let meta = null;
  let reply;
  let lastLog = '';
  const startHandle = {
    profile,
    name,
    child: null,
    cancelled: false,
    cancel() {
      this.cancelled = true;
      if (this.child) killProcessTree(this.child);
    }
  };
  activeColabStarts.add(startHandle);
  try {
    let res = null;
    let attempt = 0;
    while (true) {
      if (startHandle.cancelled) {
        res = { ok: false, exitCode: -1, stdout: '', stderr: 'Colab start cancelled.' };
        break;
      }
      attempt++;
      const left = budgetMs - (Date.now() - startedAtMs);
      const attemptTimeoutMs = attempt < minAttempts ? attemptMs : Math.max(30_000, Math.min(attemptMs, left));
      const totalSteps = totalStepsFor(attempt);
      const step = 1 + attempt;
      const attemptStartedAt = Date.now();
      const attemptFields = {
        phase: 'attempt', state: 'running', step, totalSteps,
        message: `Requesting ${profile} GPU runtime (attempt ${attempt}/${minAttempts})…`,
        attempt, minAttempts, attemptMs: attemptTimeoutMs, budgetMs, session: name
      };
      const emitAttempt = () => {
        const elapsed = Date.now() - attemptStartedAt;
        const frac = attemptTimeoutMs > 0 ? Math.min(0.98, elapsed / attemptTimeoutMs) : 0;
        emit({
          ...attemptFields,
          pct: Math.min(97, Math.round(((step - 1 + frac) / totalSteps) * 100)),
          elapsedMs: elapsed,
          detail: `Session ${name} · allocation wait ${formatColabEta(elapsed)} / ${formatColabEta(attemptTimeoutMs)} · budget left ${formatColabEta(Math.max(0, budgetMs - (Date.now() - startedAtMs)))}`
        });
      };
      emitAttempt();
      const attemptTicker = setInterval(emitAttempt, 1000);
      try {
        res = await runColab(args, {
          timeoutMs: attemptTimeoutMs,
          bin,
          onSpawn: child => {
            startHandle.child = child;
            if (startHandle.cancelled) killProcessTree(child);
          }
        });
      } finally {
        startHandle.child = null;
        clearInterval(attemptTicker);
      }
      const attemptLog = colabStartLog(res);
      if (attemptLog) lastLog = attemptLog;
      if (startHandle.cancelled) {
        res = { ok: false, exitCode: -1, stdout: '', stderr: 'Colab start cancelled.' };
        break;
      }
      if (res.ok) break;
      const failText = `${res.stderr}\n${res.stdout}`;
      // The attempt may have created the session just before timing out: adopt it if it exists.
      emit({
        ...attemptFields, phase: 'probe',
        pct: Math.min(97, Math.round(((step - 0.02) / totalSteps) * 100)),
        elapsedMs: Date.now() - attemptStartedAt,
        message: res.timedOut ? `Attempt ${attempt} timed out; checking whether the runtime was allocated…` : `Attempt ${attempt} ended without a runtime; checking Colab sessions…`,
        detail: `Session ${name} · budget left ${formatColabEta(Math.max(0, budgetMs - (Date.now() - startedAtMs)))}`
      });
      const probe = await runColab(['sessions'], { timeoutMs: 20_000, bin });
      if (probe.ok) {
        let found = false;
        try { found = parseColabSessions(probe.stdout).some(s => s.name === name); } catch {}
        if (found) { res = { ...res, ok: true, adopted: true }; break; }
      }
      const retryable = res.timedOut || !COLAB_START_NON_RETRYABLE_RE.test(failText);
      const remaining = budgetMs - (Date.now() - startedAtMs);
      logHost('warn', 'colab.start_attempt_failed', { session: name, profile, attempt, minAttempts, timedOut: Boolean(res.timedOut), retryable, remainingMs: Math.max(0, remaining), error: redactSecrets(failText).slice(0, 200) });
      if (!retryable) break;
      if (attempt >= minAttempts && remaining < 45_000) break;
      const delayMs = COLAB_START_RETRY_DELAYS_MS[Math.min(attempt - 1, COLAB_START_RETRY_DELAYS_MS.length - 1)];
      const waitStartedAt = Date.now();
      const emitWait = () => {
        const leftDelay = Math.max(0, delayMs - (Date.now() - waitStartedAt));
        emit({
          ...attemptFields, phase: 'retry_wait', state: 'waiting',
          pct: Math.min(97, Math.round(((step - 0.01) / totalSteps) * 100)),
          elapsedMs: Date.now() - attemptStartedAt,
          message: `Attempt ${attempt} failed (${res.timedOut ? 'timed out' : 'no GPU capacity'}); next attempt in ${Math.ceil(leftDelay / 1000)}s…`,
          detail: `Retry ${attempt}/${minAttempts} scheduled · budget left ${formatColabEta(Math.max(0, budgetMs - (Date.now() - startedAtMs)))}`
        });
      };
      emitWait();
      const waitTicker = setInterval(emitWait, 1000);
      try {
        const waitEnd = Date.now() + delayMs;
        while (!startHandle.cancelled && Date.now() < waitEnd) {
          await new Promise(r => setTimeout(r, Math.min(250, Math.max(10, waitEnd - Date.now()))));
        }
      } finally {
        clearInterval(waitTicker);
      }
    }
    const ms = Date.now() - startedAtMs;
    const nowIso = new Date().toISOString();
    let cwdRoot = '';
    try { cwdRoot = resolveExecCwd({ kind: 'cmd', folder: msg.folder, cwd: msg.cwd }, ''); } catch {}
    const sessionMeta = {
      profile, sessionId: randomUUID(), startedAt: nowIso, lastExecAt: nowIso, idleMin, dailyCap, perSessionCap, cwdRoot,
      spentStartBalance: status.usage.balance, sessionSpent: 0, balanceNeedsRebase: overlaps
    };
    addColabOwner(sessionMeta);
    if (!res.ok) {
      // If a late allocation cannot be confirmed stopped or absent, leave it tracked for cleanup.
      const stopped = await runColabStop(bin, name, Date.now() + 25_000);
      if (!stopped.ok) meta = sessionMeta;
      res.stderr = startHandle.cancelled
        ? 'Colab start cancelled.'
        : `${(res.stderr || res.stdout || 'colab new failed').trim()} (gave up after ${attempt} attempt${attempt === 1 ? '' : 's'}, ${Math.round(ms / 1000)} s; try again later or pick a lower profile)`;
      logHost('error', 'colab.start', { session: name, profile, exitCode: res.exitCode, error: redactSecrets(res.stderr || res.stdout).slice(0, 300) }, ms);
      reply = { ok: false, error: redactSecrets(res.stderr || res.stdout || 'colab new failed').trim().slice(0, 500), log: lastLog };
    } else {
      meta = sessionMeta;
      logHost('info', 'colab.start', { reused: false, session: name, profile, startBalance: status.usage.balance }, ms);
      const log = [stripColabSessionNames(lastLog, [name]), colabStartInfoLine(status, name)].filter(Boolean).join('\n');
      const finalTotal = totalStepsFor(attempt);
      emit({ phase: 'finalize', state: 'done', step: finalTotal, totalSteps: finalTotal, pct: 100, message: 'Colab runtime allocated; finalizing metadata…', detail: `Session ${name} · ${formatColabEta(ms)}`, session: name, ms });
      reply = { ok: true, reused: false, session: name, profile, idleMin, ms, usage: status.usage, log };
    }
  } finally {
    activeColabStarts.delete(startHandle);
    finishColabStart(name, claim, meta);
  }
  return reply;
}

async function handleColabStart(id, msg) {
  if (msg.colabEnabled === false) {
    return sendMessage({ id, ok: false, guardBlocked: true, error: 'Colab sandbox is disabled. Enable "Colab sandbox" first.' });
  }
  const profile = normalizeColabProfile(msg.profile);
  if (!profile) {
    return sendMessage({ id, ok: false, error: `Unknown Colab profile "${String(msg.profile || '')}". Allowed: ${COLAB_PROFILES.join(', ')}.` });
  }
  const maxProfile = normalizeColabProfile(msg.maxProfile || COLAB_DEFAULT_MAX_PROFILE) || COLAB_DEFAULT_MAX_PROFILE;
  if (msg.userApproved !== true && COLAB_PROFILE_RANK[profile] > COLAB_PROFILE_RANK[maxProfile]) {
    const reason = `Requested profile "${profile}" exceeds max allowed profile "${maxProfile}".`;
    logHost('warn', 'colab.guard_block', { action: 'start', profile, maxProfile, reason });
    return sendMessage({ id, ok: false, guardBlocked: true, reason, error: `Blocked by Colab guard: ${reason} Use manual Start or raise max profile.` });
  }
  const bin = resolveColabBin();
  if (!bin) return sendMessage({ id, ok: false, error: 'Colab CLI (colab) not found.' });

  let progressIds = null;
  if (msg.progress === true) {
    progressIds = colabStartProgressIds.get(profile);
    if (!progressIds) {
      progressIds = new Set();
      colabStartProgressIds.set(profile, progressIds);
    }
    progressIds.add(id);
    const lastProgress = colabStartProgressLast.get(profile);
    if (lastProgress) {
      try { sendMessage({ id, ...lastProgress }); } catch {}
    }
  }
  try {
    // A start for this profile may already be running (duplicate auto-run, retry, or another panel).
    // Wait for it to produce its real result/log instead of instantly failing the concurrency guard.
    let task = colabStartInFlight.get(profile);
    let joined = Boolean(task);
    let foreignTimedOut = false;
    let remainingBudgetMs = null;
    if (!task) {
      const foreign = pendingForeignColabStart(profile);
      if (foreign) {
        joined = true;
        const clampInt = (v, lo, hi, d) => { const n = Math.round(Number(v)); return Number.isFinite(n) ? Math.max(lo, Math.min(hi, n)) : d; };
        const reqBudgetMs = Number.isFinite(Number(msg.startBudgetMs)) && Number(msg.startBudgetMs) > 0
          ? Math.min(COLAB_START_MAX_BUDGET_MS, Math.round(Number(msg.startBudgetMs)))
          : COLAB_START_BUDGET_MS;
        const reqMinAttempts = clampInt(msg.minAttempts, 5, 10, COLAB_START_MIN_ATTEMPTS);
        const reqAttemptMs = clampInt(msg.attemptMs, 60_000, 600_000, COLAB_START_ATTEMPT_MS);
        const maxWaitMs = Number.isFinite(Number(msg.foreignWaitTimeoutMs)) && Number(msg.foreignWaitTimeoutMs) > 0
          ? Math.min(COLAB_START_MAX_BUDGET_MS + 120_000, Math.round(Number(msg.foreignWaitTimeoutMs)))
          : Math.min(COLAB_START_MAX_BUDGET_MS + 120_000, Math.max(reqBudgetMs, reqMinAttempts * (reqAttemptMs + 30_000)));
        const waitStartedAt = Date.now();
        const deadline = waitStartedAt + maxWaitMs;
        const emitForeignWait = () => {
          const elapsed = Date.now() - waitStartedAt;
          const pct = Math.max(5, Math.min(95, Math.round((elapsed / Math.max(1, maxWaitMs)) * 90) + 5));
          emitColabStartProgress(profile, {
            phase: 'waiting', state: 'waiting', step: 1, totalSteps: 1, pct,
            elapsedMs: elapsed,
            message: 'Waiting for another Colab start to finish…',
            detail: `Waited ${formatColabEta(elapsed)} / ${formatColabEta(maxWaitMs)} for ${profile} start in progress`
          });
        };
        emitForeignWait();
        logHost('info', 'colab.start_wait', { profile, session: foreign, maxWaitMs });
        const waitTicker = setInterval(emitForeignWait, 1000);
        if (typeof waitTicker.unref === 'function') waitTicker.unref();
        try {
          while (pendingForeignColabStart(profile) && Date.now() < deadline) {
            await new Promise(r => setTimeout(r, Math.min(500, Math.max(10, deadline - Date.now()))));
          }
        } finally {
          clearInterval(waitTicker);
        }
        if (pendingForeignColabStart(profile)) {
          foreignTimedOut = true;
        } else {
          remainingBudgetMs = Math.max(60_000, reqBudgetMs - (Date.now() - waitStartedAt));
        }
        task = colabStartInFlight.get(profile);
      }
    }
    if (foreignTimedOut) {
      return sendMessage({
        id,
        ok: false,
        error: `Timed out waiting for another Colab start for profile "${profile}" to finish.`
      });
    }
    if (!task) {
      joined = false;
      const startMsg = remainingBudgetMs != null ? { ...msg, startBudgetMs: remainingBudgetMs } : msg;
      task = resolveColabStart(startMsg, profile, bin);
      colabStartInFlight.set(profile, task);
      task.finally(() => {
        if (colabStartInFlight.get(profile) === task) colabStartInFlight.delete(profile);
      }).catch(() => {});
    }
    let result;
    try {
      result = await task;
    } catch (e) {
      result = { ok: false, error: redactSecrets(e.message || String(e)) };
    }
    if (joined) logHost('info', 'colab.start_joined', { profile, ok: Boolean(result?.ok), session: result?.session || '' });
    sendMessage({ ...result, id });
  } finally {
    if (progressIds) {
      progressIds.delete(id);
      if (!progressIds.size && colabStartProgressIds.get(profile) === progressIds) {
        colabStartProgressIds.delete(profile);
        colabStartProgressLast.delete(profile);
      }
    }
  }
}

function pickOwnedSession(requestedSession, cfg) {
  const ownedNames = Object.keys(cfg.colab?.sessions || {}).filter(isOwnedColabSession);
  if (requestedSession) {
    if (!isOwnedColabSession(requestedSession)) {
      throw new Error(`Refusing to operate on non-owned Colab session "${requestedSession}".`);
    }
    if (!ownedNames.includes(requestedSession)) {
      throw new Error(`Owned Colab session "${requestedSession}" is not tracked as running.`);
    }
    return requestedSession;
  }
  if (!ownedNames.length) throw new Error('No owned Colab session is running. Start one with COLAB_START: <profile>.');
  // Pick the most recently used owned session.
  ownedNames.sort((a, b) => String(cfg.colab.sessions[b]?.lastExecAt || '').localeCompare(String(cfg.colab.sessions[a]?.lastExecAt || '')));
  return ownedNames[0];
}

const COLAB_EXEC_HB_PREFIX = '@@PFS_HB@@';
const COLAB_EXEC_GPU_ACTIVE_PCT = 5;
const COLAB_EXEC_GPU_MEM_DELTA_MB = 8;
const COLAB_EXEC_CPU_ACTIVE_TICKS = 5;

function stripExecHeartbeats(text) {
  let s = String(text || '');
  // 1. Continuation heartbeats injected mid-line by wrapper: strip the preceding synthetic newline + heartbeat line.
  s = s.replace(/\r?\n@@PFS_HB@@\{[^\r\n]*"cont"\s*:\s*1[^\r\n]*\}(?:\r?\n|$)/g, '');
  // 2. Standalone line-aligned heartbeats (with optional trailing newline).
  s = s.replace(/^@@PFS_HB@@\{[^\r\n]*\}(?:\r?\n|$)/gm, '');
  // 3. Any remaining inline/concatenated heartbeat markers (partial-line output without cont framing).
  s = s.replace(/@@PFS_HB@@\{[^\r\n]*\}(?:\r?\n)?/g, '');
  // 4. Fallback for truncated/malformed marker lines starting at column 0.
  s = s.replace(/^@@PFS_HB@@[^\r\n]*(?:\r?\n|$)/gm, '');
  return s;
}

function applyColabExecHeartbeat(state, metrics, now = Date.now()) {
  if (!metrics || typeof metrics !== 'object') return false;
  const numOrNull = v => {
    if (v === null || v === undefined || v === '') return null;
    const n = Number(v);
    return Number.isFinite(n) ? n : null;
  };
  const gpuUtil = numOrNull(metrics.gpu_util);
  const gpuMem = numOrNull(metrics.gpu_mem_mb);
  const cpuTicks = numOrNull(metrics.cpu_ticks);
  const outBytes = numOrNull(metrics.out_bytes);
  const prevOut = Number(state.lastOutBytes) || 0;
  let active = false;
  if (outBytes !== null && outBytes > prevOut) {
    active = true;
    state.lastOutputAt = now;
  }
  if (outBytes !== null) state.lastOutBytes = Math.max(prevOut, outBytes);
  if (gpuUtil !== null && gpuUtil >= COLAB_EXEC_GPU_ACTIVE_PCT) active = true;
  const prev = state.lastMetrics;
  if (prev) {
    if (gpuMem !== null && prev.gpuMem !== null && Math.abs(gpuMem - prev.gpuMem) >= COLAB_EXEC_GPU_MEM_DELTA_MB) active = true;
    if (cpuTicks !== null && prev.cpuTicks !== null && (cpuTicks - prev.cpuTicks) >= COLAB_EXEC_CPU_ACTIVE_TICKS) active = true;
  }
  state.lastMetrics = { gpuUtil, gpuMem, cpuTicks };
  state.lastResource = { gpuUtil, gpuMem, cpuTicks, outBytes, active, at: now };
  if (active) state.lastActivityAt = now;
  return active;
}

function buildColabExecWrapper(kind, code, jobPath, { hbIntervalSec = 10.0 } = {}) {
  const b64 = Buffer.from(String(code), 'utf8').toString('base64');
  const hbSec = Number.isFinite(Number(hbIntervalSec)) && Number(hbIntervalSec) > 0 ? Number(hbIntervalSec) : 10.0;
  const pollSleep = Math.min(0.5, Math.max(0.02, hbSec / 4));
  const lines = [
    'import base64, json, os, signal, subprocess, sys, threading, time',
    `KIND = ${JSON.stringify(kind)}`,
    `JOB_PATH = ${JSON.stringify(jobPath)}`,
    `CODE = base64.b64decode(${JSON.stringify(b64)}).decode('utf-8')`,
    "MARKER = '@@PFS_HB@@'",
    `HB_INTERVAL = ${hbSec}`,
    `POLL_SLEEP = ${pollSleep}`,
    'state = {"out_bytes": 0, "at_line_start": True}',
    'state_lock = threading.Lock()',
    'write_lock = threading.Lock()',
    'def split_incomplete_utf8(data):',
    '    n = len(data)',
    '    if n == 0:',
    '        return data, b""',
    '    for back in range(1, min(4, n) + 1):',
    '        b = data[n - back]',
    '        if b < 0x80:',
    '            return data, b""',
    '        if (b & 0xC0) == 0xC0:',
    '            if (b & 0xE0) == 0xC0:',
    '                need = 2',
    '            elif (b & 0xF0) == 0xE0:',
    '                need = 3',
    '            elif (b & 0xF8) == 0xF0:',
    '                need = 4',
    '            else:',
    '                return data, b""',
    '            if back < need:',
    '                return data[:n - back], data[n - back:]',
    '            return data, b""',
    '    return data, b""',
    'def pump(src, dst, is_stdout):',
    '    fd = src.fileno()',
    '    pending = b""',
    '    while True:',
    '        try:',
    '            chunk = os.read(fd, 65536)',
    '        except OSError:',
    '            break',
    '        if not chunk:',
    '            break',
    '        with state_lock:',
    "            state['out_bytes'] += len(chunk)",
    '        if is_stdout:',
    '            to_write, pending = split_incomplete_utf8(pending + chunk)',
    '        else:',
    '            to_write = chunk',
    '        if to_write:',
    '            with write_lock:',
    '                try:',
    '                    dst.write(to_write)',
    '                    dst.flush()',
    '                except Exception:',
    '                    pass',
    '                if is_stdout:',
    '                    with state_lock:',
    "                        state['at_line_start'] = to_write.endswith(b'\\n')",
    '    if is_stdout and pending:',
    '        with write_lock:',
    '            try:',
    '                dst.write(pending)',
    '                dst.flush()',
    '            except Exception:',
    '                pass',
    '            with state_lock:',
    "                state['at_line_start'] = pending.endswith(b'\\n')",
    'def cleanup_pg(pid):',
    "    if not hasattr(os, 'killpg'):",
    '        return',
    '    for sig, wait_s in ((signal.SIGTERM, 0.3), (signal.SIGKILL, 0.0)):',
    '        try:',
    '            os.killpg(pid, sig)',
    '        except Exception:',
    '            return',
    '        if wait_s > 0:',
    '            time.sleep(wait_s)',
    'def read_gpu():',
    '    try:',
    "        out = subprocess.check_output(['nvidia-smi', '--query-gpu=utilization.gpu,memory.used,memory.total', '--format=csv,noheader,nounits'], stderr=subprocess.DEVNULL, timeout=3, text=True)",
    '        utils = []',
    '        mem = 0.0',
    '        seen = 0',
    '        for line in out.strip().splitlines():',
    "            parts = [p.strip() for p in line.split(',')]",
    '            if len(parts) >= 2:',
    '                try:',
    '                    utils.append(float(parts[0]))',
    '                    mem += float(parts[1])',
    '                    seen += 1',
    '                except Exception:',
    '                    pass',
    '        if seen:',
    '            return int(max(utils)), round(mem, 1)',
    '    except Exception:',
    '        pass',
    '    return None, None',
    'def read_cpu_ticks(root_pid):',
    '    try:',
    '        entries = {}',
    "        for name in os.listdir('/proc'):",
    '            if not name.isdigit():',
    '                continue',
    '            try:',
    "                with open('/proc/' + name + '/stat', 'rb') as f:",
    "                    data = f.read().decode('utf-8', 'replace')",
    "                rp = data.rfind(')')",
    '                if rp < 0:',
    '                    continue',
    '                rest = data[rp + 2:].split()',
    '                ppid = int(rest[1])',
    '                ticks = int(rest[11]) + int(rest[12])',
    '                entries[int(name)] = (ppid, ticks)',
    '            except Exception:',
    '                pass',
    '        total = 0',
    '        stack = [int(root_pid)]',
    '        seen = set()',
    '        while stack:',
    '            pid = stack.pop()',
    '            if pid in seen or pid not in entries:',
    '                continue',
    '            seen.add(pid)',
    '            ppid, ticks = entries[pid]',
    '            total += ticks',
    '            for child, (cp, _) in entries.items():',
    '                if cp == pid:',
    '                    stack.append(child)',
    '        return total',
    '    except Exception:',
    '        return None',
    'env = os.environ.copy()',
    "env['PYTHONUNBUFFERED'] = '1'",
    "cwd = '/content/work' if os.path.isdir('/content/work') else (os.getcwd() or '/content')",
    "popen_extra = {'start_new_session': True} if hasattr(os, 'setsid') else {}",
    'job_file = None',
    'rc = 1',
    'try:',
    "    if KIND == 'cmd':",
    '        proc = subprocess.Popen(CODE, shell=True, cwd=cwd, env=env, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.PIPE, bufsize=0, **popen_extra)',
    '    else:',
    '        jfd = os.open(JOB_PATH, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)',
    "        with os.fdopen(jfd, 'w', encoding='utf-8') as f:",
    '            f.write(CODE)',
    "        job_file = open(JOB_PATH, 'rb')",
    "        # python - keeps sys.path[0] as '' (resolving against cwd), matching direct workspace execution",
    "        proc = subprocess.Popen([sys.executable, '-'], stdin=job_file, cwd=cwd, env=env, stdout=subprocess.PIPE, stderr=subprocess.PIPE, bufsize=0, **popen_extra)",
    '    t_out = threading.Thread(target=pump, args=(proc.stdout, sys.stdout.buffer, True), daemon=True)',
    '    t_err = threading.Thread(target=pump, args=(proc.stderr, sys.stderr.buffer, False), daemon=True)',
    '    t_out.start()',
    '    t_err.start()',
    '    started = time.time()',
    '    last_emit = 0.0',
    '    while proc.poll() is None:',
    '        now = time.time()',
    '        if now - last_emit >= HB_INTERVAL:',
    '            last_emit = now',
    '            gpu_util, gpu_mem = read_gpu()',
    '            cpu_ticks = read_cpu_ticks(proc.pid)',
    '            with state_lock:',
    "                out_bytes = state['out_bytes']",
    '            hb = {',
    "                't': round(now, 3),",
    "                'pid': proc.pid,",
    "                'cwd': cwd,",
    "                'elapsed_s': round(now - started, 1),",
    "                'out_bytes': out_bytes,",
    "                'gpu_util': gpu_util,",
    "                'gpu_mem_mb': gpu_mem,",
    "                'cpu_ticks': cpu_ticks",
    '            }',
    '            with write_lock:',
    '                with state_lock:',
    "                    need_nl = not state['at_line_start']",
    "                    state['at_line_start'] = True",
    '                if need_nl:',
    "                    hb['cont'] = 1",
    "                hb_line = ('\\n' if need_nl else '') + MARKER + json.dumps(hb, separators=(',', ':')) + '\\n'",
    "                sys.stdout.buffer.write(hb_line.encode('utf-8'))",
    '                sys.stdout.buffer.flush()',
    '        time.sleep(POLL_SLEEP)',
    '    rc = proc.wait()',
    '    cleanup_pg(proc.pid)',
    '    t_out.join(timeout=5)',
    '    t_err.join(timeout=5)',
    'finally:',
    '    if job_file is not None:',
    '        try:',
    '            job_file.close()',
    '        except Exception:',
    '            pass',
    "    if KIND == 'python':",
    '        try:',
    '            os.unlink(JOB_PATH)',
    '        except Exception:',
    '            pass',
    'try:',
    '    sys.stdout.buffer.flush()',
    '    sys.stderr.buffer.flush()',
    'except Exception:',
    '    pass',
    'exit_code = (128 + (-rc)) if (isinstance(rc, int) and rc < 0) else (rc if isinstance(rc, int) else 1)',
    'sys.exit(exit_code)',
    ''
  ];
  return lines.join('\n');
}

async function handleColabExec(id, msg) {
  if (msg.colabEnabled === false) {
    return sendMessage({ id, ok: false, guardBlocked: true, error: 'Colab sandbox is disabled. Enable "Colab sandbox" first.' });
  }
  const kind = msg.kind === 'cmd' ? 'cmd' : 'python';
  if (kind === 'python' && msg.lang) {
    const normLang = String(msg.lang).trim().toLowerCase();
    if (!['py', 'python', 'python3'].includes(normLang)) {
      return sendMessage({
        id,
        ok: false,
        error: `Unsupported RUN_CODE@colab language "${msg.lang}". Only python is supported for RUN_CODE@colab (use RUN_CMD@colab for shell commands).`
      });
    }
  }
  const code = String(msg.code || msg.command || '');
  if (!code.trim()) return sendMessage({ id, ok: false, error: 'Empty Colab command/code.' });

  // COLAB_ALWAYS_BLOCK_RES rules are hard remote-sandbox policy blocks and cannot be bypassed by userApproved.
  const guard = checkColabRemoteGuard(kind, code);
  if (guard.blocked) {
    logHost('warn', 'colab.guard_block', { action: 'exec', kind, reasons: guard.reasons, userApproved: msg.userApproved === true });
    return sendMessage({ id, ok: false, guardBlocked: true, reasons: guard.reasons, error: `Blocked by Colab remote guard: ${guard.reasons.join('; ')}` });
  }

  const bin = resolveColabBin();
  if (!bin) return sendMessage({ id, ok: false, error: 'Colab CLI (colab) not found.' });

  let claim;
  try {
    claim = claimColabOperation({
      requested: msg.session,
      participate: true,
      prepare(meta) {
        meta.perSessionCap = colabCap(msg.perSessionCap, colabCap(meta.perSessionCap, COLAB_DEFAULT_SESSION_CAP));
        meta.dailyCap = colabCap(msg.dailyCap, colabCap(meta.dailyCap, COLAB_DEFAULT_DAILY_CAP));
        return true;
      }
    });
  } catch (e) {
    return sendMessage({ id, ok: false, error: e.message || String(e) });
  }
  if (!claim) return sendMessage({ id, ok: false, error: 'Another command is already running on the Colab session, or the session is stopping.' });

  const { session, meta: { perSessionCap, dailyCap } } = claim;
  const opEntry = {
    session,
    claim,
    kind: 'exec',
    child: null,
    tmpDir: null,
    cancelled: false,
    cancelReason: '',
    stopRuntimeOnCancel: true,
    cancel(reason = 'cancelled') {
      this.cancelled = true;
      this.cancelReason = reason;
      if (this.child) killProcessTree(this.child);
    }
  };
  activeColabOps.set(session, opEntry);
  let tmpDir = null;
  let touch = false;
  let guardTimer = null;
  let progressTimer = null;
  let activityTimer = null;
  try {
    // Use the same account-wide attribution rules as periodic and final stop samples.
    await sampleColabUsage(bin, 15_000);
    if (opEntry.cancelled) {
      let autoStopped = opEntry.cancelReason === 'user_stop' || opEntry.cancelReason === 'user_stop_all';
      if (opEntry.stopRuntimeOnCancel) {
        const stopped = await stopOneColabSession(claim, bin, undefined, { sample: false });
        autoStopped = stopped.ok;
      }
      return sendMessage({
        id,
        ok: true,
        killed: true,
        autoStopped,
        session,
        exitCode: -1,
        ms: 0,
        durationMs: 0,
        timedOut: false,
        stalled: false,
        cwd: '/content/work',
        stdout: '',
        stderr: 'Stopped by user.',
        truncated: false
      });
    }
    const { sessionSpent, dailySpent } = colabSpent(session);
    const reason = colabCapReason(session, sessionSpent, dailySpent, perSessionCap, dailyCap);
    if (reason) {
      logHost('warn', 'colab.guard_block', { action: 'exec', session, sessionSpent, perSessionCap, dailySpent, dailyCap, reason });
      const stopped = await stopOneColabSession(claim, bin, undefined, { sample: false });
      logHost(stopped.ok ? 'info' : 'warn', 'colab.stop', { session, reason: 'cu_cap', ok: stopped.ok });
      return sendMessage({ id, ok: false, guardBlocked: true, autoStopped: stopped.ok, session, reason, error: `Blocked by Colab guard: ${reason}` });
    }

    const startedAt = Date.now();
    const rawTimeout = msg.timeoutSec;
    const defaultedTimeout = rawTimeout === undefined || rawTimeout === null || rawTimeout === '';
    const parsedTimeout = defaultedTimeout ? 1440 * 60 : Number(rawTimeout);
    const timeoutSec = Number.isFinite(parsedTimeout) && parsedTimeout > 0
      ? Math.max(5, Math.min(48 * 3600, Math.round(parsedTimeout)))
      : 1440 * 60;
    const rawStall = msg.stallSec;
    const defaultedStall = rawStall === undefined || rawStall === null || rawStall === '';
    const parsedStall = defaultedStall ? 1800 : Number(rawStall);
    const stallSec = Number.isFinite(parsedStall) && parsedStall > 0
      ? Math.max(1, Math.min(12 * 3600, Math.round(parsedStall)))
      : 1800;
    const rawGuardInterval = Number(msg.guardIntervalMs);
    const guardIntervalMs = Number.isFinite(rawGuardInterval) && rawGuardInterval >= 10 ? Math.min(60_000, rawGuardInterval) : 60_000;
    let activeChild = null;
    let capStopReason = '';
    let stallReason = '';
    let leaseLostReason = '';
    let renewFailures = 0;
    let samplingUsage = false;
    let hbLineBuffer = '';
    let pendingStdoutNl = false;
    let reportedCwd = '/content/work';
    let lastActivityLogAt = 0;
    const outCap = createBoundedCapture();
    const errCap = createBoundedCapture();
    const activityState = {
      lastOutBytes: 0,
      lastMetrics: null,
      lastActivityAt: startedAt,
      lastOutputAt: startedAt,
      lastResource: null
    };
    guardTimer = setInterval(() => {
      if (opEntry.cancelled || capStopReason || stallReason || leaseLostReason) return;
      const renewed = renewColabOperation(claim, { durationMs: COLAB_OPERATION_LEASE_MS, touch: true });
      if (!renewed) {
        renewFailures++;
        logHost('warn', 'colab.lease_renew_failed', { session, failures: renewFailures });
        if (renewFailures >= 3 && activeChild) {
          leaseLostReason = `Lost Colab operation lease for "${session}" after ${renewFailures} consecutive renewal failures; aborting script.`;
          try { killProcessTree(activeChild); } catch {}
          return;
        }
      } else {
        renewFailures = 0;
      }
      if (samplingUsage || !activeChild || capStopReason) return;
      samplingUsage = true;
      sampleColabUsage(bin, 15_000)
        .then(() => {
          const spent = colabSpent(session);
          const capReason = colabCapReason(session, spent.sessionSpent, spent.dailySpent, perSessionCap, dailyCap);
          if (capReason && !capStopReason && activeChild) {
            capStopReason = capReason;
            try { killProcessTree(activeChild); } catch {}
          }
        })
        .catch(() => {})
        .finally(() => { samplingUsage = false; });
    }, guardIntervalMs);
    if (typeof guardTimer.unref === 'function') guardTimer.unref();
    const activityCheckMs = Math.max(100, Math.min(5000, Math.floor((stallSec * 1000) / 4)));
    activityTimer = setInterval(() => {
      if (opEntry.cancelled || stallReason || !activeChild) return;
      if (Date.now() - activityState.lastActivityAt >= stallSec * 1000) {
        stallReason = `No output or GPU/CPU activity for ${stallSec}s (activity watchdog); auto-stopping "${session}" to stop compute charges.`;
        const resInfo = activityState.lastResource || {};
        logHost('warn', 'colab.activity_timeout', {
          session,
          idleSec: Math.round((Date.now() - activityState.lastActivityAt) / 1000),
          gpuUtil: resInfo.gpuUtil ?? null,
          gpuMemMb: resInfo.gpuMem ?? null,
          cpuTicks: resInfo.cpuTicks ?? null,
          outBytes: resInfo.outBytes ?? 0
        });
        try { killProcessTree(activeChild); } catch {}
      }
    }, activityCheckMs);
    if (typeof activityTimer.unref === 'function') activityTimer.unref();
    if (msg.progress === true) {
      const fmtDur = sec => {
        if (sec >= 3600) return `${Math.floor(sec / 3600)}h ${Math.floor((sec % 3600) / 60)}m`;
        if (sec >= 60) return `${Math.floor(sec / 60)}m`;
        return `${Math.floor(sec)}s`;
      };
      const emitProgress = () => {
        const elapsedMs = Date.now() - startedAt;
        const elapsedSec = Math.max(0, Math.floor(elapsedMs / 1000));
        const elapsedLabel = fmtDur(elapsedSec);
        const pct = Math.min(99, Math.round((elapsedMs / (timeoutSec * 1000)) * 100));
        const resInfo = activityState.lastResource;
        const bits = [];
        if (resInfo) {
          if (resInfo.gpuUtil !== null) bits.push(`GPU ${resInfo.gpuUtil}%`);
          if (resInfo.gpuMem !== null) bits.push(`${Math.round(resInfo.gpuMem)}MB`);
          bits.push(resInfo.active ? 'active' : 'idle');
        } else {
          bits.push('waiting for activity sample');
        }
        const quietSec = Math.max(0, Math.floor((Date.now() - activityState.lastOutputAt) / 1000));
        bits.push(quietSec < 2 ? 'output live' : `last output ${quietSec}s ago`);
        try {
          sendMessage({
            id,
            event: 'colabProgress',
            phase: 'exec',
            indeterminate: false,
            pct,
            state: 'running',
            message: 'Running on Colab…',
            detail: `elapsed ${elapsedLabel} · ${bits.join(' · ')} · idle-stop ${fmtDur(stallSec)} · max ${fmtDur(timeoutSec)}`
          });
        } catch {}
      };
      emitProgress();
      progressTimer = setInterval(emitProgress, 2000);
      if (typeof progressTimer.unref === 'function') progressTimer.unref();
    }
    const processHeartbeatObj = hb => {
      if (!hb || typeof hb !== 'object') return;
      if (typeof hb.cwd === 'string' && hb.cwd.trim()) reportedCwd = hb.cwd.trim();
      applyColabExecHeartbeat(activityState, hb);
      const now = Date.now();
      if (now - lastActivityLogAt >= 30_000) {
        lastActivityLogAt = now;
        const resInfo = activityState.lastResource || {};
        logHost('info', 'colab.exec_activity', {
          session,
          elapsedSec: Number(hb.elapsed_s) || 0,
          gpuUtil: resInfo.gpuUtil ?? null,
          gpuMemMb: resInfo.gpuMem ?? null,
          cpuTicks: resInfo.cpuTicks ?? null,
          outBytes: resInfo.outBytes ?? 0,
          active: Boolean(resInfo.active),
          idleSec: Math.round((now - activityState.lastActivityAt) / 1000)
        });
      }
    };
    const emitUserLine = (rawLine, withTrailingNl) => {
      if (pendingStdoutNl) {
        outCap.push('\n');
        pendingStdoutNl = false;
      }
      const cleanLine = stripAnsi(rawLine);
      let textToKeep = rawLine;
      if (cleanLine.includes(COLAB_EXEC_HB_PREFIX)) {
        const inlineRe = /@@PFS_HB@@(\{[^\r\n]*\})/g;
        let m;
        while ((m = inlineRe.exec(cleanLine)) !== null) {
          try { processHeartbeatObj(JSON.parse(m[1])); } catch {}
        }
        textToKeep = stripExecHeartbeats(cleanLine);
      }
      if (textToKeep.length) {
        outCap.push(textToKeep);
        activityState.lastActivityAt = Date.now();
        activityState.lastOutputAt = Date.now();
      }
      if (withTrailingNl) pendingStdoutNl = true;
    };
    const consumeCompleteLine = rawLine => {
      const clean = stripAnsi(rawLine).replace(/\r$/, '');
      if (clean.startsWith(COLAB_EXEC_HB_PREFIX)) {
        try {
          const hb = JSON.parse(clean.slice(COLAB_EXEC_HB_PREFIX.length));
          if (hb && hb.cont === 1) pendingStdoutNl = false;
          processHeartbeatObj(hb);
        } catch {}
        return;
      }
      emitUserLine(rawLine, true);
    };
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pfs-colab-'));
    opEntry.tmpDir = tmpDir;
    const scriptPath = path.join(tmpDir, 'run.py');
    const jobPath = `/tmp/pfs_job_${randomUUID().replace(/-/g, '')}.py`;
    const pyBody = buildColabExecWrapper(kind, code, jobPath);
    fs.writeFileSync(scriptPath, pyBody, 'utf8');
    // --timeout 0 disables the CLI's own inactivity timeout; the host enforces
    // the hard runtime limit, stall watchdog and CU caps itself.
    const res = await runColab(['exec', '-s', session, '-f', scriptPath, '--timeout', '0'], {
      timeoutMs: (timeoutSec + 30) * 1000,
      bin,
      stallMs: stallSec * 1000,
      capture: false,
      onSpawn: child => {
        activeChild = child;
        opEntry.child = child;
        if (opEntry.cancelled) killProcessTree(child);
      },
      onOutput: (chunk, stream) => {
        if (stream === 'stdout') {
          hbLineBuffer += chunk;
          if (hbLineBuffer.length > 65536 && hbLineBuffer.indexOf('\n') < 0) {
            const flushPart = hbLineBuffer.slice(0, -1024);
            hbLineBuffer = hbLineBuffer.slice(-1024);
            emitUserLine(flushPart, false);
            return;
          }
          const lines = hbLineBuffer.split('\n');
          hbLineBuffer = lines.pop() || '';
          for (const rawLine of lines) {
            consumeCompleteLine(rawLine);
          }
        } else if (chunk && chunk.length) {
          errCap.push(chunk);
          activityState.lastActivityAt = Date.now();
          activityState.lastOutputAt = Date.now();
        }
      }
    });
    activeChild = null;
    opEntry.child = null;
    if (hbLineBuffer.length) {
      const cleanRem = stripAnsi(hbLineBuffer).replace(/\r$/, '');
      if (cleanRem.startsWith(COLAB_EXEC_HB_PREFIX)) {
        try {
          const hb = JSON.parse(cleanRem.slice(COLAB_EXEC_HB_PREFIX.length));
          if (hb && hb.cont === 1) pendingStdoutNl = false;
          processHeartbeatObj(hb);
        } catch {}
      } else {
        emitUserLine(hbLineBuffer, false);
      }
      hbLineBuffer = '';
    }
    if (pendingStdoutNl) {
      outCap.push('\n');
      pendingStdoutNl = false;
    }
    const ms = Date.now() - startedAt;
    const rawOut = outCap.text();
    const rawErr = errCap.text() || (res.ok ? '' : String(res.stderr || ''));
    const cleanOut = truncateMiddle(redactSecrets(stripExecHeartbeats(stripAnsi(rawOut))), Math.floor(MAX_OUTPUT_CHARS * 0.65));
    const cleanErr = truncateMiddle(redactSecrets(stripExecHeartbeats(stripAnsi(rawErr))), Math.floor(MAX_OUTPUT_CHARS * 0.35));
    if (opEntry.cancelled) {
      if (guardTimer) { clearInterval(guardTimer); guardTimer = null; }
      if (activityTimer) { clearInterval(activityTimer); activityTimer = null; }
      if (progressTimer) { clearInterval(progressTimer); progressTimer = null; }
      let autoStopped = opEntry.cancelReason === 'user_stop' || opEntry.cancelReason === 'user_stop_all';
      if (opEntry.stopRuntimeOnCancel) {
        const stopped = await stopOneColabSession(claim, bin, undefined, { sample: true });
        autoStopped = stopped.ok;
        logHost(stopped.ok ? 'info' : 'warn', 'colab.stop', { session, reason: 'user_kill', ok: stopped.ok });
      }
      if (msg.progress === true) {
        try {
          sendMessage({
            id,
            event: 'colabProgress',
            phase: 'exec',
            indeterminate: false,
            pct: 100,
            state: 'error',
            message: 'Colab script stopped by user',
            detail: `${(ms / 1000).toFixed(1)}s`
          });
        } catch {}
      }
      return sendMessage({
        id,
        ok: true,
        killed: true,
        autoStopped,
        session,
        exitCode: res.exitCode,
        ms,
        durationMs: ms,
        timedOut: false,
        stalled: false,
        cwd: reportedCwd,
        stdout: cleanOut.text,
        stderr: cleanErr.text || 'Stopped by user.',
        truncated: cleanOut.truncated || cleanErr.truncated
      });
    }
    if (leaseLostReason) {
      if (guardTimer) { clearInterval(guardTimer); guardTimer = null; }
      if (activityTimer) { clearInterval(activityTimer); activityTimer = null; }
      if (progressTimer) { clearInterval(progressTimer); progressTimer = null; }
      logHost('warn', 'colab.guard_block', { action: 'exec', session, reason: 'lease_lost', detail: leaseLostReason });
      if (msg.progress === true) {
        try {
          sendMessage({
            id,
            event: 'colabProgress',
            phase: 'exec',
            indeterminate: false,
            pct: 100,
            state: 'error',
            message: 'Colab operation lease lost',
            detail: leaseLostReason
          });
        } catch {}
      }
      return sendMessage({
        id,
        ok: false,
        guardBlocked: true,
        autoStopped: false,
        session,
        timedOut: false,
        stalled: false,
        exitCode: res.exitCode,
        ms,
        durationMs: ms,
        cwd: reportedCwd,
        stdout: cleanOut.text,
        stderr: cleanErr.text || leaseLostReason,
        truncated: cleanOut.truncated || cleanErr.truncated,
        error: `Stopped by Colab guard: ${leaseLostReason}`
      });
    }
    const wasStalled = Boolean(stallReason || res.stalled);
    const stopReason = capStopReason
      || stallReason
      || (res.stalled ? `No output for ${stallSec}s (stall watchdog); auto-stopping "${session}" to stop compute charges.` : '')
      || (res.timedOut ? `Maximum runtime (${Math.round(timeoutSec / 60)} min) exceeded; auto-stopping "${session}" to stop compute charges.` : '');
    if (stopReason) {
      if (guardTimer) { clearInterval(guardTimer); guardTimer = null; }
      if (activityTimer) { clearInterval(activityTimer); activityTimer = null; }
      if (progressTimer) { clearInterval(progressTimer); progressTimer = null; }
      const stopped = await stopOneColabSession(claim, bin, undefined, { sample: true });
      const reasonKind = capStopReason ? 'cu_cap' : wasStalled ? 'stalled' : 'timeout';
      logHost('warn', 'colab.guard_block', { action: 'exec', session, reason: reasonKind, ok: stopped.ok, detail: stopReason });
      if (msg.progress === true) {
        try {
          sendMessage({
            id,
            event: 'colabProgress',
            phase: 'exec',
            indeterminate: false,
            pct: 100,
            state: 'error',
            message: 'Stopped to protect compute units',
            detail: stopReason
          });
        } catch {}
      }
      return sendMessage({
        id,
        ok: false,
        guardBlocked: true,
        autoStopped: stopped.ok,
        session,
        timedOut: Boolean(res.timedOut),
        stalled: wasStalled,
        exitCode: res.exitCode,
        ms,
        durationMs: ms,
        cwd: reportedCwd,
        stdout: cleanOut.text,
        stderr: cleanErr.text || stopReason,
        truncated: cleanOut.truncated || cleanErr.truncated,
        error: `Stopped by Colab guard: ${stopReason}`
      });
    }
    touch = true;
    if (msg.progress === true) {
      const elapsedMs = Date.now() - startedAt;
      try {
        sendMessage({
          id,
          event: 'colabProgress',
          phase: 'exec',
          indeterminate: false,
          pct: 100,
          state: res.ok ? 'done' : 'error',
          message: res.ok ? 'Colab script finished' : 'Colab script failed',
          detail: `exit ${res.exitCode} · ${(elapsedMs / 1000).toFixed(1)}s`
        });
      } catch {}
    }
    logHost(res.ok ? 'info' : 'warn', 'colab.exec', {
      session,
      kind,
      exitCode: res.exitCode,
      timedOut: Boolean(res.timedOut),
      stalled: Boolean(res.stalled),
      outChars: cleanOut.text.length,
      errChars: cleanErr.text.length,
      preview: code.split(/\r?\n/)[0]?.slice(0, 140)
    }, ms);
    sendMessage({
      id,
      ok: true,
      session,
      exitCode: res.exitCode,
      ms,
      durationMs: ms,
      timedOut: Boolean(res.timedOut),
      cwd: reportedCwd,
      stdout: cleanOut.text,
      stderr: cleanErr.text,
      truncated: cleanOut.truncated || cleanErr.truncated
    });
  } catch (e) {
    sendMessage({ id, ok: false, session, error: redactSecrets(e.message || String(e)) });
  } finally {
    if (activeColabOps.get(session) === opEntry) activeColabOps.delete(session);
    if (guardTimer) clearInterval(guardTimer);
    if (progressTimer) clearInterval(progressTimer);
    if (activityTimer) clearInterval(activityTimer);
    releaseColabOperation(claim, { touch });
    if (tmpDir) { try { fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }); } catch {} }
  }
}

function buildColabSyncZip(repoRoot, outZipPath) {
  const archiveRes = runGit(repoRoot, ['archive', '--format=zip', '-o', outZipPath, 'HEAD'], { timeoutMs: 60_000 });
  if (!archiveRes.ok) throw new Error(`git archive failed: ${archiveRes.message}`);
  // Robust: exclude spill ONLY when status is untracked (??). Tracked modified .tmp/duckdb_temp_* must upload working version.
  const detailed = listDirtyFilesDetailed(repoRoot);
  const dirtyDetailed = detailed.filter(d => {
    const norm = String(d.rel || '').replace(/\\/g, '/');
    if (!norm) return false;
    if (d.isUntracked && COLAB_SYNC_IGNORE_RE.test(norm)) return false;
    return true;
  });
  const dirty = dirtyDetailed.map(d => d.rel);
  const skippedSpill = detailed.length - dirtyDetailed.length;
  const pyScript = [
    'import os, sys, zipfile, re',
    'zip_path, root = sys.argv[1], sys.argv[2]',
    'dirty = sys.argv[3:]',
    'sens = re.compile(r"(^|/)(\\.env(?:\\..*)?|.*\\.(pem|key|p12|pfx)|credentials(?:\\..*)?|secrets?(?:\\..*)?|id_(?:rsa|ed25519)|package-lock\\.json|yarn\\.lock)$", re.I)',
    'tmp = zip_path + ".new"',
    'dirty_set = set(p.replace("\\\\", "/") for p in dirty if not sens.search(p.replace("\\\\", "/")))',
    'skipped = []',
    'too_large = []',
    'with zipfile.ZipFile(zip_path, "r") as zin, zipfile.ZipFile(tmp, "w", zipfile.ZIP_DEFLATED) as zout:',
    '    for info in zin.infolist():',
    '        norm = info.filename.replace("\\\\", "/")',
    '        if sens.search(norm):',
    '            continue',
    '        if norm in dirty_set:',
    '            continue',
    '        zout.writestr(info, zin.read(info.filename))',
    '    for rel in sorted(dirty_set):',
    '        full = os.path.join(root, rel)',
    '        if not os.path.isfile(full):',
    '            continue',
    '        try:',
    '            zout.write(full, arcname=rel)',
    '        except Exception as e:',
    '            skipped.append(f"{rel}: {e}")',
    '            raise RuntimeError(f"Failed to add {rel}: {e}") from e',
    'os.replace(tmp, zip_path)',
    'print(f"SYNC_OK dirty={len(dirty_set)} skipped_ignore={__import__("os").environ.get(\"PFS_SKIPPED\",\"0\")} ")',
  ].join('\n');
  const pyRes = (() => {
    try {
      const out = execFileSync(resolvePythonBin(), ['-c', pyScript, outZipPath, repoRoot, ...dirty], {
        timeout: 180_000,
        windowsHide: true,
        maxBuffer: 10 * 1024 * 1024,
        encoding: 'utf8',
        stdio: ['pipe', 'pipe', 'pipe']
      });
      return { ok: true, stdout: out };
    } catch (e) {
      return { ok: false, error: e, stdout: e.stdout?.toString() || '', stderr: e.stderr?.toString() || '' };
    }
  })();
  if (!pyRes.ok) {
    const details = (pyRes.stderr || pyRes.stdout || pyRes.error?.message || '').slice(0, 1000);
    if (/ETIMEDOUT|timed out/i.test(details + (pyRes.error?.message || ''))) {
      throw new Error(`Sync zip build timed out (repo likely contains huge ignored files like .tmp/ duckdb temps – now auto-skipped ${skippedSpill} spill paths; ensure .tmp/ is gitignored). Details: ${details}`);
    }
    throw new Error(`Sync zip build failed: ${details}`);
  }
  const sizeBytes = fs.statSync(outZipPath).size;
  if (sizeBytes > COLAB_SYNC_MAX_BYTES) {
    throw new Error(`Sync archive is ${(sizeBytes / (1024 * 1024)).toFixed(1)} MB (cap 200 MB). Add large artifacts to .gitignore and retry.`);
  }
  return { sizeBytes, dirtyCount: dirty.length };
}

async function handleColabSync(id, msg) {
  if (msg.colabEnabled === false) {
    return sendMessage({ id, ok: false, guardBlocked: true, error: 'Colab sandbox is disabled. Enable "Colab sandbox" first.' });
  }
  let cwd;
  try {
    cwd = resolveExecCwd({ kind: 'cmd', folder: msg.folder, cwd: msg.cwd }, '');
  } catch (e) {
    return sendMessage({ id, ok: false, error: e.message || String(e) });
  }
  const repoRoot = resolveGitRepoRoot(cwd);
  if (!repoRoot) return sendMessage({ id, ok: false, error: 'Linked folder is not a git repository (required for COLAB_SYNC).' });
  const bin = resolveColabBin();
  if (!bin) return sendMessage({ id, ok: false, error: 'Colab CLI (colab) not found.' });
  let claim;
  try {
    claim = claimColabOperation({ requested: msg.session, participate: true });
  } catch (e) {
    return sendMessage({ id, ok: false, error: e.message || String(e) });
  }
  if (!claim) return sendMessage({ id, ok: false, error: 'The Colab session is busy or stopping.' });
  const { session } = claim;
  const opEntry = {
    session,
    claim,
    kind: 'sync',
    child: null,
    tmpDir: null,
    cancelled: false,
    cancelReason: '',
    stopRuntimeOnCancel: false,
    cancel(reason = 'cancelled') {
      this.cancelled = true;
      this.cancelReason = reason;
      if (this.child) killProcessTree(this.child);
    }
  };
  activeColabOps.set(session, opEntry);
  let tmpDir = null;
  let touch = false;
  const startedAt = Date.now();
  try {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pfs-sync-'));
    opEntry.tmpDir = tmpDir;
    const zipPath = path.join(tmpDir, 'work.zip');
    const { sizeBytes, dirtyCount } = buildColabSyncZip(repoRoot, zipPath);
    if (opEntry.cancelled) throw new Error('Colab sync cancelled.');
    const upRes = await runColab(['upload', '-s', session, zipPath, '/content/work.zip'], {
      timeoutMs: 180_000,
      bin,
      onSpawn: child => {
        opEntry.child = child;
        if (opEntry.cancelled) killProcessTree(child);
      }
    });
    opEntry.child = null;
    if (opEntry.cancelled) throw new Error('Colab sync cancelled.');
    if (!upRes.ok) throw new Error(`Upload failed: ${redactSecrets(upRes.stderr || upRes.stdout).slice(0, 300)}`);
    const unzipPy = path.join(tmpDir, 'unzip.py');
    fs.writeFileSync(unzipPy, [
      'import os, shutil, zipfile',
      'dest = "/content/work"',
      'if os.path.exists(dest): shutil.rmtree(dest)',
      'os.makedirs(dest, exist_ok=True)',
      'with zipfile.ZipFile("/content/work.zip", "r") as z: z.extractall(dest)',
      'print("synced", len(os.listdir(dest)), "top-level entries")'
    ].join('\n') + '\n', 'utf8');
    const exRes = await runColab(['exec', '-s', session, '-f', unzipPy, '--timeout', '120'], {
      timeoutMs: 150_000,
      bin,
      onSpawn: child => {
        opEntry.child = child;
        if (opEntry.cancelled) killProcessTree(child);
      }
    });
    opEntry.child = null;
    if (opEntry.cancelled) throw new Error('Colab sync cancelled.');
    if (!exRes.ok) throw new Error(`Unzip failed: ${redactSecrets(exRes.stderr || exRes.stdout).slice(0, 300)}`);
    touch = true;
    const ms = Date.now() - startedAt;
    logHost('info', 'colab.sync', { session, sizeBytes, dirtyCount }, ms);
    sendMessage({ id, ok: true, session, sizeBytes, dirtyCount, ms, stdout: redactSecrets(stripAnsi(exRes.stdout)).trim() });
  } catch (e) {
    sendMessage({ id, ok: false, session, error: redactSecrets(e.message || String(e)) });
  } finally {
    if (activeColabOps.get(session) === opEntry) activeColabOps.delete(session);
    releaseColabOperation(claim, { touch });
    if (tmpDir) { try { fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }); } catch {} }
  }
}

async function handleColabStop(id, msg) {
  const bin = resolveColabBin();
  if (!bin) return sendMessage({ id, ok: false, error: 'Colab CLI (colab) not found.' });
  const stopped = [];
  const errors = [];
  if (msg.all === true) {
    for (const op of activeColabOps.values()) {
      op.stopRuntimeOnCancel = false;
      op.cancel('user_stop_all');
    }
    for (const st of activeColabStarts) {
      st.cancel();
    }
    const claim = withFileLock(CONFIG_PATH + '.lock', () => {
      const cfg = loadConfig({ strict: true });
      const { colab } = cfg;
      const hasForeignStart = Object.values(colab.starts).some(c => isLiveColabClaim(c) && c.pid !== process.pid);
      const hasForeignOp = Object.values(colab.sessions).some(m => hasColabOperation(m) && m.operation?.pid !== process.pid);
      if (isLiveColabClaim(colab.stopAll) || hasForeignStart || hasForeignOp) return null;
      colab.stopAll = newColabClaim();
      const targets = Object.entries(colab.sessions).filter(([name]) => isOwnedColabSession(name));
      for (const [, meta] of targets) meta.sessionId ||= randomUUID();
      saveConfig(cfg);
      return { op: colab.stopAll, targets: targets.map(([name, meta]) => [name, meta.sessionId]) };
    });
    if (!claim) return sendMessage({ id, ok: false, error: 'Colab has operations in progress. Try Stop all again shortly.' });
    const deadline = Date.now() + 30_000;
    let res;
    try {
      await sampleColabUsage(bin, 4000);
      res = await runColabStop(bin, null, deadline);
    } finally {
      withFileLock(CONFIG_PATH + '.lock', () => {
        const cfg = loadConfig({ strict: true });
        const { colab } = cfg;
        if (colab.stopAll?.token !== claim.op.token) return;
        if (res?.ok) {
          for (const [name, sessionId] of claim.targets) {
            if (colab.sessions[name]?.sessionId === sessionId) delete colab.sessions[name];
          }
        }
        colab.stopAll = null;
        saveConfig(cfg);
      });
    }
    if (res.ok) stopped.push('ALL');
    else errors.push(redactSecrets(res.stderr || res.stdout || 'colab stop --all failed').slice(0, 200));
    logHost(res.ok ? 'info' : 'warn', 'colab.stop', { all: true, ok: res.ok });
    return sendMessage({ id, ok: res.ok, stopped, errors });
  }
  const cfg = loadConfig();
  let targets = [];
  if (msg.session) {
    if (!isOwnedColabSession(msg.session)) {
      return sendMessage({ id, ok: false, error: `Refusing to stop non-owned session "${msg.session}". Use "Stop all" to stop foreign sessions.` });
    }
    targets = [msg.session];
  } else {
    targets = Object.keys(cfg.colab?.sessions || {}).filter(isOwnedColabSession);
  }
  const deadline = Date.now() + 27_000;
  for (const name of targets) {
    const activeOp = activeColabOps.get(name);
    if (activeOp) {
      activeOp.stopRuntimeOnCancel = false;
      activeOp.cancel('user_stop');
    }
    const observed = cfg.colab.sessions[name];
    const claim = claimColabOperation({
      name,
      allowUntracked: Boolean(msg.session),
      forceOwnPid: Boolean(activeOp) || msg.force === true,
      prepare(meta, current) {
        if (!observed) return !current.colab.sessions[name];
        return (meta.sessionId || meta.startedAt) === (observed.sessionId || observed.startedAt);
      }
    });
    if (!claim) {
      errors.push(name + ': session is busy, stopping, or no longer tracked.');
      continue;
    }
    try {
      const res = await stopOneColabSession(claim, bin, Math.min(deadline, Date.now() + 25_000));
      if (res.ok) stopped.push(name);
      else errors.push(name + ': ' + redactSecrets(res.stderr || res.stdout || 'stop failed').slice(0, 200));
      logHost(res.ok ? 'info' : 'warn', 'colab.stop', { session: name, ok: res.ok, reason: msg.reason || 'manual' });
    } finally {
      releaseColabOperation(claim);
    }
  }
  sendMessage({ id, ok: errors.length === 0, stopped, errors });
}

async function reapIdleColabSessions({ nowMs = Date.now() } = {}) {
  const initial = loadConfig().colab.sessions;
  if (!Object.keys(initial).some(isOwnedColabSession)) return [];
  const bin = resolveColabBin();
  if (!bin) return [];
  const { names, sample } = withFileLock(CONFIG_PATH + '.lock', () => {
    const cfg = loadConfig({ strict: true });
    const { sessions, lastUsageCheckAt } = cfg.colab;
    const names = Object.keys(sessions).filter(isOwnedColabSession);
    let changed = false;
    for (const name of names) {
      if (sessions[name].idleMin == null) {
        sessions[name].idleMin = COLAB_DEFAULT_IDLE_MIN;
        changed = true;
      }
    }
    let sample = null;
    if (nowMs - lastUsageCheckAt >= COLAB_REAPER_INTERVAL_MS) {
      sample = colabUsageTarget(cfg.colab);
      if (sample) {
        cfg.colab.lastUsageCheckAt = nowMs;
        changed = true;
      }
    }
    if (changed) saveConfig(cfg);
    return { names, sample };
  });
  if (sample) await sampleColabUsage(bin, 15_000, sample);

  const reaped = [];
  for (const name of names) {
    let elapsedMin, capReason;
    const claim = claimColabOperation({
      name,
      prepare(meta, cfg) {
        const lastTs = Date.parse(meta.lastExecAt || meta.startedAt || '');
        elapsedMin = (nowMs - lastTs) / 60_000;
        const daily = cfg.colab.dailyCu;
        capReason = colabCapReason(name, Number(meta.sessionSpent) || 0,
          daily.date === todayIsoDate() ? daily.spent : 0,
          colabCap(meta.perSessionCap, COLAB_DEFAULT_SESSION_CAP), colabCap(meta.dailyCap, COLAB_DEFAULT_DAILY_CAP));
        return Boolean(capReason) || elapsedMin > normalizeColabIdleMin(meta.idleMin);
      }
    });
    if (!claim) continue;
    try {
      const res = await stopOneColabSession(claim, bin, undefined, { sample: !sample });
      if (capReason) {
        logHost(res.ok ? 'info' : 'warn', 'colab.stop', { session: name, reason: 'cu_cap', ok: res.ok, detail: capReason });
      } else {
        logHost(res.ok ? 'info' : 'warn', 'colab.reap', { session: name, idleMin: Math.round(elapsedMin), ok: res.ok });
      }
      if (res.ok) reaped.push(name);
    } finally {
      releaseColabOperation(claim);
    }
  }
  return reaped;
}

function runColabCliSync(bin, args, timeoutMs) {
  if (timeoutMs <= 0) return null;
  try {
    const spec = colabSpawnSpec(bin, args);
    return execFileSync(spec.cmd, spec.args, {
      env: buildColabEnv(), timeout: timeoutMs, windowsHide: true, encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      ...(spec.shell ? { shell: true } : {})
    });
  } catch { return null; }
}

function cleanupColabSessionsSync() {
  cleanupActiveColabChildrenSync();
  const initialColab = loadConfig().colab;
  const owned = Object.keys(initialColab.sessions || {}).filter(isOwnedColabSession);
  const ownStarts = Object.entries(initialColab.starts || {})
    .filter(([name, claim]) => isOwnedColabSession(name) && claim?.pid === process.pid)
    .map(([name]) => name);
  if (!owned.length && !ownStarts.length) return [];
  const bin = resolveColabBin();
  if (!bin) return [];
  const stopped = [];
  for (const name of owned) {
    let claim;
    try {
      claim = claimColabOperation({
        name,
        forceOwnPid: true,
        prepare(meta) { return !(meta.ownerPids || []).some(pid => pid !== process.pid && isLiveHostPid(pid)); }
      });
      if (!claim) continue;
      const deadline = Date.now() + 15_000;
      const target = colabUsageTarget(loadConfig().colab);
      if (target) {
        const usage = runColabCliSync(bin, ['usage'], 2000);
        const sessions = runColabCliSync(bin, ['sessions'], 2000);
        if (usage !== null && sessions !== null) {
          try { recordColabUsage(target, usage, sessions); } catch {}
        }
      }
      const stoppedOutput = runColabCliSync(bin, ['stop', '-s', name], deadline - Date.now() - 2000);
      const probe = stoppedOutput === null
        ? runColabCliSync(bin, ['sessions'], Math.min(2000, deadline - Date.now()))
        : null;
      if (stoppedOutput !== null || (probe !== null && confirmsColabAbsence(probe, name))) {
        forgetStoppedColabSession(claim);
        stopped.push(name);
      }
    } catch (e) {
      logHost('warn', 'colab.shutdown_cleanup_failed', { session: name, error: e.message || String(e) });
    } finally {
      if (claim) releaseColabOperation(claim);
    }
  }
  for (const name of ownStarts) {
    try {
      const stoppedOutput = runColabCliSync(bin, ['stop', '-s', name], 8000);
      const probe = stoppedOutput === null ? runColabCliSync(bin, ['sessions'], 2000) : null;
      if (stoppedOutput !== null || (probe !== null && confirmsColabAbsence(probe, name))) {
        withFileLock(CONFIG_PATH + '.lock', () => {
          const cfg = loadConfig({ strict: true });
          if (cfg.colab.starts[name]?.pid === process.pid) {
            delete cfg.colab.starts[name];
            saveConfig(cfg);
          }
        });
        stopped.push(name);
      }
    } catch {}
  }
  logHost('info', 'colab.stop', { reason: 'host_shutdown', count: stopped.length });
  return stopped;
}

function handleMessage(msg) {
  if (!msg || typeof msg !== 'object') return;
  const id = msg.id ?? null;
  try {
    switch (msg.action) {
      case 'ping': return void handlePing(id);
      case 'setRoot': return handleSetRoot(id, msg);
      case 'listRoots': return handleListRoots(id);
      case 'exec': return void handleExec(id, msg).catch(e => {
        logHost('error', 'exec.exception', { error: e.message || String(e) });
        sendMessage({ id, ok: false, error: e.message || String(e) });
      });
      case 'kill': return handleKill(id, msg);
      case 'guardCheck': return void handleGuardCheck(id, msg).catch(e => {
        logHost('error', 'guard.exception', { error: e.message || String(e) });
        sendMessage({ id, ok: false, error: e.message || String(e) });
      });
      case 'ragStatus': return handleRagStatus(id, msg);
      case 'ragSearch': return handleRagSearch(id, msg);
      case 'gitInfo': return handleGitInfo(id, msg);
      case 'gitStartAutoBranch': return handleGitStartAutoBranch(id, msg);
      case 'gitCommitApplied': return handleGitCommitApplied(id, msg);
      case 'gitFinishAutoBranch': return handleGitFinishAutoBranch(id, msg);
      case 'colabStatus': return void handleColabStatus(id).catch(e => sendMessage({ id, ok: false, error: e.message || String(e) }));
      case 'colabStart': return void handleColabStart(id, msg).catch(e => sendMessage({ id, ok: false, error: e.message || String(e) }));
      case 'colabExec': return void handleColabExec(id, msg).catch(e => sendMessage({ id, ok: false, error: e.message || String(e) }));
      case 'colabSync': return void handleColabSync(id, msg).catch(e => sendMessage({ id, ok: false, error: e.message || String(e) }));
      case 'colabStop': return void handleColabStop(id, msg).catch(e => sendMessage({ id, ok: false, error: e.message || String(e) }));
      case 'export': return void handleExport(id, msg);
      case 'log': return handleLog(id, msg);
      case 'logTail': return handleLogTail(id, msg);
      case 'logStats': return handleLogStats(id, msg);
      case 'logClear': return handleLogClear(id);
      case 'handoffSave': return handleHandoffSave(id, msg);
      case 'handoffLoad': return handleHandoffLoad(id, msg);
      case 'usageAppend': return handleUsageAppend(id, msg);
      case 'usageSummary': return handleUsageSummary(id, msg);
      default:
        logHost('warn', 'host.unknown_action', { action: String(msg.action || '') });
        return sendMessage({ id, ok: false, error: 'Unknown host action: ' + String(msg.action || '') });
    }
  } catch (e) {
    logHost('error', 'host.exception', { action: String(msg.action || ''), error: e.message || String(e) });
    sendMessage({ id, ok: false, error: e.message || String(e) });
  }
}

// Native Messaging framing loop on stdin.
function startNativeMessagingLoop() {
  process.stdout.on('error', e => {
    warnStderr(`stdout stream error: ${e.message || String(e)}`);
    if (e.code === 'EPIPE' || e.code === 'ERR_STREAM_DESTROYED') {
      stdoutBroken = true;
      cleanupActiveExecSync();
      cleanupColabSessionsSync();
      process.exit(1);
    }
  });
  logHost('info', 'host.start', {
    version: HOST_VERSION,
    node: process.version,
    platform: process.platform,
    pid: process.pid,
    reporag: Boolean(resolveReporagScript()),
    dcg: Boolean(resolveDcgBin()),
    colab: Boolean(resolveColabBin())
  });
  if (!colabReaperTimer) {
    colabReaperTimer = setInterval(() => {
      reapIdleColabSessions().catch(() => {});
    }, COLAB_REAPER_INTERVAL_MS);
    if (typeof colabReaperTimer.unref === 'function') colabReaperTimer.unref();
  }
  let buf = Buffer.alloc(0);
  process.stdin.on('data', chunk => {
    buf = Buffer.concat([buf, chunk]);
    while (buf.length >= 4) {
      const len = buf.readUInt32LE(0);
      if (buf.length < 4 + len) break;
      const body = buf.subarray(4, 4 + len).toString('utf8');
      buf = buf.subarray(4 + len);
      let msg;
      try { msg = JSON.parse(body); }
      catch {
        logHost('warn', 'host.bad_frame', { len });
        sendMessage({ id: null, ok: false, error: 'Invalid JSON frame.' });
        continue;
      }
      handleMessage(msg);
    }
  });
  process.stdin.on('end', () => {
    logHost('info', 'host.exit', { reason: 'stdin_end', hadActiveExec: Boolean(activeExec) });
    cleanupActiveExecSync();
    cleanupColabSessionsSync();
    process.exit(0);
  });
  process.on('SIGTERM', () => {
    logHost('info', 'host.exit', { reason: 'sigterm', hadActiveExec: Boolean(activeExec) });
    cleanupActiveExecSync();
    cleanupColabSessionsSync();
    process.exit(0);
  });
}

if (require.main === module) {
  startNativeMessagingLoop();
}

module.exports = {
  HOST_VERSION,
  LOG_DIR,
  HOST_LOG_PATH,
  PANEL_LOG_PATH,
  stripAnsi,
  truncateMiddle,
  redactSecrets,
  sanitizeLogValue,
  appendJsonlLines,
  readLogTail,
  computeLogStats,
  isSafeRelativePath,
  resolveCommandSpec,
  buildExecEnv,
  readWindowsUserEnv,
  resolveReporagScript,
  resolvePythonBin,
  resolveDcgBin,
  validateDirectory,
  loadConfig,
  saveConfig,
  AUTO_BRANCH_PREFIX,
  isSafeAutoApplyGitPath,
  parsePorcelainZ,
  getGitInfo,
  gitStartAutoBranch,
  gitCommitApplied,
  gitFinishAutoBranch,
  COLAB_SESSION_PREFIX,
  COLAB_PROFILES,
  COLAB_PROFILE_RANK,
  COLAB_SENSITIVE_PATH_RE,
  resolveColabBin,
  parseColabUsage,
  parseColabSessions,
  checkColabRemoteGuard,
  buildColabSyncZip,
  reapIdleColabSessions,
  cleanupColabSessionsSync,
  handleKill,
  handleColabStart,
  handleColabExec,
  handleColabSync,
  handleColabStop,
  handleColabStatus,
  renewColabOperation,
  stripExecHeartbeats,
  applyColabExecHeartbeat,
  buildColabExecWrapper,
  HANDOFFS_DIR,
  HANDOFF_MAX_BYTES,
  safeHandoffKey,
  saveHandoffRecord,
  loadHandoffRecord,
  handleHandoffSave,
  handleHandoffLoad,
  USAGE_DIR,
  USAGE_MAX_EVENT_BYTES,
  pacificDayKey,
  usageMonthFile,
  sanitizeUsageAccountKey,
  sanitizeUsageEvent,
  appendUsageEvent,
  summarizeUsage,
  handleUsageAppend,
  handleUsageSummary,
  __setSendMessageForTest: fn => { if (typeof fn === 'function') sendMessage = fn; }
};
