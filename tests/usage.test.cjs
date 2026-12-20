'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');

const host = require('../scripts/prompt-fs-host.cjs');

test('pacificDayKey handles DST spring-forward and fall-back transitions accurately', () => {
  // Winter PST (UTC-8): 2026-03-08 07:59:59Z is 2026-03-07 23:59:59 PST
  assert.equal(host.pacificDayKey(Date.parse('2026-03-08T07:59:59Z')), '2026-03-07');
  assert.equal(host.pacificDayKey(Date.parse('2026-03-08T08:00:00Z')), '2026-03-08');
  // Spring-forward occurred at 02:00 PST -> 03:00 PDT (UTC-7): next midnight is 07:00Z
  assert.equal(host.pacificDayKey(Date.parse('2026-03-09T06:59:59Z')), '2026-03-08');
  assert.equal(host.pacificDayKey(Date.parse('2026-03-09T07:00:00Z')), '2026-03-09');
  // Fall-back occurred on 2026-11-01 at 02:00 PDT -> 01:00 PST (UTC-8):
  // 2026-11-01 06:59:59Z is still 2026-10-31 23:59:59 PDT; 07:00:00Z is 2026-11-01 00:00:00 PDT
  assert.equal(host.pacificDayKey(Date.parse('2026-11-01T06:59:59Z')), '2026-10-31');
  assert.equal(host.pacificDayKey(Date.parse('2026-11-01T07:00:00Z')), '2026-11-01');
  // Next midnight after fall-back is 2026-11-02 08:00:00Z (PST, UTC-8)
  assert.equal(host.pacificDayKey(Date.parse('2026-11-02T07:59:59Z')), '2026-11-01');
  assert.equal(host.pacificDayKey(Date.parse('2026-11-02T08:00:00Z')), '2026-11-02');
});

test('usage ledger scrubs emails/secrets, deduplicates turn pairs, isolates estimated readings, and learns caps only from quota_hit', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pfs-usage-test-'));
  try {
    // Plaintext email must never pass sanitizeUsageAccountKey
    assert.equal(host.sanitizeUsageAccountKey('user@example.com'), 'unknown');
    assert.equal(host.sanitizeUsageAccountKey('A1B2C3D4'), 'a1b2c3d4');
    assert.equal(host.sanitizeUsageAccountKey('prof:deadbeef-u1'), 'prof:deadbeef-u1');
    assert.equal(host.sanitizeUsageAccountKey('bad value with spaces'), 'unknown');

    const day = '2026-12-19';
    const dayTs = Date.parse('2026-12-19T20:00:00Z');
    const prevDay = '2026-11-30';
    const prevDayTs = Date.parse('2026-11-30T20:00:00Z');

    // Paired turn_sent + turn_end (page-sourced)
    const r1 = host.appendUsageEvent({
      kind: 'turn_sent', ts: dayTs, pacificDay: day, turnId: 't1',
      accountKey: 'a1b2c3d4', model: 'Gemini Neon', promptId: 'abc123',
      turnSeqInChat: 2, thinkingLevel: 'High', groundingOn: false,
      preReplyTokens: 100000, estUserTokens: 2000, tokenSource: 'page'
    }, { usageDir: tmpDir });
    host.appendUsageEvent({
      kind: 'turn_end', ts: dayTs + 5000, pacificDay: day, turnId: 't1',
      accountKey: 'a1b2c3d4', model: 'Gemini Neon',
      preReplyTokens: 100000, visibleOutTok: 3500, thinkingDurationMs: 12400,
      tokenSource: 'page', outcome: 'ok'
    }, { usageDir: tmpDir });

    // Verify file mode on POSIX and JSONL extension
    assert.match(path.basename(r1.filePath), /^events-2026-12\.jsonl$/);
    if (process.platform !== 'win32') {
      assert.equal(fs.statSync(r1.filePath).mode & 0o777, 0o600);
    }

    // Unpaired turn_sent (e.g. crash/abort) still counts input tokens
    host.appendUsageEvent({
      kind: 'turn_sent', ts: dayTs + 10000, pacificDay: day, turnId: 't2',
      accountKey: 'a1b2c3d4', model: 'Gemini Neon',
      preReplyTokens: 120000, tokenSource: 'page'
    }, { usageDir: tmpDir });

    // Estimated turn must stay separate and not pollute learned page caps
    host.appendUsageEvent({
      kind: 'turn_end', ts: dayTs + 15000, pacificDay: day, turnId: 't3',
      accountKey: 'a1b2c3d4', model: 'Gemini Neon',
      estUserTokens: 50000, tokenSource: 'estimated', outcome: 'error',
      errorSnippet: 'Fail for user@example.com api_key=sk-1234567890abcdef'
    }, { usageDir: tmpDir });

    // Before any quota_hit: learnedCaps must be empty (no hardcoded TIER_CAPS)
    let sum = host.summarizeUsage({ pacificDay: day, usageDir: tmpDir });
    assert.equal(sum.today.turns, 3);
    assert.equal(sum.today.pageTurns, 2);
    assert.equal(sum.today.estTurns, 1);
    assert.equal(sum.today.inputTokensPage, 220000);
    assert.equal(sum.today.visibleOutTokPage, 3500);
    assert.equal(sum.today.inputTokensEst, 50000);
    assert.equal(sum.today.errors, 1);
    assert.equal(sum.today.quotaHits, 0);
    assert.equal(sum.learnedCaps.length, 0);

    // Check redaction in persisted JSONL
    const rawJsonl = fs.readFileSync(r1.filePath, 'utf8');
    assert.doesNotMatch(rawJsonl, /user@example\.com/);
    assert.doesNotMatch(rawJsonl, /sk-1234567890abcdef/);
    assert.match(rawJsonl, /\[REDACTED_EMAIL\]/);

    // Previous month event + quota_hit should be picked up in learnedCaps without polluting today's totals
    host.appendUsageEvent({
      kind: 'turn_end', ts: prevDayTs, pacificDay: prevDay, turnId: 'p1',
      accountKey: 'a1b2c3d4', model: 'Gemini Neon',
      preReplyTokens: 900000, visibleOutTok: 4000, tokenSource: 'page', outcome: 'quota'
    }, { usageDir: tmpDir });
    host.appendUsageEvent({
      kind: 'quota_hit', ts: prevDayTs + 100, pacificDay: prevDay,
      accountKey: 'a1b2c3d4', model: 'Gemini Neon',
      preReplyTokens: 900000, preReplyCaptured: true, tokenSource: 'page', outcome: 'quota', resetMs: 3600_000,
      errorSnippet: 'Daily token quota exceeded'
    }, { usageDir: tmpDir });

    sum = host.summarizeUsage({ pacificDay: day, usageDir: tmpDir });
    assert.equal(sum.today.inputTokensPage, 220000);
    assert.equal(sum.today.quotaHits, 0);
    assert.equal(sum.learnedCaps.length, 1);
    assert.equal(sum.learnedCaps[0].minObservedPageInputTokens, 900000);
    assert.equal(sum.learnedCaps[0].hits, 1);

    // Out-of-order merge: turn_end with real captured page count beats turn_sent estimate;
    // uncaptured estimate never promotes to inputTokensPage; post-hit turns excluded from cap;
    // duplicate quota_hit deduped; RPD/TPM hit does not poison minObservedPageInputTokens.
    const day2 = '2026-12-20';
    const d2Ts = Date.parse('2026-12-20T18:00:00Z');
    host.appendUsageEvent({
      kind: 'turn_end', ts: d2Ts + 5000, pacificDay: day2, turnId: 'oo1',
      accountKey: 'deadbeef', model: 'Gemini Argon user@example.com', thinkingLevel: 'High me@x.com',
      preReplyTokens: 250000, preReplyCaptured: true, visibleOutTok: 1200, tokenSource: 'page', outcome: 'ok'
    }, { usageDir: tmpDir });
    host.appendUsageEvent({
      kind: 'turn_sent', ts: d2Ts, pacificDay: day2, turnId: 'oo1',
      accountKey: 'deadbeef', model: 'Gemini Argon',
      preReplyTokens: 240000, preReplyCaptured: false, estUserTokens: 9999, tokenSource: 'estimated'
    }, { usageDir: tmpDir });
    // Duplicate quota_hit at d2Ts+6000 (should observe 250000, NOT post-hit 400000 turn below)
    host.appendUsageEvent({
      kind: 'quota_hit', ts: d2Ts + 6000, pacificDay: day2, turnId: 'oo1',
      accountKey: 'deadbeef', model: 'Gemini Argon', tokenSource: 'page', preReplyTokens: 250000, preReplyCaptured: true,
      errorSnippet: 'Daily token quota exceeded'
    }, { usageDir: tmpDir });
    host.appendUsageEvent({
      kind: 'quota_hit', ts: d2Ts + 6100, pacificDay: day2, turnId: 'oo1',
      accountKey: 'deadbeef', model: 'Gemini Argon', tokenSource: 'page', preReplyTokens: 250000, preReplyCaptured: true,
      errorSnippet: 'Daily token quota exceeded'
    }, { usageDir: tmpDir });
    // Post-hit turn on same day must NOT inflate earlier quota_hit cap
    host.appendUsageEvent({
      kind: 'turn_end', ts: d2Ts + 60_000, pacificDay: day2, turnId: 'post1',
      accountKey: 'deadbeef', model: 'Gemini Argon',
      preReplyTokens: 400000, preReplyCaptured: true, visibleOutTok: 500, tokenSource: 'page', outcome: 'ok'
    }, { usageDir: tmpDir });
    // RPD/429 and unknown (empty errorSnippet) hits at tiny token counts must NOT poison minObservedPageInputTokens
    host.appendUsageEvent({
      kind: 'quota_hit', ts: d2Ts + 1000, pacificDay: day2, turnId: 'rpd1',
      accountKey: 'deadbeef', model: 'Gemini Argon', tokenSource: 'page',
      preReplyTokens: 5000, preReplyCaptured: true, errorSnippet: '429 Too Many Requests (requests/day)'
    }, { usageDir: tmpDir });
    host.appendUsageEvent({
      kind: 'quota_hit', ts: d2Ts + 1500, pacificDay: day2, turnId: 'unk1',
      accountKey: 'deadbeef', model: 'Gemini Argon', tokenSource: 'page',
      preReplyTokens: 3000, preReplyCaptured: true, errorSnippet: ''
    }, { usageDir: tmpDir });
    // Out-of-order accountKey upgrade: DOM hash wins over prof: fallback regardless of arrival order
    host.appendUsageEvent({
      kind: 'turn_end', ts: d2Ts + 9000, pacificDay: day2, turnId: 'acc1',
      accountKey: 'cafebabe', model: 'Gemini Argon',
      preReplyTokens: 10000, preReplyCaptured: true, visibleOutTok: 100, tokenSource: 'page', outcome: 'ok'
    }, { usageDir: tmpDir });
    host.appendUsageEvent({
      kind: 'turn_sent', ts: d2Ts + 8000, pacificDay: day2, turnId: 'acc1',
      accountKey: 'prof:11112222', model: 'Gemini Argon',
      preReplyTokens: null, preReplyCaptured: false, tokenSource: 'estimated'
    }, { usageDir: tmpDir });
    // Invalid calendar day is normalized to valid Pacific day
    const badDay = host.sanitizeUsageEvent({ kind: 'turn_sent', ts: d2Ts, pacificDay: '2026-99-99', accountKey: 'deadbeef' });
    assert.equal(badDay.pacificDay, '2026-12-20');
    // Secret OAuth / JWT tokens scrubbed from errorSnippet
    const secEv = host.sanitizeUsageEvent({
      kind: 'quota_hit', ts: d2Ts, accountKey: 'deadbeef',
      errorSnippet: 'token ya29.abcDEF123456 https://x?key=AIzaSy1234567890'
    });
    assert.doesNotMatch(secEv.errorSnippet, /ya29\.abcDEF123456|AIzaSy1234567890/);

    const sum2 = host.summarizeUsage({ pacificDay: day2, usageDir: tmpDir });
    assert.equal(sum2.today.inputTokensPage, 660000);
    assert.equal(sum2.today.quotaHits, 3); // oo1 (deduped) + rpd1 + unk1
    const argonCap = sum2.learnedCaps.find(c => c.accountKey === 'deadbeef');
    assert.equal(argonCap.minObservedPageInputTokens, 250000);
    assert.equal(argonCap.rpdHits, 1);
    assert.equal(argonCap.unknownHits, 1);
    assert.ok(sum2.buckets.some(b => b.accountKey === 'cafebabe'), 'DOM hash must beat prof: fallback');
    assert.ok(!sum2.buckets.some(b => b.accountKey === 'prof:11112222'));
    assert.doesNotMatch(fs.readFileSync(path.join(tmpDir, 'events-2026-12.jsonl'), 'utf8'), /user@example\.com|me@x\.com/);

    // Invalid accountKey filter returns empty instead of silently matching 'unknown'
    assert.equal(host.summarizeUsage({ pacificDay: day2, accountKey: 'bad email@x.com', usageDir: tmpDir }).today.turns, 0);

    // Explicit older pacificDay still loads its month file even when >3 newer months exist
    host.appendUsageEvent({
      kind: 'turn_end', ts: Date.parse('2026-06-15T18:00:00Z'), pacificDay: '2026-06-15', turnId: 'old1',
      accountKey: 'cafebabe', model: 'Gemini Argon', preReplyTokens: 7777, preReplyCaptured: true, tokenSource: 'page', outcome: 'ok'
    }, { usageDir: tmpDir });
    for (const ym of ['2026-09', '2026-10', '2026-11']) {
      host.appendUsageEvent({ kind: 'turn_sent', ts: Date.parse(`${ym}-10T18:00:00Z`), pacificDay: `${ym}-10`, accountKey: 'cafebabe' }, { usageDir: tmpDir });
    }
    const sumOld = host.summarizeUsage({ pacificDay: '2026-06-15', maxFiles: 3, usageDir: tmpDir });
    assert.equal(sumOld.today.inputTokensPage, 7777);

    // Real AI Studio QUOTA_ERR_RE strings classify as token_cap (including plural "tokens"),
    // and quota_hit with prof: reconciles to merged turn's DOM hash.
    const day3 = '2026-12-21';
    const d3Ts = Date.parse('2026-12-21T18:00:00Z');
    host.appendUsageEvent({
      kind: 'turn_end', ts: d3Ts, pacificDay: day3, turnId: 'realq1',
      accountKey: 'abcdef01', model: 'Gemini Neon', preReplyTokens: 310000, preReplyCaptured: true, tokenSource: 'page', outcome: 'quota'
    }, { usageDir: tmpDir });
    host.appendUsageEvent({
      kind: 'quota_hit', ts: d3Ts + 100, pacificDay: day3, turnId: 'realq1',
      accountKey: 'prof:99998888', model: 'Gemini Neon', preReplyTokens: 310000, preReplyCaptured: true, tokenSource: 'page',
      errorSnippet: "You've reached your daily limit. Try again tomorrow."
    }, { usageDir: tmpDir });
    const qSum = host.summarizeUsage({ pacificDay: day3, accountKey: 'abcdef01', usageDir: tmpDir });
    assert.equal(qSum.learnedCaps.length, 1);
    assert.equal(qSum.learnedCaps[0].accountKey, 'abcdef01');
    assert.equal(qSum.learnedCaps[0].minObservedPageInputTokens, 310000);
    // learnedCaps honors accountKey filter (excludes other accounts)
    const filteredOther = host.summarizeUsage({ pacificDay: day3, accountKey: 'deadbeef', usageDir: tmpDir });
    assert.equal(filteredOther.learnedCaps.every(c => c.accountKey === 'deadbeef'), true);
    // Plural "tokens" error string also classifies as token_cap
    assert.equal(host.sanitizeUsageEvent({
      kind: 'quota_hit', ts: d3Ts, accountKey: 'abcdef01', errorSnippet: 'Daily tokens limit exceeded'
    }).quotaKind, 'token_cap');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('agent hashes account aria-label with SHA-256, never exposes email, and reads usageMeta synchronously', async () => {
  const email = 'private.tester@example.com';
  const expectedHash = crypto.createHash('sha256').update(email).digest('hex').slice(0, 8);
  const el = (tag, attrs = {}, text = '') => ({
    tagName: tag.toUpperCase(),
    textContent: text,
    innerText: text,
    style: {},
    disabled: false,
    isConnected: true,
    children: [],
    getAttribute: k => (k in attrs ? attrs[k] : null),
    hasAttribute: k => k in attrs,
    matches: () => false,
    closest: () => null,
    getBoundingClientRect: () => ({ width: 20, height: 20, top: 0, left: 0, right: 20, bottom: 20 }),
    querySelector: () => null,
    querySelectorAll: () => []
  });
  const accBtn = el('button', { 'aria-label': `Google Account: Tester (${email})` });
  const levelSel = el('mat-select', { 'aria-label': 'Thinking level' }, 'High');
  const groundSwitch = el('button', { role: 'switch', 'aria-label': 'Grounding with Google Search', 'aria-checked': 'true' });
  const userTurn = el('ms-chat-turn', { 'data-turn-role': 'User' }, 'Hello');
  const modelTurn = el('ms-chat-turn', { 'data-turn-role': 'Model' }, 'Thought for 4.2s\nAnswer');
  modelTurn.querySelectorAll = sel => /thought/i.test(sel) ? [el('div', {}, 'Thought for 4.2s')] : [];
  let listener;
  const doc = {
    hidden: false,
    body: el('body'),
    documentElement: el('html'),
    querySelector: sel => {
      if (/thinking/i.test(sel)) return levelSel;
      if (/grounding/i.test(sel)) return groundSwitch;
      return null;
    },
    querySelectorAll: sel => {
      if (sel.includes('aria-label*="@"') || sel.includes('Google Account')) return [accBtn];
      // Simulate nested .user-prompt-container inside ms-chat-turn[data-turn-role="User"]
      if (sel === 'ms-chat-turn[data-turn-role="User"]') return [userTurn];
      if (sel === 'ms-chat-turn .user-prompt-container') return [el('div', {}, 'Hello')];
      if (sel === 'ms-chat-turn') return [userTurn, modelTurn];
      return [];
    }
  };
  const ctx = {
    document: doc,
    window: { location: { hostname: 'aistudio.google.com', pathname: '/prompts/1abcDEF234', search: '' }, getSelection: () => null },
    location: { hostname: 'aistudio.google.com', pathname: '/prompts/1abcDEF234', search: '' },
    chrome: { runtime: { id: 'test-ext', onMessage: { addListener: fn => { listener = fn; } } } },
    crypto: globalThis.crypto,
    TextEncoder: globalThis.TextEncoder,
    getComputedStyle: () => ({ display: 'block', visibility: 'visible', opacity: '1', color: 'rgb(0,0,0)' }),
    setTimeout, clearTimeout, setInterval, clearInterval, console, Date, Math, JSON, Number, String, Boolean, Array, Object, Set, Map, RegExp, Promise, WeakMap, Error
  };
  ctx.promptFs = {};
  for (const name of ['sites.js', 'shared.js', 'context.js', 'replies.js', 'agent.js']) {
    const code = fs.readFileSync(path.join(__dirname, '..', 'src', name), 'utf8');
    vm.runInNewContext(code, ctx, { filename: name });
  }
  const send = msg => new Promise(resolve => {
    listener({ to: 'prompt-fs-agent', ...msg }, { id: 'test-ext' }, resolve);
  });

  const accRes = await send({ type: 'getAccountKey' });
  assert.equal(accRes.ok, true, JSON.stringify(accRes));
  assert.equal(accRes.accountKey, expectedHash);
  assert.equal(accRes.accountSource, 'dom_hash');
  assert.doesNotMatch(JSON.stringify(accRes), /private\.tester@example\.com/);

  const st = await send({ type: 'status', inventoryPaths: [] });
  assert.equal(st.usageMeta.accountKey, expectedHash);
  assert.equal(st.usageMeta.promptId, '1abcDEF234');
  assert.equal(st.usageMeta.turnSeqInChat, 1);
  assert.equal(st.usageMeta.thinkingLevel, 'High');
  assert.equal(st.usageMeta.groundingOn, true);
  assert.doesNotMatch(JSON.stringify(st.usageMeta), /private\.tester@example\.com/);

  // Switching accounts must immediately clear the previous hash (never leak A's hash for B)
  const email2 = 'second.account@example.com';
  const expectedHash2 = crypto.createHash('sha256').update(email2).digest('hex').slice(0, 8);
  accBtn.getAttribute = k => (k === 'aria-label' ? `Google Account: Two (${email2})` : null);
  const stSwitch = await send({ type: 'status', inventoryPaths: [] });
  assert.notEqual(stSwitch.usageMeta.accountKey, expectedHash);
  const accRes2 = await send({ type: 'getAccountKey' });
  assert.equal(accRes2.accountKey, expectedHash2);
});
