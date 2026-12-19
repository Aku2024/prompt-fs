'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { execFileSync } = require('node:child_process');

// Isolate host config.json in a temp dir BEFORE requiring prompt-fs-host.cjs
const tmpCfgRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'pfs-git-cfg-'));
process.env.APPDATA = tmpCfgRoot;
process.env.XDG_CONFIG_HOME = tmpCfgRoot;

const host = require('../scripts/prompt-fs-host.cjs');

test.after(() => {
  try { fs.rmSync(tmpCfgRoot, { recursive: true, force: true }); } catch {}
});

function git(cwd, args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', windowsHide: true }).trim();
}

function makeTempRepo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pfs-git-repo-'));
  git(dir, ['init', '-b', 'main']);
  git(dir, ['config', 'core.autocrlf', 'false']);
  git(dir, ['config', 'user.email', 'test@example.com']);
  git(dir, ['config', 'user.name', 'Test User']);
  fs.writeFileSync(path.join(dir, '.gitignore'), 'ignored.log\n', 'utf8');
  fs.writeFileSync(path.join(dir, 'other-agent.txt'), 'v1\n', 'utf8');
  fs.writeFileSync(path.join(dir, 'target.py'), 'def f():\n    return 1\n', 'utf8');
  git(dir, ['add', '.gitignore', 'other-agent.txt', 'target.py']);
  git(dir, ['commit', '-m', 'initial']);
  return dir;
}

function loadContext() {
  const ctx = { globalThis: null, console };
  ctx.globalThis = ctx;
  vm.createContext(ctx);
  vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'src', 'context.js'), 'utf8'), ctx);
  return ctx.promptFs;
}

test('parsePorcelainZ and isSafeAutoApplyGitPath handle edge cases', () => {
  const files = host.parsePorcelainZ(' M other file.py\0?? new.txt\0R  dest.js\0orig.js\0');
  assert.deepEqual(files, ['other file.py', 'new.txt', 'dest.js']);

  assert.equal(host.isSafeAutoApplyGitPath('src/app.js'), true);
  assert.equal(host.isSafeAutoApplyGitPath('./research/a.py'), true);
  assert.equal(host.isSafeAutoApplyGitPath('.git/config'), false);
  assert.equal(host.isSafeAutoApplyGitPath('.github/workflows/ci.yml'), false);
  assert.equal(host.isSafeAutoApplyGitPath('../outside.py'), false);
});

test('git auto-branch preserves pre-existing uncommitted work and commits only AI-applied files', () => {
  const repo = makeTempRepo();
  const folder = 'repo-' + path.basename(repo);
  try {
    // Another agent already modified other-agent.txt and created notes.txt (uncommitted)
    fs.writeFileSync(path.join(repo, 'other-agent.txt'), 'v2-other-agent\n', 'utf8');
    fs.writeFileSync(path.join(repo, 'notes.txt'), 'scratch\n', 'utf8');

    const start = host.gitStartAutoBranch({ folder, cwd: repo });
    assert.equal(start.isRepo, true);
    assert.equal(start.isAutoBranch, true);
    assert.ok(start.branch.startsWith(host.AUTO_BRANCH_PREFIX));
    assert.equal(start.baseBranch, 'main');
    assert.ok(start.dirtyAtStart.includes('other-agent.txt'));
    assert.ok(start.dirtyAtStart.includes('notes.txt'));

    // Pre-existing uncommitted files stay intact on disk
    assert.equal(fs.readFileSync(path.join(repo, 'other-agent.txt'), 'utf8'), 'v2-other-agent\n');
    assert.equal(fs.readFileSync(path.join(repo, 'notes.txt'), 'utf8'), 'scratch\n');

    // AI applies target.py + new file ai-new.py + an ignored file ignored.log
    fs.writeFileSync(path.join(repo, 'target.py'), 'def f():\n    return 2\n', 'utf8');
    fs.writeFileSync(path.join(repo, 'ai-new.py'), 'x = 42\n', 'utf8');
    fs.writeFileSync(path.join(repo, 'ignored.log'), 'skip me\n', 'utf8');

    const commit = host.gitCommitApplied({
      folder,
      cwd: repo,
      files: ['target.py', 'ai-new.py', 'ignored.log', '.github/workflows/evil.yml'],
      message: 'prompt-fs turn 1: target.py, ai-new.py'
    });
    assert.equal(commit.committed, true);
    assert.ok(commit.shortSha);
    assert.deepEqual([...commit.files].sort(), ['ai-new.py', 'target.py']);
    assert.deepEqual(commit.skippedIgnored, ['ignored.log']);
    assert.deepEqual(commit.skippedUnsafe, ['.github/workflows/evil.yml']);

    // Other agent's uncommitted changes MUST remain uncommitted (not swallowed into AI commit)
    const afterCommitDirty = git(repo, ['status', '--porcelain=v1']);
    assert.match(afterCommitDirty, /other-agent\.txt/);
    assert.match(afterCommitDirty, /notes\.txt/);

    const commitFiles = git(repo, ['show', '--name-only', '--pretty=format:', 'HEAD']).split(/\r?\n/).filter(Boolean).sort();
    assert.deepEqual(commitFiles, ['ai-new.py', 'target.py']);

    // Merge back to main cleanly, leaving other-agent.txt and notes.txt intact
    const merged = host.gitFinishAutoBranch({ folder, cwd: repo, mode: 'merge' });
    assert.equal(merged.mode, 'merge');
    assert.equal(merged.branch, 'main');
    assert.equal(merged.isAutoBranch, false);
    assert.equal(fs.readFileSync(path.join(repo, 'target.py'), 'utf8'), 'def f():\n    return 2\n');
    assert.equal(fs.readFileSync(path.join(repo, 'other-agent.txt'), 'utf8'), 'v2-other-agent\n');
    assert.equal(fs.readFileSync(path.join(repo, 'notes.txt'), 'utf8'), 'scratch\n');

    // Auto-commit must refuse when on main
    assert.throws(() => host.gitCommitApplied({
      folder,
      cwd: repo,
      files: ['target.py'],
      message: 'should fail'
    }), /Refusing to auto-commit on non-auto branch/);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('gitFinishAutoBranch discard blocks overlapping dirty edits and preserves unrelated dirty work', () => {
  const repo = makeTempRepo();
  const folder = 'discard-' + path.basename(repo);
  try {
    fs.writeFileSync(path.join(repo, 'other-agent.txt'), 'keep-me\n', 'utf8');
    host.gitStartAutoBranch({ folder, cwd: repo });

    fs.writeFileSync(path.join(repo, 'target.py'), 'def f():\n    return 99\n', 'utf8');
    host.gitCommitApplied({ folder, cwd: repo, files: ['target.py'], message: 'ai edit' });

    // Uncommitted change overlapping target.py must block discard
    fs.writeFileSync(path.join(repo, 'target.py'), 'def f():\n    return 100\n', 'utf8');
    assert.throws(() => host.gitFinishAutoBranch({ folder, cwd: repo, mode: 'discard' }), /overlap this auto branch/i);

    // Restore target.py to branch HEAD; unrelated other-agent.txt is still dirty and must survive discard
    git(repo, ['checkout', '--', 'target.py']);
    const discarded = host.gitFinishAutoBranch({ folder, cwd: repo, mode: 'discard' });
    assert.equal(discarded.mode, 'discard');
    assert.equal(discarded.branch, 'main');
    assert.equal(fs.readFileSync(path.join(repo, 'target.py'), 'utf8'), 'def f():\n    return 1\n');
    assert.equal(fs.readFileSync(path.join(repo, 'other-agent.txt'), 'utf8'), 'keep-me\n');
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('buildContext announces dirty files once and buildAutoApplyResultPrompt formats status', () => {
  const pfs = loadContext();
  const ctx = pfs.buildContext({
    folder: 'proj',
    files: [{ path: 'a.py', content: 'x = 1\n' }],
    dirtyFiles: ['other.py', 'notes.md']
  });
  assert.match(ctx, /PRE-EXISTING UNCOMMITTED CHANGES.*other\.py, notes\.md/);

  const follow = pfs.buildContext({
    folder: 'proj',
    files: [{ path: 'a.py', content: 'x = 1\n' }],
    followUp: true,
    dirtyFiles: ['other.py']
  });
  assert.doesNotMatch(follow, /PRE-EXISTING UNCOMMITTED CHANGES/);

  const res = pfs.buildAutoApplyResultPrompt({
    branch: 'prompt-fs/auto-20261219-083000',
    commitSha: 'abc1234',
    applied: ['a.py'],
    failed: [{ path: 'b.py', reason: 'SEARCH not found' }],
    skipped: [{ path: 'c.py', reason: 'DELETE skipped during auto-apply' }],
    commitWarning: 'hook failed',
    dirtyAtStart: ['other.py']
  });
  assert.match(res, /AUTO_APPLY_RESULT \(branch: prompt-fs\/auto-20261219-083000, commit: abc1234\):/);
  assert.match(res, /APPLIED \(1\): a\.py/);
  assert.match(res, /SKIPPED \(not written\):\n- c\.py: DELETE skipped/);
  assert.match(res, /FAILED \(not written\):\n- b\.py: SEARCH not found/);
  assert.match(res, /GIT_COMMIT_WARNING: hook failed/);
  assert.match(res, /PRE-EXISTING UNCOMMITTED CHANGES.*other\.py/);
});
