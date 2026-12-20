'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { execFile, execFileSync } = require('node:child_process');
const { setTimeout: delay } = require('node:timers/promises');
const { promisify } = require('node:util');
const execFileAsync = promisify(execFile);

// Isolate host config.json in a temp dir BEFORE requiring prompt-fs-host.cjs
const tmpCfgRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'pfs-colab-cfg-'));
process.env.APPDATA = tmpCfgRoot;
process.env.XDG_CONFIG_HOME = tmpCfgRoot;

const fakeColabPath = path.join(tmpCfgRoot, 'fake-colab.cjs');
const fakeStatePath = path.join(tmpCfgRoot, 'fake-colab-state.json');
const fakeCallsPath = path.join(tmpCfgRoot, 'fake-colab-calls.jsonl');

fs.writeFileSync(fakeColabPath, `'use strict';
const fs = require('node:fs');
const stateFile = ${JSON.stringify(fakeStatePath)};
const callsFile = ${JSON.stringify(fakeCallsPath)};
const state = fs.existsSync(stateFile) ? JSON.parse(fs.readFileSync(stateFile, 'utf8')) : {
  balance: 500.0,
  ratePerHr: 0.0,
  sessions: [],
  calls: [],
  execOutput: 'ok-from-colab\\n',
  execStderr: ''
};
const args = process.argv.slice(2);
fs.appendFileSync(callsFile, JSON.stringify(args) + '\\n');
const cmd = args[0];
const getArg = (flag) => {
  const i = args.indexOf(flag);
  return i >= 0 ? args[i + 1] : null;
};
function run() {
  if (cmd === 'usage') {
    console.log('Current balance: ' + state.balance.toFixed(2) + ' compute units');
    console.log('Usage rate: ' + state.ratePerHr.toFixed(2) + '/hr');
    console.log('Active assignments: ' + state.sessions.length);
  } else if (cmd === 'sessions') {
    if (!state.sessions.length) {
      console.log('[colab] No active sessions found on server.');
    } else {
      console.log('┌───────────────────────────────┬──────┬────────┐');
      console.log('│ Session                       │ GPU  │ Status │');
      console.log('├───────────────────────────────┼──────┼────────┤');
      for (const s of state.sessions) {
        console.log('│ ' + s.name + ' │ ' + (s.accelerator || 'CPU') + ' │ running │');
      }
      console.log('└───────────────────────────────┴──────┴────────┘');
    }
  } else if (cmd === 'new') {
    const name = getArg('-s');
    const gpu = getArg('--gpu') || 'CPU';
    if (state.failNew) {
      process.stderr.write('permission denied');
      process.exitCode = 1;
    } else {
      if (!state.sessions.some(s => s.name === name)) state.sessions.push({ name, accelerator: gpu });
      console.log('Started ' + name);
    }
  } else if (cmd === 'exec') {
    const f = getArg('-f');
    if (f && fs.existsSync(f)) state.lastExecFileContent = fs.readFileSync(f, 'utf8');
    if (state.execOutput) process.stdout.write(state.execOutput);
    if (state.execStderr) process.stderr.write(state.execStderr);
  } else if (cmd === 'upload') {
    console.log('uploaded');
  } else if (cmd === 'stop') {
    if (state.failStop) {
      process.stderr.write('fake stop failed');
      process.exitCode = 1;
    } else if (args.includes('--all')) {
      state.sessions = [];
    } else {
      const name = getArg('-s');
      state.sessions = state.sessions.filter(s => s.name !== name);
    }
    console.log('stopped');
  }
  if (['new', 'exec', 'stop'].includes(cmd)) {
    fs.writeFileSync(stateFile, JSON.stringify(state, null, 2));
  }
}
const gate = state[cmd + 'Gate'];
if (gate) {
  fs.writeFileSync(gate + '.ready', '');
  const until = Date.now() + 10_000;
  const wait = setInterval(() => {
    if (!fs.existsSync(gate) || Date.now() >= until) {
      clearInterval(wait);
      if (fs.existsSync(gate)) process.exitCode = 1;
      else run();
    }
  }, 25);
} else {
  run();
}
`, 'utf8');

const host = require('../scripts/prompt-fs-host.cjs');

let captured = [];
host.__setSendMessageForTest(msg => captured.push(msg));

function setFakeState(patch) {
  const cur = fs.existsSync(fakeStatePath)
    ? JSON.parse(fs.readFileSync(fakeStatePath, 'utf8'))
    : { balance: 500.0, ratePerHr: 0.0, sessions: [], calls: [], execOutput: 'ok-from-colab\n', execStderr: '' };
  fs.writeFileSync(fakeStatePath, JSON.stringify({ ...cur, ...patch }, null, 2));
}
function getFakeState() {
  const state = JSON.parse(fs.readFileSync(fakeStatePath, 'utf8'));
  state.calls = fs.readFileSync(fakeCallsPath, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line));
  return state;
}
function resetConfig(extra = {}) {
  const cfg = {
    roots: {},
    autoBranches: {},
    colabBin: fakeColabPath,
    colab: { sessions: {}, dailyCu: { date: new Date().toISOString().slice(0, 10), spent: 0 } },
    ...extra
  };
  host.saveConfig(cfg);
  fs.writeFileSync(fakeCallsPath, '');
  setFakeState({ balance: 500.0, ratePerHr: 0.0, sessions: [], calls: [], execOutput: 'ok-from-colab\n', execStderr: '', lastExecFileContent: '', uploadGate: null, newGate: null, stopGate: null, failStop: false, failNew: false });
  captured = [];
}

async function waitForFakeColab(gate) {
  for (let i = 0; i < 200 && !fs.existsSync(gate + '.ready'); i++) await delay(20);
  assert.ok(fs.existsSync(gate + '.ready'), 'fake CLI did not reach ' + path.basename(gate));
}

async function inOtherHost(body) {
  const hostPath = require.resolve('../scripts/prompt-fs-host.cjs');
  const { stdout } = await execFileAsync(process.execPath, ['-e',
    `const host = require(${JSON.stringify(hostPath)});
     (async () => { ${body} })().catch(error => { console.error(error); process.exitCode = 1; });`
  ], { timeout: 5000, windowsHide: true });
  return JSON.parse(stdout);
}

function loadSharedContextReplies() {
  const ctx = { globalThis: null, console, TextEncoder, TextDecoder };
  ctx.globalThis = ctx;
  vm.createContext(ctx);
  vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'src', 'shared.js'), 'utf8'), ctx);
  vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'src', 'context.js'), 'utf8'), ctx);
  vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'src', 'replies.js'), 'utf8'), ctx);
  return ctx.promptFs;
}

test.after(() => {
  try { fs.rmSync(tmpCfgRoot, { recursive: true, force: true }); } catch {}
});

test('parseColabUsage and parseColabSessions handle valid, empty, and garbage output', () => {
  assert.deepEqual(
    host.parseColabUsage('Current balance: 558.67 compute units\nUsage rate: 1.96/hr\nActive assignments: 1\n'),
    { balance: 558.67, ratePerHr: 1.96, active: 1 }
  );
  assert.throws(() => host.parseColabUsage('weird error output'), /Unrecognized colab usage/);

  assert.deepEqual(host.parseColabSessions('[colab] No active sessions found on server.\n'), []);
  const table = [
    '┌───────────────────────────────┬─────┬─────────┐',
    '│ Session                       │ GPU │ Status  │',
    '├───────────────────────────────┼─────┼─────────┤',
    '│ pfs-cpu-20261219-120000       │ CPU │ running │',
    '│ foreign-nb                    │ T4  │ running │',
    '└───────────────────────────────┴─────┴─────────┘'
  ].join('\n');
  const parsed = host.parseColabSessions(table);
  assert.equal(parsed.length, 2);
  assert.equal(parsed[0].name, 'pfs-cpu-20261219-120000');
  assert.equal(parsed[1].name, 'foreign-nb');
  assert.throws(() => host.parseColabSessions('something unexpected happened'), /Unrecognized colab sessions/);
  assert.throws(() => host.parseColabSessions('   '), /Empty colab sessions/);
});

test('colabStart enforces toggle, maxProfile, balance, dailyCap, concurrency, and reuses same profile', async () => {
  resetConfig();

  // Toggle off rejected
  await host.handleColabStart(1, { profile: 'cpu', colabEnabled: false });
  assert.equal(captured[0].ok, false);
  assert.equal(captured[0].guardBlocked, true);

  // Max profile guard (l4 > t4)
  captured = [];
  await host.handleColabStart(2, { profile: 'l4', maxProfile: 't4', colabEnabled: true });
  assert.equal(captured[0].ok, false);
  assert.equal(captured[0].guardBlocked, true);

  // Balance < 20 guard
  setFakeState({ balance: 12.5 });
  captured = [];
  await host.handleColabStart(3, { profile: 'cpu', colabEnabled: true });
  assert.equal(captured[0].ok, false);
  assert.match(captured[0].error, /below minimum threshold/);

  // Daily CU cap guard
  resetConfig({ colab: { sessions: {}, dailyCu: { date: new Date().toISOString().slice(0, 10), spent: 15.5 } } });
  await host.handleColabStart(4, { profile: 'cpu', dailyCap: 15, colabEnabled: true });
  assert.equal(captured[0].ok, false);
  assert.match(captured[0].error, /Daily CU cap/);

  // Start CPU succeeds & creates pfs-cpu-* name
  resetConfig();
  await host.handleColabStart(5, { profile: 'cpu', maxProfile: 't4', colabEnabled: true });
  assert.equal(captured[0].ok, true);
  assert.equal(captured[0].reused, false);
  assert.match(captured[0].session, /^pfs-cpu-\d{8}-\d{6}$/);
  const firstSession = captured[0].session;

  // Reuse same profile
  captured = [];
  await host.handleColabStart(6, { profile: 'cpu', maxProfile: 't4', colabEnabled: true });
  assert.equal(captured[0].ok, true);
  assert.equal(captured[0].reused, true);
  assert.equal(captured[0].session, firstSession);

  // Concurrency guard (max 1) blocks starting a different profile
  captured = [];
  await host.handleColabStart(7, { profile: 't4', maxProfile: 't4', maxConcurrent: 1, colabEnabled: true });
  assert.equal(captured[0].ok, false);
  assert.match(captured[0].error, /Max concurrent/);
});

test('concurrent same-profile colabStart joins the in-flight start and returns its log instead of guard-blocking', async () => {
  resetConfig();
  const gate = path.join(tmpCfgRoot, 'join-new-gate');
  try { fs.unlinkSync(gate); } catch {}
  try { fs.unlinkSync(gate + '.ready'); } catch {}
  fs.writeFileSync(gate, '');
  setFakeState({ newGate: gate });
  const first = host.handleColabStart(101, { profile: 'l4', maxProfile: 'l4', colabEnabled: true });
  await waitForFakeColab(gate);
  const second = host.handleColabStart(102, { profile: 'l4', maxProfile: 'l4', colabEnabled: true });
  await delay(150);
  assert.equal(captured.some(m => m.id === 102), false, 'second start must wait for the in-flight Colab start');
  assert.equal(getFakeState().calls.filter(args => args[0] === 'new').length, 1, 'colab new must run once');
  fs.unlinkSync(gate);
  await Promise.all([first, second]);
  const r1 = captured.find(m => m.id === 101);
  const r2 = captured.find(m => m.id === 102);
  assert.ok(r1?.ok && r2?.ok, JSON.stringify({ r1, r2 }));
  assert.equal(r2.guardBlocked, undefined);
  assert.equal(r1.session, r2.session);
  assert.equal(r2.reused, false);
  assert.match(r2.log, /Started <owned-runtime>/);
  assert.match(r2.log, /balance 500\.00 CU/);
  assert.doesNotMatch(r2.log, new RegExp(r2.session));
  assert.equal(getFakeState().calls.filter(args => args[0] === 'new').length, 1);
});

test('colabStart emits progress events only for opted-in requests, including joined ones', async () => {
  resetConfig();
  const gate = path.join(tmpCfgRoot, 'progress-new-gate');
  try { fs.unlinkSync(gate); } catch {}
  try { fs.unlinkSync(gate + '.ready'); } catch {}
  fs.writeFileSync(gate, '');
  setFakeState({ newGate: gate });
  const first = host.handleColabStart(201, { profile: 'l4', maxProfile: 'l4', colabEnabled: true, progress: true });
  await waitForFakeColab(gate);
  const second = host.handleColabStart(202, { profile: 'l4', maxProfile: 'l4', colabEnabled: true, progress: true });
  const silent = host.handleColabStart(203, { profile: 'l4', maxProfile: 'l4', colabEnabled: true });
  await delay(250);
  const events = captured.filter(m => m.event === 'colabProgress');
  assert.ok(events.some(m => m.id === 201 && m.phase === 'attempt' && m.step === 2 && m.totalSteps >= 3), JSON.stringify(events.slice(0, 5)));
  assert.ok(events.some(m => m.id === 202 && m.phase === 'attempt'), 'joined progress request must receive progress events');
  assert.equal(events.some(m => m.id === 203), false, 'non-progress request must not receive progress events');
  assert.ok(events.every(m => typeof m.pct === 'number' && m.pct > 0 && m.pct <= 100 && m.message));
  assert.equal(captured.some(m => (m.id === 201 || m.id === 202 || m.id === 203) && !m.event), false, 'no final reply before the start completes');
  fs.unlinkSync(gate);
  await Promise.all([first, second, silent]);
  for (const id of [201, 202, 203]) {
    const finals = captured.filter(m => m.id === id && !m.event);
    assert.equal(finals.length, 1);
    assert.equal(finals[0].ok, true);
  }
});

test('colabExec wraps cmd, scrubs secrets, enforces remote guard and per-session CU cap', async () => {
  resetConfig();
  await host.handleColabStart(1, { profile: 'cpu', colabEnabled: true });
  const session = captured[0].session;

  // Toggle off rejected
  captured = [];
  await host.handleColabExec(2, { kind: 'cmd', code: 'echo hi', colabEnabled: false });
  assert.equal(captured[0].ok, false);
  assert.equal(captured[0].guardBlocked, true);

  // Blocked remote patterns (hard-blocked even with userApproved: true)
  for (const bad of ['from google.colab import drive; drive.mount("/content/drive")', 'git push origin main', 'cat ~/.config/colab-cli/token.json', 'printenv']) {
    for (const approved of [false, true]) {
      captured = [];
      await host.handleColabExec(3, { kind: 'cmd', code: bad, colabEnabled: true, userApproved: approved });
      assert.equal(captured[0].ok, false, `Expected blocked (approved=${approved}): ${bad}`);
      assert.equal(captured[0].guardBlocked, true);
    }
  }

  // Unsupported RUN_CODE@colab language is explicitly rejected
  captured = [];
  await host.handleColabExec(301, { kind: 'python', lang: 'bash', code: 'echo hi', session, colabEnabled: true });
  assert.equal(captured[0].ok, false);
  assert.match(captured[0].error, /Unsupported RUN_CODE@colab language/i);

  // Secret scrubbing on stdout & cmd wrapping into streaming Popen with DEVNULL stdin
  setFakeState({ execOutput: 'token=sk_live_1234567890abcdef\nhello\n' });
  captured = [];
  await host.handleColabExec(4, { kind: 'cmd', code: 'echo hello', session, colabEnabled: true });
  assert.equal(captured[0].ok, true);
  assert.doesNotMatch(captured[0].stdout, /sk_live_1234567890abcdef/);
  assert.match(captured[0].stdout, /\[REDACTED/);
  assert.match(getFakeState().lastExecFileContent, /subprocess\.Popen/);
  assert.match(getFakeState().lastExecFileContent, /stdin=subprocess\.DEVNULL/);

  // Per-session CU cap auto-stops session
  setFakeState({ balance: 494.0 }); // spent 6.0 >= default 5.0
  captured = [];
  await host.handleColabExec(5, { kind: 'python', code: 'print(1)', session, perSessionCap: 5, colabEnabled: true });
  assert.equal(captured[0].ok, false);
  assert.equal(captured[0].autoStopped, true);
  assert.equal(getFakeState().sessions.length, 0);
});

test('colabExec supports long runs, progress events and operation lease renewal', async () => {
  resetConfig();
  await host.handleColabStart(10, { profile: 'cpu', colabEnabled: true });
  const session = captured[0].session;
  const gate = path.join(tmpCfgRoot, 'exec-gate');
  fs.writeFileSync(gate, '');
  setFakeState({ execGate: gate });
  captured = [];
  const running = host.handleColabExec(11, {
    kind: 'python',
    code: 'import time\ntime.sleep(3600)\nprint("done")',
    session,
    colabEnabled: true,
    timeoutSec: 3600,
    stallSec: 60,
    progress: true
  });
  await waitForFakeColab(gate);
  const execCall = getFakeState().calls.filter(c => c[0] === 'exec').pop();
  assert.deepEqual(execCall.slice(-2), ['--timeout', '0'], 'unlimited run must disable CLI inactivity timeout');
  const progress = captured.filter(m => m.id === 11 && m.event === 'colabProgress');
  assert.ok(progress.length >= 1, 'progress events should stream while exec runs');
  assert.equal(progress[0].indeterminate, false);
  assert.match(progress[0].detail, /max 1h 0m/);
  assert.match(progress[0].detail, /idle-stop 1m/);
  assert.equal(captured.some(m => m.id === 11 && !m.event), false, 'no final reply before completion');

  const cfgBefore = host.loadConfig();
  const op = cfgBefore.colab.sessions[session].operation;
  assert.ok(op && op.token, 'exec must hold an operation lease');
  const beforeExpiry = op.expiresAt;
  assert.equal(host.renewColabOperation({ session, op }), true);
  const cfgAfter = host.loadConfig();
  assert.ok(cfgAfter.colab.sessions[session].operation.expiresAt > beforeExpiry, 'renewal extends the lease');
  assert.ok(cfgAfter.colab.sessions[session].lastExecAt, 'renewal refreshes activity');
  assert.equal(host.renewColabOperation({ session, op: { token: 'wrong-token' } }), false);

  fs.unlinkSync(gate);
  await running;
  const final = captured.find(m => m.id === 11 && !m.event);
  assert.ok(final, 'final reply should be sent');
  assert.equal(final.ok, true);
  assert.equal(final.exitCode, 0);
  assert.match(final.stdout, /ok-from-colab/);
  const doneEvent = captured.filter(m => m.id === 11 && m.event === 'colabProgress').pop();
  assert.equal(doneEvent.pct, 100);
  assert.equal(doneEvent.state, 'done');
});

test('colabExec stall watchdog and CU cap kill the script and auto-stop the runtime', async () => {
  resetConfig();
  await host.handleColabStart(20, { profile: 'cpu', colabEnabled: true });
  const session = captured[0].session;

  // Stall watchdog: no output for 1s kills the script and stops the runtime.
  let gate = path.join(tmpCfgRoot, 'stall-gate');
  fs.writeFileSync(gate, '');
  setFakeState({ execGate: gate });
  captured = [];
  await host.handleColabExec(21, { kind: 'python', code: 'print("x")', session, colabEnabled: true, timeoutSec: 3600, stallSec: 1 });
  const stallFinal = captured.find(m => m.id === 21 && !m.event);
  assert.ok(stallFinal);
  assert.equal(stallFinal.ok, false);
  assert.equal(stallFinal.guardBlocked, true);
  assert.equal(stallFinal.stalled, true);
  assert.equal(stallFinal.autoStopped, true);
  assert.match(stallFinal.error, /watchdog/i);
  assert.equal(getFakeState().sessions.length, 0);
  if (fs.existsSync(gate)) fs.unlinkSync(gate);

  // CU cap watchdog: start again, exceed per-session cap mid-run.
  resetConfig();
  await host.handleColabStart(30, { profile: 'cpu', colabEnabled: true, perSessionCap: 5 });
  const session2 = captured.find(m => m.id === 30 && !m.event).session;
  gate = path.join(tmpCfgRoot, 'cap-gate');
  fs.writeFileSync(gate, '');
  setFakeState({ execGate: gate, balance: 500 });
  captured = [];
  const running = host.handleColabExec(31, {
    kind: 'cmd', code: 'echo hi', session: session2, colabEnabled: true,
    perSessionCap: 5, timeoutSec: 3600, stallSec: 60, guardIntervalMs: 100
  });
  await waitForFakeColab(gate);
  setFakeState({ balance: 493 });
  await running;
  const capFinal = captured.find(m => m.id === 31 && !m.event);
  assert.ok(capFinal);
  assert.equal(capFinal.ok, false);
  assert.equal(capFinal.guardBlocked, true);
  assert.equal(capFinal.autoStopped, true);
  assert.match(capFinal.error, /CU cap/i);
  assert.equal(getFakeState().sessions.length, 0);
  if (fs.existsSync(gate)) fs.unlinkSync(gate);
});

test('Colab heartbeat metrics distinguish active training from idle hangs', () => {
  const state = { lastOutBytes: 0, lastMetrics: null, lastActivityAt: 1000, lastOutputAt: 1000, lastResource: null };
  let now = 2000;
  // Silent but busy GPU training counts as activity.
  assert.equal(host.applyColabExecHeartbeat(state, { out_bytes: 0, gpu_util: 87, gpu_mem_mb: 4200, cpu_ticks: 100 }, now), true);
  assert.equal(state.lastActivityAt, now);
  assert.equal(state.lastResource.gpuUtil, 87);
  // Heartbeat with no output, no GPU use and frozen CPU/memory does not refresh activity.
  now = 3000;
  assert.equal(host.applyColabExecHeartbeat(state, { out_bytes: 0, gpu_util: 0, gpu_mem_mb: 4200, cpu_ticks: 100 }, now), false);
  assert.equal(state.lastActivityAt, 2000);
  // Growing GPU memory or CPU ticks or output bytes counts as activity.
  now = 4000;
  assert.equal(host.applyColabExecHeartbeat(state, { out_bytes: 0, gpu_util: 0, gpu_mem_mb: 4212, cpu_ticks: 100 }, now), true);
  now = 5000;
  assert.equal(host.applyColabExecHeartbeat(state, { out_bytes: 0, gpu_util: 0, gpu_mem_mb: 4212, cpu_ticks: 140 }, now), true);
  now = 6000;
  assert.equal(host.applyColabExecHeartbeat(state, { out_bytes: 512, gpu_util: 0, gpu_mem_mb: 4212, cpu_ticks: 140 }, now), true);
  // Heartbeat lines (aligned, continuation, and inline concatenated) are stripped from user-visible output.
  const raw = 'epoch 1\n@@PFS_HB@@{"gpu_util":88,"out_bytes":120}\nepoch 2\n';
  assert.equal(host.stripExecHeartbeats(raw), 'epoch 1\nepoch 2\n');
  assert.equal(host.stripExecHeartbeats('progress 1\n@@PFS_HB@@{"gpu_util":0,"out_bytes":10,"cont":1}\ndone'), 'progress 1done');
  assert.equal(host.stripExecHeartbeats('progress 1@@PFS_HB@@{"gpu_util":0,"out_bytes":10}\ndone'), 'progress 1done');
  // Wrapper embeds a resource heartbeat, uses non-blocking os.read, and launches the user job via Popen.
  const wrapper = host.buildColabExecWrapper('python', 'print("hi")', '/tmp/pfs_job_test.py');
  assert.match(wrapper, /@@PFS_HB@@/);
  assert.match(wrapper, /nvidia-smi/);
  assert.match(wrapper, /os\.read\(fd, 65536\)/);
  assert.match(wrapper, /Popen\(\[sys\.executable, '-'\]/);
  const cmdWrapper = host.buildColabExecWrapper('cmd', 'echo hi', '/tmp/x.py');
  assert.match(cmdWrapper, /subprocess\.Popen\(CODE, shell=True/);
  assert.match(cmdWrapper, /stdin=subprocess\.DEVNULL/);
});

test('generated Python wrapper streams without 64KB buffering, preserves mid-line UTF-8 across heartbeats, counts stderr, and aligns cwd', async () => {
  const pyBin = host.resolvePythonBin();
  const workDir = fs.mkdtempSync(path.join(tmpCfgRoot, 'wrap-run-'));
  try {
    const scriptPath = path.join(workDir, 'wrap_py.py');
    const jobPath = path.join(workDir, 'job.py');
    const userCode = [
      'import os, sys, time',
      'sys.stdout.write("part1-\u65e5\u672c\u8a9e")',
      'sys.stdout.flush()',
      'sys.stderr.write("err-progress\\n")',
      'sys.stderr.flush()',
      'time.sleep(0.45)',
      'sys.stdout.write("-part2|" + os.getcwd() + "\\n")',
      'sys.stdout.flush()'
    ].join('\n');
    fs.writeFileSync(scriptPath, host.buildColabExecWrapper('python', userCode, jobPath, { hbIntervalSec: 0.15 }), 'utf8');

    const { spawn } = require('node:child_process');
    const started = Date.now();
    let firstOutMs = null;
    let stdout = '';
    let stderr = '';
    const exitCode = await new Promise((resolve, reject) => {
      const child = spawn(pyBin, [scriptPath], { cwd: workDir, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
      child.stdout.setEncoding('utf8');
      child.stderr.setEncoding('utf8');
      child.stdout.on('data', chunk => {
        if (firstOutMs === null && chunk.includes('part1-')) firstOutMs = Date.now() - started;
        stdout += chunk;
      });
      child.stderr.on('data', chunk => { stderr += chunk; });
      child.on('error', reject);
      child.on('close', code => resolve(code));
    });
    assert.equal(exitCode, 0);
    assert.ok(firstOutMs !== null && firstOutMs < 350, `expected streaming before sleep finished, got ${firstOutMs}ms`);
    assert.match(stdout, /@@PFS_HB@@/, 'wrapper should emit heartbeat lines');
    assert.match(stdout, /"cont":1/, 'mid-line heartbeat should emit continuation framing');
    const hbs = stdout.split(/\r?\n/).filter(l => l.startsWith('@@PFS_HB@@')).map(l => JSON.parse(l.slice('@@PFS_HB@@'.length)));
    assert.ok(hbs.some(h => h.out_bytes > 0), 'out_bytes should count stdout/stderr bytes promptly');
    const stripped = host.stripExecHeartbeats(stdout);
    assert.ok(stripped.startsWith('part1-\u65e5\u672c\u8a9e-part2|'), `unexpected stripped stdout: ${JSON.stringify(stripped)}`);
    assert.ok(stripped.includes(fs.realpathSync(workDir)) || stripped.includes(workDir));
    assert.equal(stderr.trim(), 'err-progress');
    assert.equal(fs.existsSync(jobPath), false, 'temporary job file must be cleaned up');

    const cmdScriptPath = path.join(workDir, 'wrap_cmd.py');
    const cmdCode = `"${pyBin}" -c "import os, sys; print(os.getcwd()); print(repr(sys.stdin.read()))"`;
    fs.writeFileSync(cmdScriptPath, host.buildColabExecWrapper('cmd', cmdCode, path.join(workDir, 'unused.py')), 'utf8');
    const cmdOut = execFileSync(pyBin, [cmdScriptPath], { cwd: workDir, encoding: 'utf8', windowsHide: true });
    const cmdClean = host.stripExecHeartbeats(cmdOut).trim().split(/\r?\n/);
    assert.ok(cmdClean[0].includes(path.basename(workDir)));
    assert.equal(cmdClean[1], "''", 'cmd stdin must be EOF (DEVNULL)');
  } finally {
    try { fs.rmSync(workDir, { recursive: true, force: true }); } catch {}
  }
});

test('host shutdown cleanup and Kill/Stop interrupt an active Colab exec and stop the runtime', async () => {
  // 1. C2: handleKill interrupts an active Colab exec and auto-stops the runtime
  resetConfig();
  await host.handleColabStart(501, { profile: 'cpu', colabEnabled: true });
  const sess1 = captured.find(m => m.id === 501 && !m.event).session;
  const gate1 = path.join(tmpCfgRoot, 'kill-exec-gate');
  fs.writeFileSync(gate1, '');
  setFakeState({ execGate: gate1, balance: 499 });
  captured = [];
  const exec1 = host.handleColabExec(502, { kind: 'python', code: 'print(1)', session: sess1, colabEnabled: true, timeoutSec: 3600, stallSec: 60 });
  await waitForFakeColab(gate1);
  host.handleKill(503, { target: 'colab' });
  const killReply = captured.find(m => m.id === 503);
  assert.equal(killReply.ok, true);
  assert.equal(killReply.killed, true);
  assert.deepEqual(killReply.killedColab, [sess1]);
  await exec1;
  const exec1Final = captured.find(m => m.id === 502 && !m.event);
  assert.equal(exec1Final.ok, true);
  assert.equal(exec1Final.killed, true);
  assert.equal(exec1Final.autoStopped, true);
  assert.equal(getFakeState().sessions.length, 0);
  if (fs.existsSync(gate1)) fs.unlinkSync(gate1);

  // 2. C2: handleColabStop interrupts an active Colab exec instead of failing with "session is busy"
  resetConfig();
  await host.handleColabStart(511, { profile: 'cpu', colabEnabled: true });
  const sess2 = captured.find(m => m.id === 511 && !m.event).session;
  const gate2 = path.join(tmpCfgRoot, 'stop-exec-gate');
  fs.writeFileSync(gate2, '');
  setFakeState({ execGate: gate2 });
  captured = [];
  const exec2 = host.handleColabExec(512, { kind: 'python', code: 'print(2)', session: sess2, colabEnabled: true, timeoutSec: 3600, stallSec: 60 });
  await waitForFakeColab(gate2);
  await host.handleColabStop(513, { session: sess2, force: true, reason: 'manual_stop' });
  const stopReply = captured.find(m => m.id === 513);
  assert.equal(stopReply.ok, true, JSON.stringify(stopReply));
  assert.deepEqual(stopReply.stopped, [sess2]);
  await exec2;
  const exec2Final = captured.find(m => m.id === 512 && !m.event);
  assert.equal(exec2Final.killed, true);
  assert.equal(getFakeState().sessions.length, 0);
  if (fs.existsSync(gate2)) fs.unlinkSync(gate2);

  // 3. C1: cleanupColabSessionsSync stops the owned runtime even while this host holds the active exec lease
  resetConfig();
  await host.handleColabStart(521, { profile: 'cpu', colabEnabled: true });
  const sess3 = captured.find(m => m.id === 521 && !m.event).session;
  const gate3 = path.join(tmpCfgRoot, 'shutdown-exec-gate');
  fs.writeFileSync(gate3, '');
  setFakeState({ execGate: gate3 });
  captured = [];
  const exec3 = host.handleColabExec(522, { kind: 'python', code: 'print(3)', session: sess3, colabEnabled: true, timeoutSec: 3600, stallSec: 60 });
  await waitForFakeColab(gate3);
  const stoppedOnExit = host.cleanupColabSessionsSync();
  assert.deepEqual(stoppedOnExit, [sess3]);
  assert.equal(getFakeState().sessions.length, 0);
  await exec3;
  if (fs.existsSync(gate3)) fs.unlinkSync(gate3);
});

test('colabExec filters heartbeats before capture, samples final CU on guard stop, and aborts on lost lease', async () => {
  // M2: ANSI-wrapped and line-aligned heartbeats do not leak into stdout capture
  resetConfig();
  await host.handleColabStart(601, { profile: 'cpu', colabEnabled: true });
  const sess = captured.find(m => m.id === 601 && !m.event).session;
  const hbSpam = Array.from({ length: 50 }, (_, i) => `\x1b[32m@@PFS_HB@@{"gpu_util":50,"out_bytes":${i * 10},"cwd":"/content/work"}\x1b[0m\n`).join('');
  setFakeState({ execOutput: `before\n${hbSpam}mid\n@@PFS_HB@@{"gpu_util":10,"cont":1}\n-end\n` });
  captured = [];
  await host.handleColabExec(602, { kind: 'python', code: 'print(1)', session: sess, colabEnabled: true });
  const r = captured.find(m => m.id === 602 && !m.event);
  assert.equal(r.ok, true);
  assert.equal(r.stdout, 'before\nmid-end\n');
  assert.doesNotMatch(r.stdout, /@@PFS_HB@@/);

  // M5: guard stop (stall) samples final CU before stopping and forgetting the session
  const gate = path.join(tmpCfgRoot, 'sample-stall-gate');
  fs.writeFileSync(gate, '');
  setFakeState({ execGate: gate, balance: 497.25 });
  captured = [];
  const running = host.handleColabExec(603, { kind: 'python', code: 'print(1)', session: sess, colabEnabled: true, stallSec: 1, timeoutSec: 60 });
  await waitForFakeColab(gate);
  setFakeState({ balance: 495.5 });
  await running;
  const stallFinal = captured.find(m => m.id === 603 && !m.event);
  assert.equal(stallFinal.ok, false);
  assert.equal(stallFinal.stalled, true);
  assert.equal(stallFinal.autoStopped, true);
  assert.equal(host.loadConfig().colab.dailyCu.spent, 4.5, 'final CU sample must be recorded before session deletion');
  if (fs.existsSync(gate)) fs.unlinkSync(gate);

  // L2: consecutive lease renewal failures abort the running exec
  resetConfig();
  await host.handleColabStart(611, { profile: 'cpu', colabEnabled: true });
  const sess2 = captured.find(m => m.id === 611 && !m.event).session;
  const gate2 = path.join(tmpCfgRoot, 'lease-loss-gate');
  fs.writeFileSync(gate2, '');
  setFakeState({ execGate: gate2 });
  captured = [];
  const running2 = host.handleColabExec(612, { kind: 'python', code: 'print(1)', session: sess2, colabEnabled: true, timeoutSec: 60, stallSec: 30, guardIntervalMs: 30 });
  await waitForFakeColab(gate2);
  const cfg = host.loadConfig();
  cfg.colab.sessions[sess2].operation.token = 'stolen-token';
  host.saveConfig(cfg);
  await running2;
  const leaseFinal = captured.find(m => m.id === 612 && !m.event);
  assert.equal(leaseFinal.ok, false);
  assert.equal(leaseFinal.guardBlocked, true);
  assert.match(leaseFinal.error, /operation lease/i);
  if (fs.existsSync(gate2)) fs.unlinkSync(gate2);
});

test('foreign colabStart wait respects caller timeout budget and emits progress instead of hanging', async () => {
  resetConfig();
  const cfg = host.loadConfig();
  const foreignPid = process.ppid > 1 ? process.ppid : process.pid + 1;
  if (foreignPid !== process.pid) {
    cfg.colab.starts['pfs-t4-20261219-120000'] = {
      pid: foreignPid,
      token: 'foreign-start',
      profile: 't4',
      expiresAt: Date.now() + 600_000
    };
    host.saveConfig(cfg);
    captured = [];
    const t0 = Date.now();
    await host.handleColabStart(701, {
      profile: 't4',
      maxProfile: 't4',
      colabEnabled: true,
      progress: true,
      foreignWaitTimeoutMs: 250
    });
    const elapsed = Date.now() - t0;
    assert.ok(elapsed < 3000, `foreign wait should bound quickly, took ${elapsed}ms`);
    const prog = captured.filter(m => m.id === 701 && m.event === 'colabProgress');
    assert.ok(prog.length >= 1 && prog[0].phase === 'waiting');
    const final = captured.find(m => m.id === 701 && !m.event);
    assert.equal(final.ok, false);
    assert.match(final.error, /Timed out waiting for another Colab start/i);
  }
});

test('buildColabSyncZip includes dirty tracked files and excludes sensitive/ignored files', () => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'pfs-colab-repo-'));
  const outZip = path.join(tmpCfgRoot, 'sync-test.zip');
  try {
    const git = args => execFileSync('git', args, { cwd: repo, encoding: 'utf8', windowsHide: true }).trim();
    git(['init', '-b', 'main']);
    git(['config', 'user.email', 't@example.com']);
    git(['config', 'user.name', 'Test']);
    fs.writeFileSync(path.join(repo, '.gitignore'), 'ignored.bin\n', 'utf8');
    fs.writeFileSync(path.join(repo, 'app.py'), 'v1\n', 'utf8');
    fs.writeFileSync(path.join(repo, '.env'), 'SECRET=1\n', 'utf8');
    fs.writeFileSync(path.join(repo, 'id_rsa'), 'PRIVATE\n', 'utf8');
    fs.writeFileSync(path.join(repo, 'ignored.bin'), 'NOPE\n', 'utf8');
    git(['add', '-f', '.gitignore', 'app.py', '.env', 'id_rsa']);
    git(['commit', '-m', 'init']);
    // Dirty tracked edit
    fs.writeFileSync(path.join(repo, 'app.py'), 'v2-dirty\n', 'utf8');

    host.buildColabSyncZip(repo, outZip);
    const list = execFileSync(host.resolvePythonBin(), [
      '-c',
      'import sys, zipfile; z=zipfile.ZipFile(sys.argv[1]); print("\\n".join(sorted(z.namelist()))); print("CONTENT=" + z.read("app.py").decode())',
      outZip
    ], { encoding: 'utf8', windowsHide: true });
    assert.match(list, /app\.py/);
    assert.match(list, /CONTENT=v2-dirty/);
    assert.doesNotMatch(list, /\.env/);
    assert.doesNotMatch(list, /id_rsa/);
    assert.doesNotMatch(list, /ignored\.bin/);
  } finally {
    try { fs.rmSync(repo, { recursive: true, force: true }); } catch {}
  }
});

test('idle reaper and shutdown cleanup stop only owned pfs- sessions', async () => {
  resetConfig();
  const oldIso = new Date(Date.now() - 30 * 60_000).toISOString();
  const cfg = host.loadConfig();
  cfg.colab.sessions = {
    'pfs-cpu-old': { profile: 'cpu', startedAt: oldIso, lastExecAt: oldIso, spentStartBalance: 500, idleMin: 20 },
    'pfs-t4-fresh': { profile: 't4', startedAt: oldIso, lastExecAt: oldIso, spentStartBalance: 500 }
  };
  host.saveConfig(cfg);
  setFakeState({
    sessions: [
      { name: 'pfs-cpu-old', accelerator: 'CPU' },
      { name: 'pfs-t4-fresh', accelerator: 'T4' },
      { name: 'foreign-session', accelerator: 'L4' }
    ]
  });

  const reaped = await host.reapIdleColabSessions();
  assert.deepEqual(reaped, ['pfs-cpu-old']);
  assert.equal(host.loadConfig().colab.sessions['pfs-t4-fresh'].idleMin, 45);
  assert.deepEqual(getFakeState().sessions.map(s => s.name).sort(), ['foreign-session', 'pfs-t4-fresh']);

  const stopped = host.cleanupColabSessionsSync();
  assert.deepEqual(stopped, ['pfs-t4-fresh']);
  assert.deepEqual(getFakeState().sessions.map(s => s.name), ['foreign-session']);
});

test('start clamps idle policy, reuse refreshes activity, and status leaves activity alone', async () => {
  resetConfig();
  await host.handleColabStart(1, { profile: 'cpu', idleMin: 1 });
  const session = captured.at(-1).session;
  assert.equal(host.loadConfig().colab.sessions[session].idleMin, 5);

  const nowMs = Date.now();
  const cfg = host.loadConfig();
  const stale = new Date(nowMs - 6 * 60_000).toISOString();
  cfg.colab.sessions[session].lastExecAt = stale;
  host.saveConfig(cfg);
  await host.handleColabStatus(2);
  assert.equal(host.loadConfig().colab.sessions[session].lastExecAt, stale);

  await host.handleColabStart(3, { profile: 'cpu', idleMin: 150 });
  assert.equal(captured.at(-1).reused, true);
  assert.equal(captured.at(-1).idleMin, 120);
  assert.ok(Date.parse(host.loadConfig().colab.sessions[session].lastExecAt) >= nowMs);
  await host.handleColabStart(4, { profile: 'cpu' });
  const meta = host.loadConfig().colab.sessions[session];
  assert.equal(meta.idleMin, 120);
  const refreshedAt = Date.parse(meta.lastExecAt);
  assert.deepEqual(await host.reapIdleColabSessions({ nowMs: refreshedAt + 120 * 60_000 }), []);
  assert.deepEqual(await host.reapIdleColabSessions({ nowMs: refreshedAt + 120 * 60_000 + 1 }), [session]);
});

test('sync refreshes activity and cannot be reaped by a second host while uploading', async () => {
  resetConfig();
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'pfs-colab-repo-'));
  const gate = path.join(tmpCfgRoot, 'sync-gate');
  const session = 'pfs-cpu-sync';
  const nowMs = Date.now();
  const stale = new Date(nowMs - 46 * 60_000).toISOString();
  const cfg = host.loadConfig();
  cfg.colab.sessions[session] = { profile: 'cpu', startedAt: stale, spentStartBalance: 500 };
  host.saveConfig(cfg);
  fs.writeFileSync(gate, '');
  setFakeState({ sessions: [{ name: session }], uploadGate: gate });
  let syncing;
  try {
    const git = args => execFileSync('git', args, { cwd: repo, windowsHide: true });
    git(['init', '-b', 'main']);
    git(['-c', 'user.email=t@example.com', '-c', 'user.name=Test', 'commit', '--allow-empty', '-m', 'init']);
    syncing = host.handleColabSync(1, { session, cwd: repo });
    await waitForFakeColab(gate);
    const otherHost = await inOtherHost(`
      const reaped = await host.reapIdleColabSessions({ nowMs: ${nowMs} });
      console.log(JSON.stringify({ reaped, shutdown: host.cleanupColabSessionsSync() }));
    `);
    assert.deepEqual(otherHost, { reaped: [], shutdown: [] });
    assert.ok(getFakeState().sessions.some(s => s.name === session));
    assert.ok(getFakeState().calls.every(([cmd]) => cmd !== 'stop'));

    fs.rmSync(gate);
    await syncing;
    assert.equal(captured.at(-1).ok, true);
    const meta = host.loadConfig().colab.sessions[session];
    assert.ok(Date.parse(meta.lastExecAt) >= nowMs);
    assert.equal(meta.operation, undefined);
    assert.deepEqual(await inOtherHost('console.log(JSON.stringify(host.cleanupColabSessionsSync()));'), []);
    assert.deepEqual(await host.reapIdleColabSessions({ nowMs: nowMs + 60_000 }), []);
  } finally {
    fs.rmSync(gate, { force: true });
    await syncing;
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('periodic usage shares its cadence and spend with exec and retries a failed CU stop', async () => {
  resetConfig();
  await host.handleColabStart(1, { profile: 'cpu', dailyCap: 3, perSessionCap: 5 });
  const session = captured.at(-1).session;
  const nowMs = Date.now();
  const usageCalls = () => getFakeState().calls.filter(([cmd]) => cmd === 'usage').length;
  setFakeState({ balance: 498.5 });
  const before = usageCalls();
  assert.deepEqual(await host.reapIdleColabSessions({ nowMs }), []);
  assert.deepEqual(await host.reapIdleColabSessions({ nowMs: nowMs + 1000 }), []);
  assert.equal(usageCalls(), before + 1);
  assert.equal(host.loadConfig().colab.dailyCu.spent, 1.5);

  setFakeState({ balance: 499 });
  await host.handleColabExec(2, { kind: 'cmd', code: 'echo hello', session });
  setFakeState({ balance: 498.5 });
  await host.reapIdleColabSessions({ nowMs: nowMs + 60_000 });
  assert.equal(host.loadConfig().colab.dailyCu.spent, 1.5);

  setFakeState({ balance: 497, failStop: true });
  assert.deepEqual(await host.reapIdleColabSessions({ nowMs: nowMs + 120_000 }), []);
  assert.equal(host.loadConfig().colab.dailyCu.spent, 3);
  assert.ok(host.loadConfig().colab.sessions[session], 'failed stop must stay tracked');

  setFakeState({ failStop: false });
  assert.deepEqual(await host.reapIdleColabSessions({ nowMs: nowMs + 180_000 }), [session]);
  assert.equal(host.loadConfig().colab.dailyCu.spent, 3);
  assert.equal(getFakeState().sessions.length, 0);
});

test('manual stop and shutdown retain failed stops and account for final attributable CU once', async () => {
  resetConfig();
  await host.handleColabStart(1, { profile: 'cpu' });
  const session = captured.at(-1).session;
  setFakeState({ balance: 498, failStop: true });
  await host.handleColabStop(2, { session });
  assert.equal(captured.at(-1).ok, false);
  assert.equal(host.loadConfig().colab.dailyCu.spent, 2);
  assert.ok(host.loadConfig().colab.sessions[session]);
  assert.deepEqual(host.cleanupColabSessionsSync(), []);
  assert.ok(host.loadConfig().colab.sessions[session]);
  assert.equal(host.loadConfig().colab.dailyCu.spent, 2);

  setFakeState({ balance: 497, failStop: false });
  await host.handleColabStop(3, { session });
  assert.equal(captured.at(-1).ok, true);
  assert.equal(host.loadConfig().colab.dailyCu.spent, 3);
  assert.deepEqual(host.loadConfig().colab.sessions, {});
});

test('failed stop removes a record only when absence is confirmed and never erases its replacement', async () => {
  resetConfig();
  await host.handleColabStart(1, { profile: 'cpu' });
  const session = captured.at(-1).session;
  setFakeState({ failStop: true });
  await host.handleColabStop(2, { all: true });
  assert.equal(captured.at(-1).ok, false);
  assert.ok(host.loadConfig().colab.sessions[session]);
  setFakeState({ sessions: [] });
  await host.handleColabStop(3, { session });
  assert.equal(captured.at(-1).ok, true);
  assert.equal(host.loadConfig().colab.sessions[session], undefined);

  await host.handleColabStart(4, { profile: 'cpu' });
  const replacementName = captured.at(-1).session;
  const gate = path.join(tmpCfgRoot, 'stop-gate');
  fs.writeFileSync(gate, '');
  setFakeState({ failStop: false, stopGate: gate });
  const stopping = host.handleColabStop(5, { session: replacementName });
  try {
    await waitForFakeColab(gate);
    const cfg = host.loadConfig();
    cfg.colab.sessions[replacementName] = { sessionId: 'replacement', profile: 'cpu' };
    host.saveConfig(cfg);
    fs.rmSync(gate);
    await stopping;
    assert.equal(host.loadConfig().colab.sessions[replacementName].sessionId, 'replacement');
  } finally {
    fs.rmSync(gate, { force: true });
    await stopping;
  }
});

test('concurrent starts reserve the default single slot before new and recover expired claims', async () => {
  resetConfig();
  const cfg = host.loadConfig();
  cfg.colab.starts['pfs-abandoned'] = { pid: process.pid, token: 'abandoned', expiresAt: Date.now() - 1 };
  host.saveConfig(cfg);
  const gate = path.join(tmpCfgRoot, 'new-gate');
  fs.writeFileSync(gate, '');
  setFakeState({ newGate: gate });
  const starting = host.handleColabStart(1, { profile: 'cpu' });
  try {
    await waitForFakeColab(gate);
    assert.equal(getFakeState().sessions.length, 0);
    assert.equal(host.loadConfig().colab.starts['pfs-abandoned'], undefined);
    const contender = await inOtherHost(`
      host.__setSendMessageForTest(msg => console.log(JSON.stringify(msg)));
      await host.handleColabStart(2, { profile: 't4' });
    `);
    assert.equal(contender.guardBlocked, true);
    assert.match(contender.error, /Max concurrent/);
    assert.equal(getFakeState().calls.filter(([cmd]) => cmd === 'new').length, 1);
    fs.rmSync(gate);
    await starting;
    assert.equal(captured.at(-1).ok, true);
    assert.deepEqual(host.loadConfig().colab.starts, {});
    assert.equal(getFakeState().sessions.length, 1);
    await host.handleColabStop(3, { session: captured.at(-1).session });
    setFakeState({ newGate: null, failNew: true });
    await host.handleColabStart(4, { profile: 't4' });
    assert.match(captured.at(-1).error, /permission denied.*gave up after 1 attempt/);
    assert.deepEqual(host.loadConfig().colab.starts, {});
    setFakeState({ failNew: false });
    await host.handleColabStart(5, { profile: 't4' });
    assert.equal(captured.at(-1).ok, true);
  } finally {
    fs.rmSync(gate, { force: true });
    await starting;
  }
});

test('exec and periodic CU accounting skip overlap and rebase before charging a sole session', async () => {
  resetConfig();
  await host.handleColabStart(1, { profile: 'cpu', maxConcurrent: 2 });
  const cpu = captured.at(-1).session;
  setFakeState({ balance: 499 });
  await host.handleColabExec(2, { session: cpu, kind: 'cmd', code: 'echo cpu' });
  assert.equal(host.loadConfig().colab.dailyCu.spent, 1);
  await host.handleColabStart(3, { profile: 't4', maxConcurrent: 2 });
  const t4 = captured.at(-1).session;
  assert.ok(t4);

  setFakeState({ balance: 493 });
  for (const session of [cpu, t4]) {
    await host.handleColabExec(4, { session, kind: 'cmd', code: 'echo overlap' });
    assert.equal(captured.at(-1).ok, true);
  }
  const nowMs = Date.now();
  assert.deepEqual(await host.reapIdleColabSessions({ nowMs }), []);
  assert.equal(host.loadConfig().colab.dailyCu.spent, 1);
  await host.handleColabStop(5, { session: t4 });
  assert.equal(captured.at(-1).ok, true);

  setFakeState({ balance: 492 });
  await host.handleColabExec(6, { session: cpu, kind: 'cmd', code: 'echo sole' });
  assert.equal(host.loadConfig().colab.dailyCu.spent, 1);
  setFakeState({ balance: 491 });
  assert.deepEqual(await host.reapIdleColabSessions({ nowMs: nowMs + 60_000 }), []);
  const colab = host.loadConfig().colab;
  assert.equal(colab.dailyCu.spent, 2);
  assert.equal(colab.sessions[cpu].sessionSpent, 2);
});

test('shared/context/replies parse Colab directives, ignore thoughts, and gate context line', () => {
  const p = loadSharedContextReplies();
  const text = [
    'COLAB_START: t4',
    'COLAB_SYNC',
    'RUN_CMD@colab: pytest -q',
    'COLAB_STOP'
  ].join('\n');
  const reqs = p.colabRequests(text);
  assert.deepEqual(Array.from(reqs, r => [r.kind, r.target, r.code]), [
    ['colab_start', 'colab', 't4'],
    ['colab_sync', 'colab', 'COLAB_SYNC'],
    ['cmd', 'colab', 'pytest -q'],
    ['colab_stop', 'colab', 'COLAB_STOP']
  ]);
  assert.equal(p.onlyRequests(text), true);

  const blk = p.execCodeBlock('RUN_CODE@colab: python\nprint(1)');
  assert.equal(blk.kind, 'code');
  assert.equal(blk.lang, 'python');
  assert.equal(blk.target, 'colab');

  // Guard relaxes delete under /content/work but still blocks drivemount
  assert.equal(p.evaluateExecGuard('cmd', 'cmd', 'rm -rf /content/work/tmp', 'colab').risk, 'normal');
  assert.equal(p.evaluateExecGuard('cmd', 'cmd', 'rm -rf /etc/foo', 'colab').risk, 'risky');
  assert.equal(p.evaluateExecGuard('cmd', 'cmd', 'ls /content/drive', 'colab').risk, 'risky');

  // Thought exclusion
  const thoughtNode = { nodeType: 1, matches: sel => sel.includes('ms-thought-chunk'), tagName: 'MS-THOUGHT-CHUNK', parentElement: null };
  const normalPre = { tagName: 'PRE', matches: () => false, closest: () => null, parentElement: null, textContent: 'RUN_CODE@colab: python\nprint(2)' };
  const thoughtPre = { tagName: 'PRE', matches: () => false, closest: () => null, parentElement: thoughtNode, textContent: 'RUN_CODE@colab: python\nprint(99)' };
  const scope = { querySelectorAll: () => [normalPre, thoughtPre] };
  const scoped = p.execRequestsFromScope(scope, 'COLAB_START: cpu');
  assert.deepEqual(Array.from(scoped, x => x.code), ['cpu', 'print(2)']);

  // Context line present only when colabEnabled: true
  const offCtx = p.buildContext({ folder: 'demo', colabEnabled: false });
  assert.doesNotMatch(offCtx, /Colab available/);
  const onCtx = p.buildContext({ folder: 'demo', colabEnabled: true, colabMaxProfile: 't4', colabIdleMin: 20 });
  assert.match(onCtx, /Colab available \(auto-start profiles: cpu, cpu-highmem, t4\): COLAB_START:.*Idle auto-stop: 20m/);

  // Result prompt format
  const resPrompt = p.buildExecResultPrompt({ kind: 'cmd', code: 'echo 1', target: 'colab', session: 'pfs-cpu-1', exitCode: 0, durationMs: 42, stdout: '1\n' });
  assert.match(resPrompt, /^EXEC_RESULT \(COLAB pfs-cpu-1 RUN_CMD: echo 1, exit code 0, 42ms\):/);
});
