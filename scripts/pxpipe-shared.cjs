'use strict';
// Shared helpers for scripts/prompt-fs-host.cjs and scripts/pxpipe-bridge.cjs.
const fs = require('node:fs');
const path = require('node:path');
const { execFile } = require('node:child_process');

const WINDOWS_RESERVED = /^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\.|$)/i;
const DEFAULT_PXPIPE_MODEL = 'gemini-4-neon';

// pxpipe's `--model` accepts provider-prefixed ids (e.g. "google/gemini-4-argon")
// and reasoning-effort suffixes (e.g. "gemini-4-neon-xhigh"). Newer releases keep
// adding ids, so don't keep a list here: just reject values that could turn into
// another CLI option or split the argument. execFile passes argv directly (no
// shell), so this is a format check, not an escaping step.
const PXPIPE_MODEL_RE = /^[A-Za-z0-9][A-Za-z0-9._:/@+-]{0,127}$/;

function normalizePxpipeModel(raw, fallback = DEFAULT_PXPIPE_MODEL) {
  if (raw === undefined || raw === null) return fallback;
  const value = String(raw).trim();
  if (!value) return fallback;
  if (!PXPIPE_MODEL_RE.test(value)) {
    throw Object.assign(new Error('Invalid pxpipe model id: ' + value.slice(0, 80)), { status: 400 });
  }
  return value;
}

// Invalid PXPIPE_MODEL values fall back to the built-in default instead of
// preventing the host/bridge from starting.
function defaultPxpipeModel(env = process.env) {
  try { return normalizePxpipeModel(env && env.PXPIPE_MODEL, DEFAULT_PXPIPE_MODEL); }
  catch { return DEFAULT_PXPIPE_MODEL; }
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
      resolve({ stdout: String(stdout || '').trim(), stderr: String(stderr || '').trim() });
    });
  });
}

module.exports = { WINDOWS_RESERVED, DEFAULT_PXPIPE_MODEL, normalizePxpipeModel, defaultPxpipeModel, isSafeRelativePath, resolvePxpipeBin, runPxpipe };
