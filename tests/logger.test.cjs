'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');

const root = path.resolve(__dirname, '..');
const hostPath = path.join(root, 'scripts', 'prompt-fs-host.cjs');
const host = fs.existsSync(hostPath) ? require(hostPath) : null;

function loadLogger() {
  const ctx = vm.createContext({
    setTimeout, clearTimeout, Date, Math, Number, String, Array, Object, JSON, RegExp, Error, Map, Promise,
    globalThis: null
  });
  ctx.globalThis = ctx;
  vm.runInContext(fs.readFileSync(path.join(root, 'src/logger.js'), 'utf8'), ctx, { filename: 'src/logger.js' });
  return ctx.promptFs;
}

test('src/logger redacts secrets, suppresses debug by default, tracks perf p95, and formats report', async () => {
  const { createLogger } = loadLogger();
  const flushed = [];
  const log = createLogger({
    maxEntries: 5,
    flushDelayMs: 60_000,
    sink: async batch => { flushed.push(...batch); }
  });

  assert.equal(log.debug('poll.tick', { ok: true }), null);
  log.setDebug(true);
  assert.ok(log.debug('poll.tick', { ok: true }));
  log.setDebug(false);

  log.info('exec.run', { cmd: 'curl -H "Authorization: Bearer super_secret_token_12345" https://x', apiKey: 'sk-1234567890abcdef', content: 'huge file body' }, 120);
  log.warn('host.slow', { note: 'ghp_abcdefghijklmnopqrstuvwxyz1234' }, 800);
  log.error('panel.fail', { error: 'api_key=myverysecretvalue12345' });
  log.info('extra.1');
  log.info('extra.2');
  log.info('extra.3');

  // Ring buffer caps at maxEntries (5)
  assert.equal(log.getEntries().length, 5);
  await log.flush();
  const serialized = JSON.stringify(flushed);
  assert.doesNotMatch(serialized, /super_secret_token_12345/);
  assert.doesNotMatch(serialized, /sk-1234567890abcdef/);
  assert.doesNotMatch(serialized, /huge file body/);
  assert.doesNotMatch(serialized, /ghp_abcdefghijklmnopqrstuvwxyz1234/);
  assert.doesNotMatch(serialized, /myverysecretvalue12345/);

  for (const ms of [10, 20, 30, 40, 200]) log.recordPerf('agent.status', ms, ms !== 200);
  const perf = log.getPerfTable();
  const row = perf.find(p => p.op === 'agent.status');
  assert.equal(row.count, 5);
  assert.equal(row.errors, 1);
  assert.equal(row.maxMs, 200);
  assert.equal(row.avgMs, 60);

  const report = log.formatReport({ meta: { folder: 'demo' } });
  assert.match(report, /# prompt-fs diagnostics report/);
  assert.match(report, /agent\.status/);
  assert.match(report, /Recent Warnings & Errors/);
});

test('host logging helpers redact secrets, rotate JSONL files, tail cleanly, and compute stats', { skip: !host && 'scripts/prompt-fs-host.cjs not included in packaged extension ZIP' }, () => {
  const red = host.redactSecrets('Authorization: Basic dXNlcjpwYXNzMTIzNA== key=sk-1234567890abcdef password="supersecretpassword" -----BEGIN RSA PRIVATE KEY-----\nabc\n-----END RSA PRIVATE KEY-----');
  assert.doesNotMatch(red, /dXNlcjpwYXNzMTIzNA==/);
  assert.doesNotMatch(red, /sk-1234567890abcdef/);
  assert.doesNotMatch(red, /supersecretpassword/);
  assert.match(red, /REDACTED/);

  const sanitized = host.sanitizeLogValue({ stdout: 'big output', env: { SECRET: 'x' }, msg: 'ok\nline2' });
  assert.match(sanitized.stdout, /^\[omitted:/);
  assert.equal(sanitized.env, '[omitted]');
  assert.equal(sanitized.msg, 'ok\\nline2');

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pfs-log-test-'));
  const logFile = path.join(tmp, 'test.jsonl');
  try {
    host.appendJsonlLines(logFile, [
      { ts: '2026-12-19T00:00:01.000Z', src: 'host', level: 'info', event: 'exec.done', ms: 100 },
      { ts: '2026-12-19T00:00:02.000Z', src: 'host', level: 'error', event: 'rag.search', ms: 900, data: { error: 'boom' } }
    ], 1024);
    const tail = host.readLogTail(logFile, 10);
    assert.equal(tail.length, 2);
    const stats = host.computeLogStats(tail);
    assert.equal(stats.total, 2);
    assert.equal(stats.byLevel.error, 1);
    assert.equal(stats.perf[0].op, 'host:rag.search');
    assert.equal(stats.perf[0].p95Ms, 900);

    // Force rotation by passing tiny maxBytes
    host.appendJsonlLines(logFile, [{ ts: '2026-12-19T00:00:03.000Z', src: 'host', level: 'info', event: 'after.rotate' }], 50);
    assert.ok(fs.existsSync(logFile + '.1'));
    const rotatedTail = host.readLogTail(logFile, 10);
    assert.equal(rotatedTail.length, 1);
    assert.equal(rotatedTail[0].event, 'after.rotate');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('src/logger requeues failed flush batches and tracks buffered vs cumulative counts', async () => {
  const { createLogger } = loadLogger();
  let fail = true;
  const received = [];
  const log = createLogger({
    maxEntries: 3,
    flushDelayMs: 60_000,
    sink: async batch => {
      if (fail) throw Error('transient disconnect');
      received.push(...batch);
    }
  });

  log.warn('w1');
  log.error('e1');
  log.info('i1');
  await log.flush();
  assert.equal(log.getHostSinkState(), false);
  assert.equal(log.getCounts().pending, 3);

  // Evict w1 with a newer info event and verify buffered vs cumulative counts diverge clearly
  log.info('i2');
  const c = log.getCounts();
  assert.equal(c.buffered, 3);
  assert.equal(c.warn, 1);
  assert.equal(c.bufferedWarn, 0);
  assert.equal(c.error, 1);
  assert.equal(c.bufferedError, 1);

  fail = false;
  await log.flush();
  assert.equal(log.getHostSinkState(), true);
  assert.equal(log.getCounts().pending, 0);
  assert.deepEqual(received.map(e => e.event), ['e1', 'i1', 'i2']);
});

test('src/logger clear() during an in-flight failed flush does not resurrect cleared entries', async () => {
  const { createLogger } = loadLogger();
  let rejectFlush;
  const log = createLogger({
    maxEntries: 5,
    flushDelayMs: 60_000,
    sink: () => new Promise((_, reject) => { rejectFlush = reject; })
  });
  log.warn('before-clear');
  const p = log.flush();
  log.clear();
  rejectFlush(Error('disconnect'));
  await p;
  assert.equal(log.getCounts().pending, 0);
  assert.equal(log.getCounts().buffered, 0);
  // Stale rejected flush after clear() must not poison subsequent immediate flushes
  let okCalled = false;
  log.setSink(async () => { okCalled = true; });
  log.warn('after-clear');
  await log.flush();
  assert.equal(okCalled, true);
});
