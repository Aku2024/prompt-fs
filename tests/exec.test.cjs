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

function loadPromptFs() {
  const ctx = vm.createContext({
    TextEncoder, TextDecoder, console, URL, Map, Set, Math, Number, String, Array, Object, JSON, RegExp, Error,
    globalThis: null
  });
  ctx.globalThis = ctx;
  for (const rel of ['src/shared.js', 'src/edits.js', 'src/context.js', 'src/replies.js']) {
    vm.runInContext(fs.readFileSync(path.join(root, rel), 'utf8'), ctx, { filename: rel });
  }
  return ctx.promptFs;
}

test('RUN_CMD and RUN_CODE parsing handles valid directives, dedupes, and ignores invalid langs', () => {
  const pfs = loadPromptFs();
  const cmds = pfs.cmdRequests([
    'Please check tests:',
    '- RUN_CMD: `npm test`',
    'RUN_CMD: npm test',
    'RUN_CMD: python -m pytest -q'
  ].join('\n'));
  assert.equal(cmds.length, 2);
  assert.equal(cmds[0].code, 'npm test');
  assert.equal(cmds[1].code, 'python -m pytest -q');
  assert.equal(pfs.onlyRequests('RUN_CMD: node --test'), true);

  const jsBlock = pfs.execCodeBlock('// RUN_CODE: js\nconsole.log(2 + 2);');
  assert.equal(jsBlock.kind, 'code');
  assert.equal(jsBlock.lang, 'js');
  assert.equal(jsBlock.code, 'console.log(2 + 2);');

  const pyBlock = pfs.execCodeBlock('# RUN_CODE: py\nprint("ok")');
  assert.equal(pyBlock.lang, 'python');
  assert.equal(pyBlock.code, 'print("ok")');

  assert.equal(pfs.execCodeBlock('RUN_CODE: ruby\nputs 1'), null);
  assert.equal(pfs.execCodeBlock('RUN_CODE: js\n   '), null);
});

test('buildContext only advertises RUN_CMD / RUN_CODE when execEnabled is true', () => {
  const pfs = loadPromptFs();
  const off = pfs.buildContext({ folder: 'demo', files: [{ path: 'a.js', content: '1' }] });
  assert.doesNotMatch(off, /RUN_CMD:/);
  assert.doesNotMatch(off, /RUN_CODE:/);

  const on = pfs.buildContext({ folder: 'demo', files: [{ path: 'a.js', content: '1' }], execEnabled: true });
  assert.match(on, /RUN_CMD:/);
  assert.match(on, /RUN_CODE:/);

  const out = pfs.buildExecResultPrompt({
    kind: 'cmd', lang: 'cmd', code: 'npm test', exitCode: 1, durationMs: 420,
    stdout: 'line1', stderr: 'boom', truncated: true
  });
  assert.match(out, /EXEC_RESULT \(RUN_CMD: npm test, exit code 1, 420ms\)/);
  assert.match(out, /STDOUT:\n```\nline1\n```/);
  assert.match(out, /STDERR:\n```\nboom\n```/);
  assert.match(out, /truncated/i);
});

test('prompt-fs-host helpers strip ANSI, truncate, validate dirs, and build safe command specs', { skip: !host && 'scripts/prompt-fs-host.cjs not included in packaged extension ZIP' }, () => {
  assert.equal(host.stripAnsi('\x1B[32mPASS\x1B[0m'), 'PASS');
  const trunc = host.truncateMiddle('A'.repeat(2000), 400);
  assert.equal(trunc.truncated, true);
  assert.match(trunc.text, /truncated/);

  const env = host.buildExecEnv();
  assert.equal(env.CI, 'true');
  assert.equal(env.GIT_TERMINAL_PROMPT, '0');
  assert.equal(env.PYTHONUTF8, '1');

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pfs-host-test-'));
  try {
    assert.equal(host.validateDirectory(tmp), path.resolve(tmp));
    assert.throws(() => host.validateDirectory('relative/path'));
    const jsSpec = host.resolveCommandSpec({ kind: 'code', lang: 'js', code: 'console.log(42)' }, tmp);
    assert.equal(jsSpec.cmd, process.execPath);
    assert.ok(fs.existsSync(jsSpec.args[0]));
    const cmdSpec = host.resolveCommandSpec({ kind: 'cmd', command: 'echo hi' }, tmp);
    assert.ok(cmdSpec.args.includes('echo hi'));
    assert.throws(() => host.resolveCommandSpec({ kind: 'code', lang: 'brainfuck', code: '+++' }, tmp));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('execRequestsFromScope skips thought chunks and deduplicates nested pre inside ms-code-block', () => {
  const pfs = loadPromptFs();
  const makeEl = (tag, { text = '', matches = [], parent = null, children = [] } = {}) => {
    const el = {
      nodeType: 1, tagName: tag, innerText: text, textContent: text, parentElement: parent, childNodes: children, children,
      hidden: false,
      getAttribute: () => null,
      matches: sel => matches.some(m => sel.includes(m)),
      closest: sel => {
        let cur = el.parentElement;
        while (cur) { if (cur.matches(sel)) return cur; cur = cur.parentElement; }
        return null;
      },
      querySelector: () => null
    };
    for (const c of children) c.parentElement = el;
    return el;
  };
  const innerPre = makeEl('PRE', { text: 'RUN_CODE: js\nconsole.log(1)', matches: ['pre'] });
  const outerBlock = makeEl('MS-CODE-BLOCK', { text: 'RUN_CODE: js\nconsole.log(1)', matches: ['ms-code-block'], children: [innerPre] });
  const thoughtPre = makeEl('PRE', { text: 'RUN_CODE: js\nconsole.log(999)', matches: ['pre'] });
  const thought = makeEl('MS-THOUGHT-CHUNK', { text: 'RUN_CODE: js\nconsole.log(999)', matches: ['ms-thought-chunk'], children: [thoughtPre] });
  const scope = {
    querySelectorAll: () => [thoughtPre, outerBlock, innerPre],
    matches: () => false
  };
  const res = pfs.execRequestsFromScope(scope, 'RUN_CMD: node --version');
  assert.equal(res.length, 2);
  assert.equal(res[0].kind, 'cmd');
  assert.equal(res[1].kind, 'code');
  assert.equal(res[1].code, 'console.log(1)');
});
