'use strict';
// Lightweight structured logger + rolling performance tracker for prompt-fs.
// Redacts secrets before storing in memory or flushing batched JSONL entries to the Native Host.
(() => {
  const promptFs = globalThis.promptFs = globalThis.promptFs || {};
  const LEVELS = { debug: 0, info: 1, warn: 2, error: 3 };
  const SECRET_SCRUB_RES = promptFs.SECRET_SCRUB_RES || [
    /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/g,
    /((?:api[_-]?key|secret|password|access[_-]?token|authorization)["']?\s*[:=]\s*["']?(?:(?:bearer|basic)\s+)?|\bbearer\s+)(?!\[REDACTED\])([^\s"',;}{]{8,})/gi,
    /\b(?:ghp_|gho_|ghu_|ghs_|sk_live_|sk_test_|sk-|AKIA|AIza)[A-Za-z0-9_-]{10,}/g
  ];
  const OMIT_KEY_RE = /^(?:env|apiKey|password|secret|token|authorization|content|base64|data|stdout|stderr)$/i;

  function redactLogText(text) {
    let s = String(text ?? '');
    if (!s) return s;
    s = s.replace(SECRET_SCRUB_RES[0], '[REDACTED_PRIVATE_KEY]');
    s = s.replace(SECRET_SCRUB_RES[1], '$1[REDACTED]');
    s = s.replace(SECRET_SCRUB_RES[2], '[REDACTED_TOKEN]');
    return s;
  }

  function sanitizeLogData(value, depth = 0, strCap = 360) {
    if (value == null || typeof value === 'number' || typeof value === 'boolean') return value;
    if (typeof value === 'string') {
      const clean = redactLogText(value).replace(/\r?\n/g, '\\n');
      return clean.length > strCap ? clean.slice(0, strCap) + `…[${clean.length}c]` : clean;
    }
    if (value instanceof Error) return sanitizeLogData(value.message || String(value), depth, strCap);
    if (depth >= 3) return '[max-depth]';
    if (Array.isArray(value)) return value.slice(0, 25).map(v => sanitizeLogData(v, depth + 1, strCap));
    if (typeof value === 'object') {
      const out = {};
      for (const k of Object.keys(value).slice(0, 25)) {
        if (OMIT_KEY_RE.test(k)) {
          out[k] = typeof value[k] === 'string' ? `[omitted:${value[k].length}c]` : '[omitted]';
        } else {
          out[k] = sanitizeLogData(value[k], depth + 1, strCap);
        }
      }
      return out;
    }
    return sanitizeLogData(String(value), depth, strCap);
  }

  function createLogger({
    maxEntries = 500,
    maxSamples = 50,
    flushDelayMs = 1500,
    maxBatch = 50,
    debug = false,
    sink = null,
    onChange = null
  } = {}) {
    const entries = [];
    const pending = [];
    const perfMap = new Map();
    const counts = { debug: 0, info: 0, warn: 0, error: 0 };
    let flushTimer = null;
    let inFlightFlush = null;
    let lastFlushOk = true;
    let clearEpoch = 0;
    let failCount = 0;
    let backoffUntil = 0;
    let hostSinkOk = null;
    let debugEnabled = Boolean(debug);
    let sinkFn = typeof sink === 'function' ? sink : null;
    let changeTimer = null;

    function notifyChange() {
      if (typeof onChange !== 'function' || changeTimer != null) return;
      changeTimer = setTimeout(() => {
        changeTimer = null;
        try { onChange(); } catch {}
      }, 120);
    }

    function recordPerf(op, durationMs, ok = true) {
      if (!op || !Number.isFinite(durationMs) || durationMs < 0) return;
      const ms = Math.round(durationMs);
      let rec = perfMap.get(op);
      if (!rec) {
        rec = { op, count: 0, errors: 0, totalMs: 0, minMs: ms, maxMs: ms, lastMs: ms, samples: [] };
        perfMap.set(op, rec);
      }
      rec.count++;
      if (!ok) rec.errors++;
      rec.totalMs += ms;
      rec.lastMs = ms;
      if (ms < rec.minMs) rec.minMs = ms;
      if (ms > rec.maxMs) rec.maxMs = ms;
      rec.samples.push(ms);
      if (rec.samples.length > maxSamples) rec.samples.shift();
    }

    function getPerfTable() {
      return [...perfMap.values()].map(r => {
        const sorted = r.samples.slice().sort((a, b) => a - b);
        const p95Ms = sorted.length ? sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.95))] : 0;
        return {
          op: r.op,
          count: r.count,
          errors: r.errors,
          avgMs: Math.round(r.totalMs / r.count),
          p95Ms,
          maxMs: r.maxMs,
          lastMs: r.lastMs
        };
      }).sort((a, b) => b.p95Ms - a.p95Ms);
    }

    function flush() {
      if (flushTimer != null) { clearTimeout(flushTimer); flushTimer = null; }
      if (!sinkFn) return Promise.resolve();
      if (inFlightFlush) {
        return inFlightFlush.then(() => (lastFlushOk && pending.length ? flush() : undefined));
      }
      if (!pending.length) return Promise.resolve();
      const drain = async () => {
        while (pending.length && sinkFn) {
          const epoch = clearEpoch;
          const batch = pending.splice(0, maxBatch);
          try {
            await sinkFn(batch);
            hostSinkOk = true;
            lastFlushOk = true;
            failCount = 0;
            backoffUntil = 0;
          } catch {
            if (epoch === clearEpoch) {
              hostSinkOk = false;
              lastFlushOk = false;
              failCount++;
              backoffUntil = Date.now() + Math.min(30_000, 2000 * (2 ** Math.min(failCount - 1, 4)));
              pending.unshift(...batch);
              if (pending.length > maxEntries) pending.splice(0, pending.length - maxEntries);
            }
            break;
          }
        }
      };
      inFlightFlush = drain().finally(() => {
        inFlightFlush = null;
        if (pending.length && sinkFn && flushTimer == null && backoffUntil > Date.now()) {
          flushTimer = setTimeout(() => { flushTimer = null; void flush(); }, Math.max(50, backoffUntil - Date.now()));
        }
        notifyChange();
      });
      return inFlightFlush;
    }

    function scheduleFlush(immediate = false) {
      if (!sinkFn) return;
      const now = Date.now();
      if (backoffUntil > now) {
        if (flushTimer == null && !inFlightFlush) {
          flushTimer = setTimeout(() => { flushTimer = null; void flush(); }, backoffUntil - now);
        }
        return;
      }
      if (immediate) {
        if (flushTimer != null) { clearTimeout(flushTimer); flushTimer = null; }
        void flush();
        return;
      }
      if (flushTimer == null && !inFlightFlush) {
        flushTimer = setTimeout(() => { flushTimer = null; void flush(); }, flushDelayMs);
      }
    }

    function log(level, event, data = null, durationMs = undefined) {
      const lvl = LEVELS[level] != null ? level : 'info';
      if (lvl === 'debug' && !debugEnabled) return null;
      const entry = {
        ts: new Date().toISOString(),
        src: 'panel',
        level: lvl,
        event: String(event || 'event').slice(0, 80)
      };
      if (Number.isFinite(durationMs)) entry.ms = Math.round(durationMs);
      if (data != null && (typeof data !== 'object' || Object.keys(data).length > 0)) {
        entry.data = sanitizeLogData(data);
      }
      counts[lvl]++;
      entries.push(entry);
      if (entries.length > maxEntries) entries.shift();
      if (sinkFn) {
        pending.push(entry);
        if (pending.length > maxEntries) pending.shift();
        scheduleFlush(lvl === 'error' || lvl === 'warn' || pending.length >= 25);
      }
      notifyChange();
      return entry;
    }

    function getEntries({ minLevel = 'debug', limit = 200 } = {}) {
      const minRank = LEVELS[minLevel] ?? 0;
      return entries
        .filter(e => (LEVELS[e.level] ?? 1) >= minRank)
        .slice(-Math.max(1, limit));
    }

    function formatEntryLine(e) {
      const time = String(e.ts || '').slice(11, 23) || e.ts || '';
      const src = e.src ? `[${e.src}]` : '';
      const lvl = String(e.level || 'info').toUpperCase().padEnd(5);
      const ms = Number.isFinite(e.ms) ? ` (${e.ms}ms)` : '';
      const dataStr = e.data != null ? ' ' + (typeof e.data === 'string' ? e.data : JSON.stringify(e.data)) : '';
      return `${time} ${lvl} ${src} ${e.event}${ms}${dataStr}`;
    }

    function formatJsonl(opts = {}) {
      return getEntries({ limit: maxEntries, ...opts }).map(e => JSON.stringify(e)).join('\n');
    }

    function formatReport({ meta = null, limit = 80, extraEntries = [] } = {}) {
      const lines = ['# prompt-fs diagnostics report', `Generated: ${new Date().toISOString()}`];
      if (meta && typeof meta === 'object') {
        lines.push('', '## Context');
        for (const [k, v] of Object.entries(meta)) lines.push(`- ${k}: ${redactLogText(String(v ?? ''))}`);
      }
      const perf = getPerfTable();
      if (perf.length) {
        lines.push('', '## Performance (in-session)', '| Op | Count | Avg | p95 | Max | Err |', '|---|---:|---:|---:|---:|---:|');
        for (const p of perf) {
          lines.push(`| ${p.op} | ${p.count} | ${p.avgMs}ms | ${p.p95Ms}ms | ${p.maxMs}ms | ${p.errors} |`);
        }
      }
      const all = [...entries, ...extraEntries]
        .filter(Boolean)
        .sort((a, b) => String(a.ts || '').localeCompare(String(b.ts || '')));
      const errs = all.filter(e => e.level === 'error' || e.level === 'warn').slice(-15);
      if (errs.length) {
        lines.push('', '## Recent Warnings & Errors');
        for (const e of errs) lines.push('- ' + formatEntryLine(e));
      }
      const tail = all.slice(-limit);
      lines.push('', `## Recent Events (${tail.length})`, '```');
      for (const e of tail) lines.push(formatEntryLine(e));
      lines.push('```');
      return lines.join('\n');
    }

    function clear() {
      clearEpoch++;
      entries.length = 0;
      pending.length = 0;
      perfMap.clear();
      counts.debug = counts.info = counts.warn = counts.error = 0;
      failCount = 0;
      backoffUntil = 0;
      notifyChange();
    }

    return {
      log,
      debug: (ev, data, ms) => log('debug', ev, data, ms),
      info: (ev, data, ms) => log('info', ev, data, ms),
      warn: (ev, data, ms) => log('warn', ev, data, ms),
      error: (ev, data, ms) => log('error', ev, data, ms),
      recordPerf,
      getPerfTable,
      getEntries,
      getCounts: () => {
        const bufferedByLevel = { debug: 0, info: 0, warn: 0, error: 0 };
        for (const e of entries) {
          if (bufferedByLevel[e.level] != null) bufferedByLevel[e.level]++;
        }
        return {
          ...counts,
          buffered: entries.length,
          pending: pending.length,
          bufferedDebug: bufferedByLevel.debug,
          bufferedInfo: bufferedByLevel.info,
          bufferedWarn: bufferedByLevel.warn,
          bufferedError: bufferedByLevel.error
        };
      },
      getHostSinkState: () => hostSinkOk,
      setSink: fn => { sinkFn = typeof fn === 'function' ? fn : null; },
      setDebug: val => { debugEnabled = Boolean(val); },
      isDebug: () => debugEnabled,
      formatEntryLine,
      formatJsonl,
      formatReport,
      flush,
      clear
    };
  }

  Object.assign(promptFs, { createLogger, redactLogText, sanitizeLogData });
})();
