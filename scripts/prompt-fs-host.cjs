'use strict';
// Chrome/Firefox Native Messaging host for prompt-fs.
// Spawned on demand by the browser over stdio — no background server, no open TCP port.
// Handles: ping, root mapping (setRoot/listRoots), exec, kill, and chunked pxpipe export.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, execFile } = require('node:child_process');

const HOST_VERSION = '1.0.0';
const DEFAULT_MODEL = process.env.PXPIPE_MODEL || 'gemini-4-neon';
const DEFAULT_TIMEOUT_MS = 30_000;
const MAX_TIMEOUT_MS = 180_000;
const MAX_OUTPUT_CHARS = 40_000; // combined stdout+stderr preview cap (fits easily inside 1 MB Native Messaging limit)
const EXPORT_CHUNK_BYTES = 512 * 1024; // stay well below Chrome's 1 MB host->extension message limit
const WINDOWS_RESERVED = /^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\.|$)/i;
const ANSI_RE = /\x1B\[[0-?]*[ -/]*[@-~]|\x1B\][^\x07\x1B]*(?:\x07|\x1B\\)/g;

const CONFIG_DIR = process.platform === 'win32'
  ? path.join(process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming'), 'prompt-fs')
  : path.join(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config'), 'prompt-fs');
const CONFIG_PATH = path.join(CONFIG_DIR, 'config.json');

let activeExec = null; // { id, child, killed, timer, tmpDir }
let activeExport = false;

function loadConfig() {
  try {
    const raw = fs.readFileSync(CONFIG_PATH, 'utf8');
    const parsed = JSON.parse(raw);
    return {
      roots: parsed && typeof parsed.roots === 'object' && !Array.isArray(parsed.roots) ? parsed.roots : {}
    };
  } catch {
    return { roots: {} };
  }
}

function saveConfig(cfg) {
  fs.mkdirSync(CONFIG_DIR, { recursive: true });
  fs.writeFileSync(CONFIG_PATH, JSON.stringify({ roots: cfg.roots || {} }, null, 2) + '\n', 'utf8');
}

function sendMessage(msg) {
  const payload = Buffer.from(JSON.stringify(msg), 'utf8');
  const header = Buffer.alloc(4);
  header.writeUInt32LE(payload.length, 0);
  try {
    process.stdout.write(header);
    process.stdout.write(payload);
  } catch {}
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

function isSafeRelativePath(rel) {
  if (typeof rel !== 'string' || !rel || rel.length > 180) return false;
  if (rel.startsWith('/') || rel.startsWith('\\') || /^[a-zA-Z]:/.test(rel)) return false;
  const parts = rel.replace(/\\/g, '/').split('/');
  return parts.every(p =>
    p && p !== '.' && p !== '..' &&
    !/[. ]$/.test(p) &&
    !WINDOWS_RESERVED.test(p) &&
    !/[<>:"|?*\x00-\x1f]/.test(p)
  );
}

function resolvePxpipeBin() {
  if (process.platform === 'win32' && process.env.APPDATA) {
    const cli = path.join(process.env.APPDATA, 'npm', 'node_modules', 'pxpipe-proxy', 'bin', 'cli.js');
    if (fs.existsSync(cli)) return { cmd: process.execPath, prefix: [cli] };
  }
  const isWin = process.platform === 'win32';
  return isWin ? { cmd: 'cmd.exe', prefix: ['/d', '/s', '/c', 'pxpipe'] } : { cmd: 'pxpipe', prefix: [] };
}

function runPxpipe(args, { cwd, timeoutMs = 180_000 } = {}) {
  return new Promise((resolve, reject) => {
    const { cmd, prefix } = resolvePxpipeBin();
    execFile(cmd, [...prefix, ...args], { cwd, timeout: timeoutMs, maxBuffer: 20 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) {
        const msg = (stderr || stdout || err.message || 'pxpipe failed').trim();
        return reject(new Error(msg));
      }
      resolve({ stdout: String(stdout || '').trim(), stderr: String(stderr || '').trim() });
    });
  });
}

function buildExecEnv() {
  const env = { ...process.env };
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
      return { cmd: 'cmd.exe', args: ['/d', '/s', '/c', command], display: command };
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
    cmd = process.platform === 'win32' ? 'python' : 'python3';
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
  const cfg = loadConfig();
  let pxpipe = false;
  let pxpipeVersion = '';
  try {
    const { stdout } = await runPxpipe(['--version'], { timeoutMs: 8000 });
    pxpipe = true;
    pxpipeVersion = stdout.split(/\r?\n/)[0] || 'ok';
  } catch {}
  sendMessage({
    id,
    ok: true,
    version: HOST_VERSION,
    node: process.version,
    platform: process.platform,
    configPath: CONFIG_PATH,
    pxpipe,
    pxpipeVersion,
    model: DEFAULT_MODEL,
    roots: cfg.roots
  });
}

function handleSetRoot(id, msg) {
  const folder = String(msg.folder || '').trim();
  if (!folder) return sendMessage({ id, ok: false, error: 'Missing folder name.' });
  const rawPath = String(msg.path || '').trim();
  const cfg = loadConfig();
  if (!rawPath) {
    delete cfg.roots[folder];
    saveConfig(cfg);
    return sendMessage({ id, ok: true, roots: cfg.roots });
  }
  const resolved = validateDirectory(rawPath);
  cfg.roots[folder] = resolved;
  saveConfig(cfg);
  sendMessage({ id, ok: true, folder, path: resolved, roots: cfg.roots });
}

function handleListRoots(id) {
  sendMessage({ id, ok: true, configPath: CONFIG_PATH, roots: loadConfig().roots });
}

function handleExec(id, msg) {
  if (activeExec) {
    return sendMessage({ id, ok: false, error: 'Another command is already running. Wait for it to finish or click Kill.' });
  }
  let tmpDir = null;
  let cwd = null;
  let spec = null;
  try {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pfs-exec-'));
    cwd = resolveExecCwd(msg, tmpDir);
    spec = resolveCommandSpec(msg, tmpDir);
  } catch (e) {
    if (tmpDir) { try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {} }
    return sendMessage({ id, ok: false, error: e.message || String(e) });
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
      detached: process.platform !== 'win32'
    });
  } catch (e) {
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
    sendMessage({
      id,
      ok: true,
      exitCode: exitCode == null ? -1 : exitCode,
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

function handleKill(id) {
  if (!activeExec) return sendMessage({ id, ok: true, killed: false });
  activeExec.kill();
  sendMessage({ id, ok: true, killed: true });
}

async function handleExport(id, msg) {
  if (activeExport) {
    return sendMessage({ id, ok: false, error: 'Another pxpipe export is already running. Wait a moment and retry.' });
  }
  activeExport = true;
  let tmpRoot = null;
  try {
    const files = Array.isArray(msg.files) ? msg.files : [];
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

    const rawModel = String(msg.model || '').trim();
    const model = rawModel && /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/.test(rawModel) ? rawModel : DEFAULT_MODEL;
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
    sendMessage({
      id,
      ok: true,
      pageCount: pngNames.length,
      factsheet: trimmedFact,
      stats: {
        fileCount: report.fileCount ?? files.length,
        pageCount: pngNames.length,
        textTokens: report.textTokens ?? 0,
        imageTokens: report.imageTokens ?? 0,
        percentSaved: report.percentSaved ?? 0,
        totalPngBytes: report.totalPngBytes ?? 0,
        factsheetItemCount: report.factsheetItemCount ?? 0,
        factsheetDropped: report.factsheetDropped ?? 0,
        model: report.model || model
      }
    });
  } catch (e) {
    sendMessage({ id, ok: false, error: e.message || String(e) });
  } finally {
    activeExport = false;
    if (tmpRoot) {
      try { fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch {}
    }
  }
}

function handleMessage(msg) {
  if (!msg || typeof msg !== 'object') return;
  const id = msg.id ?? null;
  try {
    switch (msg.action) {
      case 'ping': return void handlePing(id);
      case 'setRoot': return handleSetRoot(id, msg);
      case 'listRoots': return handleListRoots(id);
      case 'exec': return handleExec(id, msg);
      case 'kill': return handleKill(id);
      case 'export': return void handleExport(id, msg);
      default: return sendMessage({ id, ok: false, error: 'Unknown host action: ' + String(msg.action || '') });
    }
  } catch (e) {
    sendMessage({ id, ok: false, error: e.message || String(e) });
  }
}

// Native Messaging framing loop on stdin.
function startNativeMessagingLoop() {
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
      catch { sendMessage({ id: null, ok: false, error: 'Invalid JSON frame.' }); continue; }
      handleMessage(msg);
    }
  });
  process.stdin.on('end', () => {
    if (activeExec) activeExec.kill();
    process.exit(0);
  });
  process.on('SIGTERM', () => {
    if (activeExec) activeExec.kill();
    process.exit(0);
  });
}

if (require.main === module) {
  startNativeMessagingLoop();
}

module.exports = {
  HOST_VERSION,
  stripAnsi,
  truncateMiddle,
  isSafeRelativePath,
  resolveCommandSpec,
  buildExecEnv,
  validateDirectory
};
