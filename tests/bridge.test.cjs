// Regression checks use the real UI handlers with an in-memory DOM and filesystem.
// No user folders are opened or changed by these tests.
'use strict';
const fs = require('node:fs');
const vm = require('node:vm');
const assert = require('node:assert/strict');
const path = require('node:path');
// Load the side panel's scripts in the order sidepanel.html lists them. The
// IndexedDB store is replaced by an in-memory one passed to each harness.
const html = fs.readFileSync(path.join(__dirname, '..', 'sidepanel.html'), 'utf8');
const PANEL_FILES = [...html.matchAll(/<script src="([^"]+)"/g)].map(m => m[1]).filter(file => file !== 'src/store.js');
const script = PANEL_FILES.map(file => fs.readFileSync(path.join(__dirname, '..', file), 'utf8')).join('\n');
// The chat-tab helper runs in the same fake page; panel messages reach it directly.
const AGENT_FILES = ['src/shared.js', 'src/edits.js', 'src/replies.js', 'src/agent.js'];
const agentScript = AGENT_FILES.map(file => fs.readFileSync(path.join(__dirname, '..', file), 'utf8')).join('\n');
// Like IndexedDB, the store keeps a copy taken at write time, so later in-memory
// changes never leak into what was saved. Folder handles are kept as they are,
// the way IndexedDB stores FileSystemHandles.
const snapshot = value => value instanceof Directory || value === null || typeof value !== 'object' ? value
  : Array.isArray(value) ? value.map(snapshot) : Object.fromEntries(Object.entries(value).map(([k, v]) => [k, snapshot(v)]));
const memoryStore = () => { const data = new Map(); return { data, get: async key => snapshot(data.get(key)), set: async (key, value) => { data.set(key, snapshot(value)); }, delete: async key => { data.delete(key); } }; };

class Element {
  constructor(tag = 'div', doc) {
    this.tagName = tag.toUpperCase(); this.doc = doc; this.children = [];
    this.nodeType = tag === '#text' ? 3 : 1;
    this.parentNode = null; this.attributes = {}; this.style = {};
    this.value = ''; this.disabled = false; this.checked = false; this._text = '';
    this.listeners = {};
  }
  setAttribute(k, v) { this.attributes[k] = String(v); if (k === 'id') this.id = String(v); if (k === 'type') this.type = String(v); }
  getAttribute(k) { return this.attributes[k] ?? null; }
  removeAttribute(k) { delete this.attributes[k]; }
  append(...children) { for (let child of children) { if (child == null) continue; if (typeof child === 'string') child = this.doc.createTextNode(child); child.parentNode = this; this.children.push(child); } }
  appendChild(c) { this.append(c); return c; }
  replaceChildren(...children) { this.children.forEach(c => c.parentNode = null); this.children = []; this._text = ''; this.append(...children); }
  remove() { if (this.parentNode) this.parentNode.children = this.parentNode.children.filter(c => c !== this); this.parentNode = null; this.removed = true; }
  attachShadow() { this.shadowRoot = new Element('shadow-root', this.doc); this.shadowRoot.host = this; return this.shadowRoot; }
  set textContent(v) { this._text = String(v ?? ''); this.children = []; }
  get textContent() { return this._text + this.children.map(c => c.textContent).join(''); }
  get parentElement() { return this.parentNode; }
  set innerHTML(value) {
    this.replaceChildren();
    // Support legacy template-based UI creation; final UI uses element APIs.
    for (const m of value.matchAll(/<(\w+)[^>]*\bid="([^"]+)"[^>]*>/g)) { const e = this.doc.createElement(m[1]); e.id = m[2]; this.append(e); }
  }
  getElementById(id) { return this.walk().find(e => e.id === id) || null; }
  walk() { return this.children.flatMap(c => [c, ...c.walk()]); }
  matches(selector) {
    selector = selector.trim();
    if (selector.includes(',')) return selector.split(',').some(s => this.matches(s));
    if (selector === 'pre code') return this.tagName === 'CODE' && this.parentNode?.tagName === 'PRE';
    if (selector.startsWith('#')) return this.id === selector.slice(1);
    // Simple selectors: tag, .class and [attr], [attr=v], [attr^=v], [attr$=v], combined.
    const simple = selector.match(/^([a-z][\w-]*)?((?:\.[\w-]+|\[[\w-]+(?:[\^$*]?=(?:"[^"]*"|[\w-]+))?\])*)$/i);
    if (!simple || this.nodeType !== 1) return false;
    if (simple[1] && this.tagName.toLowerCase() !== simple[1].toLowerCase()) return false;
    const classes = String(this.className ?? this.attributes.class ?? '').split(/\s+/);
    for (const [, cls, name, op, value] of simple[2].matchAll(/\.([\w-]+)|\[([\w-]+)(?:([\^$*]?=)"?([^"\]]*)"?)?\]/g)) {
      if (cls) { if (!classes.includes(cls)) return false; continue; }
      const actual = name === 'type' ? this.type ?? this.attributes.type : this.attributes[name];
      if (actual == null) return false;
      if (op === '=' && actual !== value || op === '^=' && !actual.startsWith(value) || op === '$=' && !actual.endsWith(value) || op === '*=' && !actual.includes(value)) return false;
    }
    return true;
  }
  compareDocumentPosition(other) {
    let top = this; while (top.parentNode) top = top.parentNode;
    const order = [top, ...top.walk()];
    return order.indexOf(other) > order.indexOf(this) ? 4 : 2;
  }
  getClientRects() { return this.hidden ? [] : [{}]; }
  get previousElementSibling() { const list = this.parentNode?.children.filter(c => c.nodeType === 1) || []; return list[list.indexOf(this) - 1] || null; }
  querySelectorAll(selector) { const selectors = selector.split(','); return this.walk().filter(e => selectors.some(s => e.matches(s))); }
  querySelector(selector) { return this.querySelectorAll(selector)[0] || null; }
  closest(selector) { let e = this; while (e) { if (e.matches(selector)) return e; e = e.parentNode; } return null; }
  contains(other) { return other === this || this.walk().includes(other); }
  addEventListener(type, fn) { (this.listeners[type] ??= []).push(fn); }
  removeEventListener(type, fn) { this.listeners[type] = (this.listeners[type] || []).filter(f => f !== fn); }
  dispatchEvent(event) { event.target ??= this; for (const f of this.listeners[event.type] || []) f(event); this['on' + event.type]?.(event); return true; }
  click() { this.doc.clicked.push(this); return this.onclick?.({ target: this, preventDefault() {}, stopPropagation() {} }); }
  focus() { this.doc.activeElement = this; }
  scrollIntoView() {}
  setPointerCapture() {}
  getBoundingClientRect() { return { left: 24, top: 24, width: 740, height: 600, right: 764, bottom: 624 }; }
}
function missing(path) { const e = new Error('Not found: ' + path); e.name = 'NotFoundError'; return e; }
class Directory {
  constructor(name, initial = {}, shared, prefix = '') {
    this.kind = 'directory'; this.name = name; this.prefix = prefix;
    this.shared = shared || { files: new Map(Object.entries(initial)), directories: new Set(['']), writeCount: new Map(), failures: null, beforeClose: null };
    for (const path of this.shared.files.keys()) {
      const parts = path.split('/'); while (parts.length > 1) { parts.pop(); this.shared.directories.add(parts.join('/') + '/'); }
    }
  }
  async requestPermission() { this.shared.permission = 'granted'; return 'granted'; }
  async queryPermission() { return this.shared.permission || 'granted'; }
  async isSameEntry(other) { return other.shared === this.shared && other.prefix === this.prefix; }
  async getDirectoryHandle(name, { create = false } = {}) {
    const prefix = this.prefix + name + '/';
    if (!this.shared.directories.has(prefix)) { if (!create) throw missing(prefix); this.shared.directories.add(prefix); }
    return new Directory(name, {}, this.shared, prefix);
  }
  async getFileHandle(name, { create = false } = {}) {
    const path = this.prefix + name, shared = this.shared;
    if (!shared.files.has(path)) { if (!create) throw missing(path); shared.files.set(path, ''); }
    return {
      kind: 'file', name,
      async getFile() { const contents = shared.files.get(path); if (contents == null) throw missing(path); return { size: Buffer.byteLength(contents), text: async () => contents, arrayBuffer: async () => new TextEncoder().encode(contents).buffer }; },
      async createWritable() {
        let contents = shared.files.get(path);
        return {
          async write(value) { contents = value; },
          async close() {
            const count = (shared.writeCount.get(path) || 0) + 1; shared.writeCount.set(path, count);
            await shared.beforeClose?.(path, count);
            if (shared.failures?.(path, count)) throw Error('Simulated write failure: ' + path);
            shared.files.set(path, contents);
          },
          async abort() {}
        };
      }
    };
  }
  async removeEntry(name) { const path = this.prefix + name; if (!this.shared.files.has(path)) throw missing(path); this.shared.files.delete(path); }
  async *entries() {
    const yielded = new Set();
    for (const path of this.shared.files.keys()) {
      if (!path.startsWith(this.prefix)) continue;
      const name = path.slice(this.prefix.length).split('/')[0]; if (yielded.has(name)) continue; yielded.add(name);
      yield [name, path.slice(this.prefix.length).includes('/') ? await this.getDirectoryHandle(name) : await this.getFileHandle(name)];
    }
  }
}
function harness({ store = memoryStore() } = {}) {
  const doc = { clicked: [], queries: [], activeElement: null, documentElement: { clientWidth: 1440 }, createElement(tag) { return new Element(tag, doc); }, createTextNode(t) { const e = new Element('#text', doc); e.textContent = t; return e; } };
  doc.body = new Element('body', doc); doc.getElementById = id => doc.body.getElementById(id);
  doc.querySelectorAll = selector => { doc.queries.push(selector); return doc.body.querySelectorAll(selector); };
  doc.querySelector = selector => doc.querySelectorAll(selector)[0] || null;
  doc.createRange = () => ({ node: null, selectNodeContents(node) { this.node = node; } });
  const blobs = [], clipboards = [], pickers = [];
  const window = { innerHeight: 900, addEventListener() {}, removeEventListener() {}, getSelection: () => ({ toString: () => '' }), showDirectoryPicker: async () => { if (!pickers.length) throw Error('No test picker result'); return pickers.shift(); } };
  let agentListener = null;
  const chrome = {
    runtime: { id: 'test', onMessage: { addListener(fn) { agentListener = fn; } } },
    tabs: { query: async () => [{ id: 1, url: 'https://chatgpt.com/' }], get: async () => ({ id: 1, url: 'https://chatgpt.com/' }),
      sendMessage: (tabId, msg) => new Promise((resolve, reject) => { if (!agentListener) return reject(Error('No receiver')); agentListener(msg, { id: 'test' }, resolve); }) },
    scripting: { executeScript: async () => [] }, permissions: { contains: async () => true, request: async () => true }
  };
  const context = {
    chrome, location: { search: '' }, promptFs: { store }, URLSearchParams,
    document: doc, window, console, TextEncoder, TextDecoder, Blob, Map, Set, Date, JSON, AbortController,
    URL: class extends URL { static createObjectURL(blob) { blobs.push(blob); return 'blob:test'; } static revokeObjectURL() {} },
    ResizeObserver: class { observe() {} disconnect() {} },
    navigator: { clipboard: { async writeText(value) { clipboards.push(value); } } },
    confirm: () => true, alert() {}, setTimeout() {}, clearTimeout() {},
    requestAnimationFrame(fn) { fn(); }, Event: class { constructor(type, attrs) { this.type = type; Object.assign(this, attrs); } }
  };
  vm.createContext(context);
  const instrumented = script.replace(/\}\)\(\);\s*$/, 'globalThis.__test = { parse, lineDiff };})();');
  vm.runInContext(instrumented, context);
  chrome.scripting.executeScript = async () => { vm.runInContext(agentScript, context); return []; };
  const root = doc;
  const get = id => { const e = root.getElementById(id); assert.ok(e, 'Missing control #' + id); return e; };
  const click = async id => { await get(id).click(); };
  const status = () => get('status').textContent;
  const link = async dir => { pickers.push(dir); await click('link'); };
  const preview = async files => { get('source').value = JSON.stringify({ version: 1, files }); get('source').oninput?.(); await click('preview'); for (const box of get('changes').querySelectorAll('input')) if (!box.disabled) box.checked = true; };
  const settle = () => new Promise(resolve => setImmediate(resolve));
  return { doc, root, context, store, blobs, clipboards, pickers, get, click, status, link, preview, settle, parse: context.__test.parse, lineDiff: context.__test.lineDiff };
}

const tests = [];
const test = (name, fn) => tests.push({ name, fn });

test('parser preserves hyphens/spaces and rejects duplicate, unsafe and ancestor paths', () => {
  const h = harness();
  assert.equal(h.parse('```js\n// FILE: src/my-file.js\nhello\n```')[0].path, 'src/my-file.js');
  assert.equal(h.parse('```html\n<!-- FILE: my page.html -->\nhello\n```')[0].path, 'my page.html');
  for (const path of ['../x', '/x', 'C:/x', 'a\\b', 'a//b', '.git/config', 'CON.txt', 'a/../b', 'a.', '.env', 'secret.key']) {
    assert.throws(() => h.parse(JSON.stringify({ version: 1, files: [{ path, content: 'x' }] })), undefined, path);
  }
  assert.throws(() => h.parse(JSON.stringify({ version: 1, files: [{ path: 'a', content: '' }, { path: 'A', content: '' }] })));
  assert.throws(() => h.parse(JSON.stringify({ version: 1, files: [{ path: 'a', content: '' }, { path: 'a/b', content: '' }] })));
  assert.throws(() => h.parse(JSON.stringify({ version: 1, files: [{ path: 'a', content: '' }, { path: 'a-b', content: '' }, { path: 'a/b', content: '' }] })));
  assert.throws(() => h.parse('```js\n// FILE: x.js\nhello'));
});

test('parser preserves BOM and valid Unicode but rejects unpaired surrogates', () => {
  const h = harness();
  const manifest = content => JSON.stringify({ version: 1, files: [{ path: 'unicode.js', content }] });
  const valid = '\uFEFFconst message = "hello 🌍";\r\n';
  assert.equal(h.parse(manifest(valid))[0].content, valid);
  assert.throws(() => h.parse(manifest('\uD800')));
  assert.throws(() => h.parse(manifest('\uDFFF')));
});

test('file reads and undo preserve the UTF-8 BOM exactly', async () => {
  const h = harness(), before = '\uFEFForiginal\r\n', dir = new Directory('project', { 'bom.js': before });
  await h.link(dir); await h.preview([{ path: 'bom.js', content: '\uFEFFreplacement\r\n' }]); await h.click('apply');
  assert.equal(dir.shared.files.get('bom.js'), '\uFEFFreplacement\r\n');
  await h.click('undo'); assert.equal(dir.shared.files.get('bom.js'), before);
  await h.click('export'); const backup = JSON.parse(await h.blobs.at(-1).text()); assert.equal(backup.batches[0].files[0].before, before);
});

test('folder, sent files and undo history survive closing and reopening the panel', async () => {
  const store = memoryStore(), dir = new Directory('project', { 'main.js': 'old\n' });
  const first = harness({ store });
  await first.link(dir); await first.preview([{ path: 'main.js', content: 'new\n' }]); await first.click('apply');
  assert.equal(dir.shared.files.get('main.js'), 'new\n');
  const second = harness({ store }); await second.settle();
  assert.match(second.status(), /Reconnected to project/);
  assert.match(second.get('undo').textContent, /project/);
  await second.click('undo'); assert.equal(dir.shared.files.get('main.js'), 'old\n');
});

test('after a browser restart the folder needs one Reconnect click, keeping history', async () => {
  const store = memoryStore(), dir = new Directory('project', { 'main.js': 'old\n' });
  const first = harness({ store });
  await first.link(dir); await first.preview([{ path: 'main.js', content: 'new\n' }]); await first.click('apply');
  dir.shared.permission = 'prompt'; // Chrome forgets the grant after a restart.
  const second = harness({ store }); await second.settle();
  assert.match(second.status(), /Reconnect folder/); assert.equal(second.get('link-label').textContent, 'Reconnect folder');
  assert.equal(second.get('files').querySelectorAll('input').length, 0, 'No folder access until reconnecting');
  await second.click('link');
  assert.match(second.status(), /Reconnected to project/); assert.equal(second.get('files').querySelectorAll('input').length, 1);
  await second.click('undo'); assert.equal(dir.shared.files.get('main.js'), 'old\n');
});

test('a save cut off by closing the browser is flagged for recovery', async () => {
  const store = memoryStore(), dir = new Directory('project', { 'main.js': 'old\n' });
  store.data.set('session', { version: 1, dir, baseline: [], history: [{ directory: dir, folder: 'project', created: 'x', state: 'applying', files: [{ path: 'main.js', before: 'old\n', content: 'new\n', attempted: true, restored: false }] }] });
  const h = harness({ store }); await h.settle();
  assert.match(h.status(), /interrupted/);
  await h.preview([{ path: 'main.js', content: 'other\n' }]); await h.click('apply');
  assert.match(h.status(), /needs recovery/); assert.equal(dir.shared.files.get('main.js'), 'old\n');
});

test('Undo after a save cut off mid-batch restores files already written', async () => {
  const store = memoryStore(), dir = new Directory('project', { 'a.js': 'a old\n', 'b.js': 'b old\n' });
  const first = harness({ store }); await first.link(dir);
  await first.preview([{ path: 'a.js', content: 'a new\n' }, { path: 'b.js', content: 'b new\n' }]);
  dir.shared.beforeClose = path => path === 'b.js' ? new Promise(() => {}) : undefined; // b.js never finishes: the panel is closed.
  first.click('apply'); for (let i = 0; i < 20; i++) await first.settle();
  assert.equal(dir.shared.files.get('a.js'), 'a new\n'); assert.equal(dir.shared.files.get('b.js'), 'b old\n');
  dir.shared.beforeClose = null;
  const second = harness({ store }); await second.settle();
  assert.match(second.status(), /interrupted/);
  await second.click('undo');
  assert.equal(dir.shared.files.get('a.js'), 'a old\n'); assert.equal(dir.shared.files.get('b.js'), 'b old\n');
  assert.match(second.status(), /restored/);
  await second.preview([{ path: 'a.js', content: 'again\n' }]); await second.click('apply');
  assert.equal(dir.shared.files.get('a.js'), 'again\n'); // Recovery finished, so saving works again.
});

test('recovery after a cut-off save keeps a newer external edit and reports it', async () => {
  const store = memoryStore(), dir = new Directory('project', { 'a.js': 'a old\n', 'b.js': 'b old\n' });
  const first = harness({ store }); await first.link(dir);
  await first.preview([{ path: 'a.js', content: 'a new\n' }, { path: 'b.js', content: 'b new\n' }]);
  dir.shared.beforeClose = path => path === 'b.js' ? new Promise(() => {}) : undefined;
  first.click('apply'); for (let i = 0; i < 20; i++) await first.settle();
  dir.shared.beforeClose = null; dir.shared.files.set('a.js', 'edited by hand\n');
  const second = harness({ store }); await second.settle();
  await second.click('undo');
  assert.equal(dir.shared.files.get('a.js'), 'edited by hand\n'); assert.equal(dir.shared.files.get('b.js'), 'b old\n');
  assert.doesNotMatch(second.status(), /restored/); assert.match(second.status(), /blocked|manual|backups/i);
  await second.preview([{ path: 'b.js', content: 'x\n' }]); await second.click('apply');
  assert.match(second.status(), /needs recovery/); // Backups stay the way out; nothing claims success.
});

// Makes the store reject the given session writes (1 = the next one), like a full or broken IndexedDB.
const failWrites = (store, ...which) => { const set = store.set; let n = 0; store.set = async (key, value) => { n++; if (which.includes(n)) throw Error('QuotaExceededError'); return set(key, value); }; };

test('a backup that cannot be saved stops the save before any file changes', async () => {
  const store = memoryStore(), dir = new Directory('project', { 'main.js': 'old\n' });
  const h = harness({ store }); await h.link(dir);
  await h.preview([{ path: 'main.js', content: 'new\n' }]);
  failWrites(store, 1);
  await h.click('apply');
  assert.equal(dir.shared.files.get('main.js'), 'old\n');
  assert.match(h.status(), /No files were changed/);
  assert.equal(h.get('undo').textContent, 'Undo last batch'); // The failed batch is not kept as undo history.
  assert.equal(h.get('review-pane').hidden, false); assert.equal(h.get('changes').querySelectorAll('input')[0].checked, true);
  await h.click('apply'); // Storage works again: retrying saves normally.
  assert.equal(dir.shared.files.get('main.js'), 'new\n'); assert.match(h.status(), /Applied 1 file/);
  assert.equal(store.data.get('session').history.length, 1);
});

test('a final status that cannot be saved is reported and the backup still allows undo', async () => {
  const store = memoryStore(), dir = new Directory('project', { 'main.js': 'old\n' });
  const h = harness({ store }); await h.link(dir);
  await h.preview([{ path: 'main.js', content: 'new\n' }]);
  failWrites(store, 2); // The backup saves; recording that the save finished does not.
  await h.click('apply');
  assert.equal(dir.shared.files.get('main.js'), 'new\n');
  assert.match(h.status(), /changed/); assert.match(h.status(), /could not be saved/);
  assert.equal(store.data.get('session').history[0].state, 'applying');
  const reopened = harness({ store }); await reopened.settle();
  assert.match(reopened.status(), /interrupted/);
  await reopened.click('undo'); assert.equal(dir.shared.files.get('main.js'), 'old\n');
});

// Reply detection on a chat page, using the same scripts the chat helper runs.
function chatPage(build) {
  const doc = { createElement(tag) { return new Element(tag, doc); }, createTextNode(t) { const e = new Element('#text', doc); e.textContent = t; return e; } };
  doc.body = new Element('body', doc);
  doc.querySelectorAll = selector => doc.body.querySelectorAll(selector);
  const el = (tag, attrs = {}, ...kids) => { const e = doc.createElement(tag); for (const [k, v] of Object.entries(attrs)) k === 'class' ? (e.className = v) : e.setAttribute(k, v); e.append(...kids); return e; };
  build(doc.body, el);
  const context = { document: doc, console, TextEncoder, TextDecoder, Map, Set, JSON };
  vm.createContext(context);
  vm.runInContext(['src/shared.js', 'src/edits.js', 'src/replies.js'].map(f => fs.readFileSync(path.join(__dirname, '..', f), 'utf8')).join('\n'), context);
  const { promptFs } = context;
  const latest = () => promptFs.detectLatestReply(doc);
  const files = () => JSON.parse(JSON.stringify(promptFs.filesFromReply(latest(), promptFs)));
  return { doc, el, latest, files };
}
// ChatGPT's late-2026 layout, as reported by several projects that read it:
// no data-message-author-role; each message is a unit keyed "...:N:role",
// user text sits in data-user-message-bubble, and code boxes carry a
// language label above the code.
const chatgpt2026 = (body, el, { newerPrompt = false } = {}) => {
  const edit = 'FILE: hello.js\n<<<<<<< SEARCH\n  return \'Hello \' + name;\n=======\n  return \'Hi \' + name;\n>>>>>>> REPLACE';
  body.append(el('main', {},
    el('div', { 'data-turn-key': 't1' }, el('div', { 'data-content-search-unit-key': 'c1:0:user' },
      el('div', { 'data-user-message-bubble': 'true' }, 'Here are files from my project.\nFILE: hello.js\nfunction greet(name) {}'))),
    el('div', { 'data-turn-key': 't2' }, el('div', { 'data-content-search-unit-key': 'c1:1:assistant' },
      el('p', {}, 'Here you go.'),
      el('pre', {}, el('div', {}, el('div', {}, 'JavaScript'), el('code', { class: 'language-javascript' }, edit))),
      el('p', {}, 'READ_FILE: config.json'))),
    ...(newerPrompt ? [el('div', { 'data-turn-key': 't3' }, el('div', { 'data-content-search-unit-key': 'c1:2:user' }, el('div', { 'data-user-message-bubble': 'true' }, 'thanks')))] : [])));
};

test("ChatGPT's 2026 layout: the assistant unit is found and its edit block read without the label", () => {
  const page = chatPage(chatgpt2026);
  assert.equal(page.latest().getAttribute('data-content-search-unit-key'), 'c1:1:assistant');
  const [file] = page.files();
  assert.equal(file.path, 'hello.js');
  assert.match(file.content, /^<<<<<<< SEARCH\n/); assert.doesNotMatch(file.content, /JavaScript/);
});

test("ChatGPT's 2026 layout: a newer user message blocks applying the older reply", () => {
  const page = chatPage((body, el) => chatgpt2026(body, el, { newerPrompt: true }));
  assert.throws(() => page.latest(), /newest message is your prompt/);
});

test('code boxes that keep each line in its own element are read with line breaks', () => {
  const page = chatPage((body, el) => body.append(el('div', { 'data-content-search-unit-key': 'c:1:assistant' },
    el('div', { class: 'cm-editor' }, el('div', {}, 'Plain text'), el('div', { class: 'cm-content' },
      ...['FILE: notes.md', '# Title', '', 'Body'].map(line => el('div', { class: 'cm-line' }, line)))))));
  const [file] = page.files();
  assert.equal(file.path, 'notes.md'); assert.equal(file.content, '# Title\n\nBody');
});

test('the older ChatGPT layout is still recognised', () => {
  const page = chatPage((body, el) => body.append(
    el('div', { 'data-message-author-role': 'user' }, 'hi'),
    el('div', { 'data-message-author-role': 'assistant' }, el('pre', {}, el('code', {}, 'FILE: a.js\nconsole.log(1);\n')))));
  assert.equal(page.files()[0].path, 'a.js');
});

test('Forget folder clears the saved session', async () => {
  const store = memoryStore(), dir = new Directory('project', { 'main.js': 'a' });
  const h = harness({ store }); await h.link(dir); assert.ok(store.data.has('session'));
  await h.click('forget'); assert.ok(!store.data.has('session')); assert.equal(h.get('link-label').textContent, 'Link folder');
});

test('context sharing defaults to unchecked and copy leaves page text boxes alone', async () => {
  const h = harness(), dir = new Directory('project', { 'main.js': 'code', 'config.json': '{"password":"super-secret-thing"}', '.env': 'hidden' });
  const textarea = h.doc.createElement('textarea'); textarea.value = 'existing prompt'; h.doc.body.append(textarea);
  await h.link(dir); await h.click('scan');
  const checkboxes = h.get('files').querySelectorAll('input'); assert.equal(checkboxes.length, 2); assert.ok(checkboxes.every(x => !x.checked));
  checkboxes[0].checked = true; await h.click('copy'); assert.equal(h.clipboards.length, 1); assert.equal(textarea.value, 'existing prompt');
});

test('review diff lists removed lines before added lines and counts them', () => {
  const { lineDiff } = harness();
  const d = lineDiff('a\nold\nz\n', 'a\nnew one\nnew two\nz\n');
  assert.equal(JSON.stringify(d.ops.map(o => o.join(''))), JSON.stringify([' a', '-old', '+new one', '+new two', ' z', ' ']));
  assert.equal(d.added, 2); assert.equal(d.removed, 1);
  const created = lineDiff('', 'x\ny'); assert.equal(created.added, 2); assert.equal(created.removed, 0);
});

test('select all ticks listed files but never possible secrets', async () => {
  const h = harness(), dir = new Directory('project', { 'main.js': 'code', 'config.json': '{"password":"super-secret-thing"}' });
  await h.link(dir); await h.get('select-all').onclick();
  const [config, main] = ['config.json', 'main.js'].map(p => h.get('files').querySelectorAll('input').find(x => x.attributes['aria-label'] === 'Share ' + p));
  assert.equal(main.checked, true); assert.equal(config.checked, false);
  await h.get('select-none').onclick(); assert.equal(main.checked, false);
});

test('SEARCH/REPLACE edits apply exactly once and refuse missing or ambiguous matches', () => {
  const { applyEdits, isEditScript } = harness().context.promptFs;
  const script = '<<<<<<< SEARCH\nconst a = 1;\n=======\nconst a = 2;\n>>>>>>> REPLACE\n';
  assert.ok(isEditScript(script)); assert.ok(!isEditScript('const a = 1;\n'));
  assert.equal(applyEdits('x\nconst a = 1;\ny\n', script), 'x\nconst a = 2;\ny\n');
  assert.equal(applyEdits('x\r\nconst a = 1;\r\ny\r\n', script), 'x\r\nconst a = 2;\r\ny\r\n', 'CRLF files keep CRLF');
  assert.equal(applyEdits('if (x) {  \n  go();\n}\n', '<<<<<<< SEARCH\nif (x) {\n  go();\n=======\nif (y) {\n  go();\n>>>>>>> REPLACE'), 'if (y) {\n  go();\n}\n', 'Trailing spaces in the file are tolerated');
  assert.throws(() => applyEdits('nothing here\n', script), /not found/);
  assert.throws(() => applyEdits('const a = 1;\nconst a = 1;\n', script), /more than one/);
  assert.equal(applyEdits(null, '<<<<<<< SEARCH\n=======\nnew file\n>>>>>>> REPLACE'), 'new file\n');
});

test('gitignore rules skip, re-include and anchor paths like git', () => {
  const { compileIgnore, isIgnored } = harness().context.promptFs;
  const stack = [compileIgnore('# comment\nnode_modules/\n*.log\n!keep.log\n/build\ndocs/**/*.tmp\n', ''), compileIgnore('secret.txt\n', 'pkg/')];
  const yes = (path, dir = false) => assert.equal(isIgnored(path, dir, stack), true, path);
  const no = (path, dir = false) => assert.equal(isIgnored(path, dir, stack), false, path);
  yes('node_modules', true); yes('a/node_modules', true); no('node_modules');
  yes('debug.log'); yes('src/x.log'); no('keep.log');
  yes('build', true); no('src/build', true);
  yes('docs/a/b/c.tmp'); yes('docs/c.tmp'); no('c.tmp');
  yes('pkg/secret.txt'); no('secret.txt');
});

test('shared context includes instructions, a folder tree and fenced files', async () => {
  const h = harness(), dir = new Directory('project', { 'src/main.js': 'const s = "```";\n', 'README.md': '# hi\n' });
  await h.link(dir);
  for (const box of h.get('files').querySelectorAll('input')) box.checked = true;
  await h.click('copy');
  const text = h.clipboards.at(-1);
  assert.match(text, /SEARCH/); assert.match(text, /DELETE: path/);
  assert.match(text, /PROJECT TREE:\nproject\/\n  src\/\n    main\.js\n  README\.md/);
  assert.match(text, /````\nFILE: src\/main\.js\nconst s = "```";\n````/, 'Fence is longer than backticks inside the file');
});

test('READ_FILE lines are collected, deduplicated and recognised as request-only blocks', () => {
  const { promptFs } = harness().context;
  const text = 'I need more context.\nREAD_FILE: src/util.js\n- `READ_FILE: ./lib/a.ts`\nread_file: src/util.js\nFILE: other.js';
  assert.equal(JSON.stringify(promptFs.fileRequests(text)), '["src/util.js","lib/a.ts"]');
  assert.equal(promptFs.onlyRequests('READ_FILE: a.js\n\nREAD_FILE: b.js\n'), true);
  assert.equal(promptFs.onlyRequests('READ_FILE: a.js\nLIST_DIR: src\n'), true);
  assert.equal(promptFs.onlyRequests('READ_FILE: a.js\nconsole.log(1)'), false);
  assert.equal(promptFs.fileRequests(Array.from({ length: 30 }, (_, i) => 'READ_FILE: f' + i + '.js').join('\n')).length, 20);
});

test('READ_FILE and LIST_DIR normalize paths, strip annotations and parse line ranges', () => {
  const { promptFs } = harness().context;
  const reqText = [
    'READ_FILE: src\\app.js (entry point)',
    'READ_FILE: /lib/auth.ts:10-40 — login flow',
    'READ_FILE: "docs/my page.md" # notes',
    'READ_FILE: src/view.js#L5-L12',
    'READ_FILE: README.md:7',
    'READ_FILE: src/bad.js:20-5'
  ].join('\n');
  assert.deepEqual(
    JSON.parse(JSON.stringify(promptFs.fileRequests(reqText))),
    ['src/app.js', 'lib/auth.ts:10-40', 'docs/my page.md', 'src/view.js#L5-L12', 'README.md:7', 'src/bad.js:20-5']
  );
  assert.deepEqual(JSON.parse(JSON.stringify(promptFs.parseRequestSpec('lib/auth.ts:10-40'))), { spec: 'lib/auth.ts:10-40', path: 'lib/auth.ts', startLine: 10, endLine: 40 });
  assert.deepEqual(JSON.parse(JSON.stringify(promptFs.parseRequestSpec('src/view.js#L5-L12'))), { spec: 'src/view.js#L5-L12', path: 'src/view.js', startLine: 5, endLine: 12 });
  assert.deepEqual(JSON.parse(JSON.stringify(promptFs.parseRequestSpec('README.md:7'))), { spec: 'README.md:7', path: 'README.md', startLine: 7, endLine: 7 });
  assert.equal(promptFs.parseRequestSpec('src/bad.js:20-5').startLine, null);
  const sliced = promptFs.sliceLines('a\nb\nc\nd', 2, 10);
  assert.equal(sliced.start, 2); assert.equal(sliced.end, 4);
  assert.equal(sliced.text, '2: b\n3: c\n4: d\n(note: file has 4 lines; requested 2-10)');
  const dirs = promptFs.dirRequests('LIST_DIR: ./\nLIST_DIR: /\nLIST_DIR: src\\sub\\ (modules)\n- `LIST_DIR: ../outside`');
  assert.deepEqual(JSON.parse(JSON.stringify(dirs)), ['.', 'src/sub', '../outside']);
  assert.equal(promptFs.dirPathCheck('.'), '.');
  assert.throws(() => promptFs.dirPathCheck('../outside'));
});

test('extractRequestText ignores Thought blocks and non-request code blocks', () => {
  const page = chatPage((body, el) => body.append(
    el('ms-chat-turn', {},
      el('div', { class: 'chat-turn-container model' },
        el('ms-thought-chunk', {}, 'I should check:\nREAD_FILE: secret.js'),
        el('pre', {}, el('code', {}, 'const example = 1;\nREAD_FILE: fake.js')),
        el('ms-code-block', {}, el('div', { class: 'cm-editor' },
          el('div', { class: 'cm-line' }, 'READ_FILE: from-block.js:1-10'),
          el('div', { class: 'cm-line' }, 'LIST_DIR: src'))),
        el('p', {}, 'READ_FILE: real.js'),
        el('div', { hidden: '' }, 'READ_FILE: hidden.js')))));
  const context = { document: page.doc, console, TextEncoder, TextDecoder, Map, Set, JSON };
  vm.createContext(context);
  vm.runInContext(['src/shared.js', 'src/edits.js', 'src/replies.js'].map(f => fs.readFileSync(path.join(__dirname, '..', f), 'utf8')).join('\n'), context);
  const text = context.promptFs.extractRequestText(page.latest());
  assert.deepEqual(JSON.parse(JSON.stringify(context.promptFs.fileRequests(text))), ['from-block.js:1-10', 'real.js']);
  assert.deepEqual(JSON.parse(JSON.stringify(context.promptFs.dirRequests(text))), ['src']);
});

test('READ_FILE slices and LIST_DIR respect safety rules and keep full-file baseline', async () => {
  const dir = new Directory('project', {
    '.gitignore': 'ignored-dir/\n*.log\n',
    'src/app.js': 'line1\nline2\nline3\nline4\n',
    'src/big.txt': 'x'.repeat(205_000),
    'src/sub/helper.js': 'export const h = 1;\n',
    'ignored-dir/secret.js': 'ignored\n',
    '.git/config': 'hidden\n',
    '.env': 'SECRET=1\n',
    'app.log': 'noise\n',
    'secret-file.js': 'const a = 1;\nconst api_key = "sk-abcdefghijklmnopqrstuvwxyz123456";\n'
  });
  const h = harness(); await h.link(dir);
  const fills = [], send = h.context.chrome.tabs.sendMessage;
  h.context.chrome.tabs.sendMessage = async (tabId, msg) => {
    if (msg.type === 'latest') {
      return {
        files: [],
        requests: ['src/app.js:2-3', 'secret-file.js:1-1'],
        dirRequests: ['src', 'ignored-dir', '../escape', 'missing-dir'],
        replyId: 3
      };
    }
    if (msg.type === 'fill') { fills.push(msg.prompt); return { ok: true }; }
    return send(tabId, msg);
  };
  await h.click('latest');
  assert.equal(h.get('requests-pane').hidden, false);
  const text = h.get('requests').textContent;
  assert.match(text, /LIST_DIR: src/);
  assert.match(text, /in \.gitignore/);
  assert.match(text, /unsafe path/);
  assert.match(text, /not in folder/);
  assert.match(text, /L2-3/);
  assert.match(text, /possible secret/, 'Secret check runs on the full file even when sliced');
  const boxes = h.get('requests').querySelectorAll('input');
  assert.deepEqual(boxes.map(b => [b.checked, b.disabled]), [
    [true, false], [false, true], [false, true], [false, true],
    [true, false], [false, false]
  ]);
  assert.equal(h.get('send-requests').textContent, 'Send 2 requested items');
  await h.click('send-requests');
  assert.equal(fills.length, 1);
  assert.match(fills[0], /DIRECTORY LISTINGS:\n\nDIR: src \(3 entries\)\n  sub\/\n  app\.js \(~6 tok\)\n  big\.txt \(>200 KB\)/);
  assert.match(fills[0], /omit "N: " line-number prefixes from :start-end slices/);
  assert.match(fills[0], /FILE: src\/app\.js:2-3\n2: line2\n3: line3/);
  assert.doesNotMatch(fills[0], /sk-abcdef|ignored-dir|app\.log|\.env/);
  // Baseline stores the full file, so an unmodified file is not flagged as a conflict.
  await h.preview([{ path: 'src/app.js', content: 'line1\nLINE2\nline3\nline4\n' }]);
  assert.doesNotMatch(h.get('changes').textContent, /edited since sharing/);
  dir.shared.files.set('src/app.js', 'external edit\n');
  await h.preview([{ path: 'src/app.js', content: 'from ai\n' }]);
  assert.match(h.get('changes').textContent, /edited since sharing/);
});

test('LIST_DIR-only follow-up omits empty PROJECT FILES header', () => {
  const { promptFs } = harness().context;
  const prompt = promptFs.buildContext({
    folder: 'project',
    dirs: [{ path: '.', total: 1, truncated: false, entries: [{ name: 'src', kind: 'directory' }] }],
    followUp: true
  });
  assert.match(prompt, /DIRECTORY LISTINGS:/);
  assert.doesNotMatch(prompt, /PROJECT FILES:/);
});

test('requested files are checked, safe ones sent to the chat, and remembered as shared', async () => {
  const dir = new Directory('project', { 'main.js': 'main\n', 'util.js': 'export const x = 1;\n', 'config.js': 'const api_key = "sk-abcdefghijklmnopqrstuvwxyz123456";\n', '.env': 'SECRET=1\n' });
  const h = harness(); await h.link(dir);
  const fills = [], send = h.context.chrome.tabs.sendMessage;
  h.context.chrome.tabs.sendMessage = async (tabId, msg) => {
    if (msg.type === 'latest') return { files: [], requests: ['util.js', '.env', 'missing.js', 'config.js', '../outside.js'], replyId: 1 };
    if (msg.type === 'fill') { fills.push(msg.prompt); return { ok: true }; }
    return send(tabId, msg);
  };
  await h.click('latest');
  assert.equal(h.get('requests-pane').hidden, false);
  assert.match(h.status(), /asked to see 5 files/);
  const boxes = h.get('requests').querySelectorAll('input');
  assert.equal(boxes.length, 5);
  assert.deepEqual(boxes.map(b => [b.checked, b.disabled]), [[true, false], [false, true], [false, true], [false, false], [false, true]]);
  const text = h.get('requests').textContent;
  assert.match(text, /sensitive, not sent/); assert.match(text, /not in folder/); assert.match(text, /possible secret/); assert.match(text, /unsafe path/);
  assert.equal(h.get('send-requests').textContent, 'Send 1 requested file');
  await h.click('send-requests');
  assert.equal(fills.length, 1);
  assert.match(fills[0], /files you asked for/);
  assert.match(fills[0], /FILE: util\.js/); assert.match(fills[0], /export const x = 1;/);
  assert.doesNotMatch(fills[0], /SECRET=1|sk-abcdef/);
  assert.equal(h.get('requests-pane').hidden, true);
  assert.match(h.status(), /Added 1 requested file/);
  // The sent file now counts as shared, so editing it on disk is a conflict.
  dir.shared.files.set('util.js', 'changed on disk\n');
  await h.preview([{ path: 'util.js', content: 'from ai\n' }]);
  assert.match(h.get('changes').textContent, /edited since sharing/);
  assert.equal(h.get('changes').querySelectorAll('input')[0].disabled, true);
});

test('Skip clears the requested files without sending anything', async () => {
  const dir = new Directory('project', { 'util.js': 'x\n' });
  const h = harness(); await h.link(dir);
  const send = h.context.chrome.tabs.sendMessage; let filled = false;
  h.context.chrome.tabs.sendMessage = async (tabId, msg) => msg.type === 'latest' ? { files: [], requests: ['util.js'], replyId: 2 } : msg.type === 'fill' ? (filled = true, { ok: true }) : send(tabId, msg);
  await h.click('latest'); await h.click('skip-requests');
  assert.equal(h.get('requests-pane').hidden, true); assert.equal(filled, false);
  assert.match(h.status(), /skipped/);
});

test('scan skips .gitignore matches unless the option is turned off', async () => {
  const h = harness(), dir = new Directory('project', { '.gitignore': 'dist-*\n*.log\n', 'main.js': 'a', 'dist-app/out.js': 'b', 'notes.md': 'c' });
  await h.link(dir);
  const paths = () => h.get('files').querySelectorAll('input').map(x => x.attributes['aria-label']);
  assert.deepEqual(paths().sort(), ['Share main.js', 'Share notes.md']);
  h.get('opt-gitignore').checked = false; await h.click('scan');
  assert.ok(paths().includes('Share dist-app/out.js'));
});

test('edit blocks and deletions preview, save and undo through the normal batch', async () => {
  const h = harness(), dir = new Directory('project', { 'main.js': 'a\nb\nc\n', 'old.js': 'remove me\n' });
  await h.link(dir);
  h.get('source').value = 'FILE: main.js\n```\nFILE: main.js\n<<<<<<< SEARCH\nb\n=======\nB\n>>>>>>> REPLACE\n```\n\n```\nDELETE: old.js\n```\n';
  h.get('source').oninput?.(); await h.click('preview');
  for (const box of h.get('changes').querySelectorAll('input')) if (!box.disabled) box.checked = true;
  await h.click('apply');
  assert.equal(dir.shared.files.get('main.js'), 'a\nB\nc\n'); assert.equal(dir.shared.files.has('old.js'), false);
  await h.click('undo');
  assert.equal(dir.shared.files.get('main.js'), 'a\nb\nc\n'); assert.equal(dir.shared.files.get('old.js'), 'remove me\n');
});

test('an edit that does not match is shown as failed and cannot be saved', async () => {
  const h = harness(), dir = new Directory('project', { 'main.js': 'a\n' });
  await h.link(dir);
  await h.preview([{ path: 'main.js', content: '<<<<<<< SEARCH\nzzz\n=======\nB\n>>>>>>> REPLACE\n' }]);
  assert.ok(h.get('changes').querySelectorAll('input').every(x => x.disabled));
  assert.match(h.get('changes').textContent, /edit failed/);
});

test('preview detects an external edit before applying', async () => {
  const h = harness(), dir = new Directory('project', { 'main.js': 'old' });
  await h.link(dir); await h.preview([{ path: 'main.js', content: 'replacement' }]);
  dir.shared.files.set('main.js', 'external'); await h.click('apply');
  assert.equal(dir.shared.files.get('main.js'), 'external'); assert.match(h.status(), /changed|conflict/i);
});

test('editing response after preview invalidates the pending apply', async () => {
  const h = harness(), dir = new Directory('project', { 'main.js': 'old' });
  await h.link(dir); await h.preview([{ path: 'main.js', content: 'replacement' }]);
  h.get('source').value = 'different answer'; h.get('source').oninput?.(); await h.click('apply');
  assert.equal(dir.shared.files.get('main.js'), 'old');
});

test('undo protects existing files edited after applying', async () => {
  const h = harness(), dir = new Directory('project', { 'main.js': 'old' });
  await h.link(dir); await h.preview([{ path: 'main.js', content: 'replacement' }]); await h.click('apply');
  assert.equal(dir.shared.files.get('main.js'), 'replacement'); dir.shared.files.set('main.js', 'external');
  await h.click('undo'); assert.equal(dir.shared.files.get('main.js'), 'external'); assert.match(h.status(), /blocked|changed|conflict/i);
});

test('undo protects newly created files edited after applying', async () => {
  const h = harness(), dir = new Directory('project');
  await h.link(dir); await h.preview([{ path: 'new-file.js', content: 'replacement' }]); await h.click('apply');
  dir.shared.files.set('new-file.js', 'external'); await h.click('undo'); assert.equal(dir.shared.files.get('new-file.js'), 'external');
});

test('folder switching cannot redirect undo into the newly selected project', async () => {
  const h = harness(), first = new Directory('first', { 'main.js': 'first-original' }), second = new Directory('second', { 'main.js': 'second-original' });
  await h.link(first); await h.preview([{ path: 'main.js', content: 'first-applied' }]); await h.click('apply');
  await h.link(second); await h.click('undo');
  assert.equal(second.shared.files.get('main.js'), 'second-original'); assert.equal(first.shared.files.get('main.js'), 'first-original');
});

test('multiple apply batches retain every original and undo in reverse order', async () => {
  const h = harness(), dir = new Directory('project', { 'main.js': 'original' });
  await h.link(dir); await h.preview([{ path: 'main.js', content: 'first-change' }]); await h.click('apply');
  await h.preview([{ path: 'main.js', content: 'second-change' }]); await h.click('apply');
  assert.equal(dir.shared.files.get('main.js'), 'second-change');
  await h.click('export'); const backup = JSON.parse(await h.blobs.at(-1).text());
  assert.equal(backup.batches.length, 2); assert.equal(backup.batches[0].files[0].before, 'original'); assert.equal(backup.batches[1].files[0].before, 'first-change');
  await h.click('undo'); assert.equal(dir.shared.files.get('main.js'), 'first-change');
  await h.click('undo'); assert.equal(dir.shared.files.get('main.js'), 'original');
});

test('page code import uses only fully selected blocks and preserves filenames', async () => {
  const h = harness();
  const oldPre = h.doc.createElement('pre'), oldCode = h.doc.createElement('code'); oldCode.textContent = '// FILE: old.js\nold answer'; oldPre.append(oldCode);
  const selectedPre = h.doc.createElement('pre'), selectedCode = h.doc.createElement('code'); selectedCode.textContent = '// FILE: src/my new-file.js\nselected answer'; selectedPre.append(selectedCode);
  h.doc.body.append(oldPre, selectedPre);
  h.context.window.getSelection = () => ({ isCollapsed: false, rangeCount: 1, toString: () => selectedCode.textContent, getRangeAt: () => ({ commonAncestorContainer: h.doc.body, compareBoundaryPoints: (type, contents) => contents.node === selectedPre ? (type === 0 ? -1 : 1) : 1 }) });
  await h.click('grab');
  const files = h.parse(h.get('source').value); assert.equal(files.length, 1); assert.equal(files[0].path, 'src/my new-file.js'); assert.match(files[0].content, /selected answer/);
});

test('page code import refuses an empty selection', async () => {
  const h = harness();
  const pre = h.doc.createElement('pre'), code = h.doc.createElement('code'); code.textContent = '// FILE: old.js\nold answer'; pre.append(code); h.doc.body.append(pre);
  h.context.window.getSelection = () => ({ isCollapsed: true, rangeCount: 0, toString: () => '', containsNode: () => false });
  await h.click('grab'); assert.equal(h.get('source').value, ''); assert.match(h.status(), /select/i);
});

test('page code import refuses a partial rendered code selection', async () => {
  const h = harness(), pre = h.doc.createElement('pre'), code = h.doc.createElement('code');
  code.textContent = '// FILE: partial.js\nfirst line\nlast line'; pre.append(code); h.doc.body.append(pre);
  h.context.window.getSelection = () => ({ isCollapsed: false, rangeCount: 1, toString: () => '// FILE: partial.js\nfirst', getRangeAt: () => ({ commonAncestorContainer: h.doc.body, compareBoundaryPoints: type => type === 0 ? -1 : -1 }) });
  await h.click('grab'); assert.equal(h.get('source').value, ''); assert.match(h.status(), /FILE|manifest|select/i);
});

test('failed batch attempts rollback and retains recovery originals', async () => {
  const h = harness(), dir = new Directory('project', { 'a.js': 'a-before', 'b.js': 'b-before' });
  dir.shared.failures = (path, count) => path === 'b.js' && count === 1;
  await h.link(dir); await h.preview([{ path: 'a.js', content: 'a-after' }, { path: 'b.js', content: 'b-after' }]); await h.click('apply');
  assert.equal(dir.shared.files.get('a.js'), 'a-before'); assert.equal(dir.shared.files.get('b.js'), 'b-before');
  await h.click('export'); assert.ok(h.blobs.length); const backup = JSON.parse(await h.blobs.at(-1).text());
  const serial = JSON.stringify(backup); assert.ok(serial.includes('a-before')); assert.ok(serial.includes('b-before'));
});

test('rollback failure is reported and recovery data remains available', async () => {
  const h = harness(), dir = new Directory('project', { 'a.js': 'a-before', 'b.js': 'b-before' });
  dir.shared.failures = (path, count) => path === 'b.js' || (path === 'a.js' && count > 1);
  await h.link(dir); await h.preview([{ path: 'a.js', content: 'a-after' }, { path: 'b.js', content: 'b-after' }]); await h.click('apply');
  assert.equal(dir.shared.files.get('a.js'), 'a-after'); assert.match(h.status(), /recovery|failed|could not/i);
  assert.doesNotMatch(h.status(), /(?:all |original )?contents restored|failed & rolled back/i);
  await h.click('export'); const serial = await h.blobs.at(-1).text(); assert.ok(serial.includes('a-before')); assert.ok(serial.includes('b-before'));
});

test('rollback preserves external edits made while another write failed', async () => {
  const h = harness(), dir = new Directory('project', { 'a.js': 'a-before', 'b.js': 'b-before' });
  dir.shared.beforeClose = (path, count) => { if (path === 'b.js' && count === 1) dir.shared.files.set('a.js', 'external-edit-during-apply'); };
  dir.shared.failures = (path, count) => path === 'b.js' && count === 1;
  await h.link(dir); await h.preview([{ path: 'a.js', content: 'a-after' }, { path: 'b.js', content: 'b-after' }]); await h.click('apply');
  assert.equal(dir.shared.files.get('a.js'), 'external-edit-during-apply'); assert.match(h.status(), /recovery|changed|differs|conflict/i);
  await h.click('export'); assert.ok((await h.blobs.at(-1).text()).includes('a-before'));
});

(async () => {
  let failed = 0;
  for (const { name, fn } of tests) {
    try { await fn(); console.log('PASS ' + name); }
    catch (error) { failed++; console.error('FAIL ' + name + '\n' + String(error.stack).slice(0, 1600)); }
  }
  console.log(`${tests.length - failed}/${tests.length} safety checks passed.`); if (failed) process.exitCode = 1;
})();
