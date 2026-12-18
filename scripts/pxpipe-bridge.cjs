'use strict';
// Local loopback companion server that runs `pxpipe export` for the prompt-fs
// Chrome extension. Binds strictly to 127.0.0.1 and restricts CORS to
// chrome-extension:// origins (plus localhost for local test harnesses).
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFile } = require('node:child_process');

const HOST = '127.0.0.1';
const PORT = Number(process.env.PXPIPE_BRIDGE_PORT || 47822);
const DEFAULT_MODEL = process.env.PXPIPE_MODEL || 'gemini-4-neon';
const MAX_BODY_BYTES = 50 * 1024 * 1024; // 50 MB JSON envelope for up to 25 MB raw source
const WINDOWS_RESERVED = /^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\.|$)/i;

let activeExports = 0;

function corsHeaders(req, isReadOnlyHealth = false) {
  const origin = req?.headers?.origin || '';
  const allowed = /^chrome-extension:\/\/[a-z]{32}$/i.test(origin) ||
    /^http:\/\/(?:127\.0\.0\.1|localhost)(?::\d+)?$/i.test(origin);
  const headers = {
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
    'Content-Type': 'application/json; charset=utf-8',
    'Vary': 'Origin'
  };
  if (allowed) headers['Access-Control-Allow-Origin'] = origin;
  else if (isReadOnlyHealth) headers['Access-Control-Allow-Origin'] = '*';
  return headers;
}

function sendJson(req, res, status, data, isReadOnlyHealth = false) {
  if (res.writableEnded) return;
  res.writeHead(status, corsHeaders(req, isReadOnlyHealth));
  res.end(JSON.stringify(data));
}

// Resolve pxpipe's Node JS entry directly on Windows so we never go through
// cmd.exe (avoiding the 8,191-char CLI cap and orphaned child processes).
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
      resolve({ stdout: stdout.trim(), stderr: stderr.trim() });
    });
  });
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

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    let tooLarge = false;
    req.on('data', chunk => {
      if (tooLarge) return;
      total += chunk.length;
      if (total > MAX_BODY_BYTES) {
        tooLarge = true;
        chunks.length = 0;
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (tooLarge) return reject(Object.assign(new Error('Request exceeds 50 MB limit.'), { status: 413 }));
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); }
      catch { reject(Object.assign(new Error('Invalid JSON body.'), { status: 400 })); }
    });
    req.on('error', reject);
  });
}

async function handleExport(req, res) {
  if (activeExports > 0) {
    return sendJson(req, res, 429, { ok: false, error: 'Another pxpipe export is already running. Wait a moment and retry.' });
  }
  activeExports++;
  let tmpRoot = null;
  try {
    const body = await readJsonBody(req);
    const files = Array.isArray(body?.files) ? body.files : [];
    if (!files.length) return sendJson(req, res, 400, { ok: false, error: 'No files provided.' });

    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'pfs-px-'));
    const srcDir = path.join(tmpRoot, 's');
    const outBase = path.join(tmpRoot, 'o');
    fs.mkdirSync(srcDir, { recursive: true });
    fs.mkdirSync(outBase, { recursive: true });

    for (const f of files) {
      if (!f || !isSafeRelativePath(f.path) || typeof f.content !== 'string') {
        return sendJson(req, res, 400, { ok: false, error: 'Invalid file entry: ' + String(f?.path || '') });
      }
      const norm = f.path.replace(/\\/g, '/');
      const dest = path.resolve(srcDir, norm);
      if (!dest.startsWith(srcDir + path.sep) || dest.length > 250) {
        return sendJson(req, res, 400, { ok: false, error: 'Unsafe or too-long path: ' + norm });
      }
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.writeFileSync(dest, f.content, 'utf8');
    }

    const rawModel = String(body.model || '').trim();
    const model = rawModel && /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/.test(rawModel) ? rawModel : DEFAULT_MODEL;
    // Pass '.' as the single directory target so pxpipe preserves full relative
    // paths (e.g. src/a/index.js) and never hits Windows' 8,191-char CLI limit.
    const args = ['export', '--model', model, '--out', outBase, '--json', '.'];
    const { stdout } = await runPxpipe(args, { cwd: srcDir });
    const jsonLine = stdout.split(/\r?\n/).reverse().find(l => l.trim().startsWith('{'));
    if (!jsonLine) throw new Error('pxpipe did not return JSON report: ' + stdout.slice(0, 300));
    const report = JSON.parse(jsonLine);
    const exportDir = report.outDir;
    if (!exportDir || !fs.existsSync(exportDir)) throw new Error('pxpipe output directory missing.');

    const pngNames = fs.readdirSync(exportDir)
      .filter(name => /^page-\d+\.png$/i.test(name))
      .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));

    const pages = pngNames.map(name => ({
      name,
      mimeType: 'image/png',
      base64: fs.readFileSync(path.join(exportDir, name)).toString('base64')
    }));

    const factsheetPath = path.join(exportDir, 'factsheet.txt');
    const factsheet = fs.existsSync(factsheetPath) ? fs.readFileSync(factsheetPath, 'utf8').trim() : '';

    sendJson(req, res, 200, {
      ok: true,
      pages,
      factsheet,
      stats: {
        fileCount: report.fileCount ?? files.length,
        pageCount: pages.length,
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
    sendJson(req, res, e.status || 500, { ok: false, error: e.message || String(e) });
  } finally {
    activeExports = Math.max(0, activeExports - 1);
    if (tmpRoot) {
      try { fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch {}
    }
  }
}

const server = http.createServer(async (req, res) => {
  if (req.method === 'OPTIONS') {
    res.writeHead(204, corsHeaders(req));
    return res.end();
  }
  const urlPath = (req.url || '/').split('?')[0];
  if (req.method === 'GET' && urlPath === '/health') {
    try {
      const { stdout } = await runPxpipe(['--version'], { timeoutMs: 10_000 });
      const version = stdout.split(/\r?\n/)[0] || 'ok';
      return sendJson(req, res, 200, { ok: true, pxpipe: true, version, model: DEFAULT_MODEL, port: PORT }, true);
    } catch (e) {
      return sendJson(req, res, 503, { ok: false, pxpipe: false, error: e.message || 'pxpipe not found on PATH' }, true);
    }
  }
  if (req.method === 'POST' && urlPath === '/export') {
    return handleExport(req, res);
  }
  sendJson(req, res, 404, { ok: false, error: 'Not found' });
});

if (require.main === module) {
  server.listen(PORT, HOST, () => {
    console.log(`pxpipe-bridge listening on http://${HOST}:${PORT} (model: ${DEFAULT_MODEL})`);
  });
}

module.exports = { server, handleExport, isSafeRelativePath };
