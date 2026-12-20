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
  setAttribute(k, v) {
    this.attributes[k] = String(v);
    if (k === 'id') this.id = String(v);
    if (k === 'type') this.type = String(v);
    if (k === 'hidden') this.hidden = true;
    if (k === 'disabled') this.disabled = true;
  }
  getAttribute(k) { return this.attributes[k] ?? null; }
  removeAttribute(k) {
    delete this.attributes[k];
    if (k === 'hidden') this.hidden = false;
    if (k === 'disabled') this.disabled = false;
  }
  append(...children) { for (let child of children) { if (child == null) continue; if (typeof child === 'string') child = this.doc.createTextNode(child); child.parentNode = this; this.children.push(child); } }
  appendChild(c) { this.append(c); return c; }
  replaceChildren(...children) { this.children.forEach(c => c.parentNode = null); this.children = []; this._text = ''; this.append(...children); }
  remove() { if (this.parentNode) this.parentNode.children = this.parentNode.children.filter(c => c !== this); this.parentNode = null; this.removed = true; }
  attachShadow() { this.shadowRoot = new Element('shadow-root', this.doc); this.shadowRoot.host = this; return this.shadowRoot; }
  set textContent(v) { this._text = String(v ?? ''); this.children = []; }
  get textContent() { return this._text + this.children.map(c => c.textContent).join(''); }
  get ownerDocument() { return this.doc; }
  get isConnected() {
    let cur = this;
    while (cur) {
      if (cur === this.doc?.body || cur === this.doc?.documentElement) return true;
      cur = cur.parentNode || cur.host;
    }
    return false;
  }
  get innerText() { return this.textContent; }
  set innerText(v) { this.textContent = v; }
  get parentElement() { return this.parentNode; }
  set innerHTML(value) {
    this.replaceChildren();
    // Support legacy template-based UI creation; final UI uses element APIs.
    for (const m of value.matchAll(/<(\w+)[^>]*\bid="([^"]+)"[^>]*>/g)) { const e = this.doc.createElement(m[1]); e.id = m[2]; this.append(e); }
  }
  getElementById(id) { return this.walk().find(e => e.id === id) || null; }
  walk() { return this.children.flatMap(c => [c, ...c.walk()]); }
  matches(selector) {
    const splitTopLevel = (str, sep) => {
      const parts = [];
      let cur = '', quote = null, bracket = 0;
      for (let i = 0; i < str.length; i++) {
        const ch = str[i];
        if (quote) { cur += ch; if (ch === quote && str[i - 1] !== '\\') quote = null; continue; }
        if (ch === '"' || ch === "'") { quote = ch; cur += ch; continue; }
        if (ch === '[') { bracket++; cur += ch; continue; }
        if (ch === ']' && bracket > 0) { bracket--; cur += ch; continue; }
        if (!bracket && ch === sep) { if (cur.trim()) parts.push(cur.trim()); cur = ''; continue; }
        cur += ch;
      }
      if (cur.trim()) parts.push(cur.trim());
      return parts;
    };
    const matchCompound = (el, compound) => {
      if (!el || el.nodeType !== 1 || el.tagName === 'SHADOW-ROOT') return false;
      const simple = compound.match(/^(\*|[a-z][\w-]*)?((?:#[\w-]+|\.[\w-]+|\[[\w-]+(?:[\^$*~|]?=(?:"[^"]*"|'[^']*'|[^\s\]]+)(?:\s+[is])?)?\])*)$/i);
      if (!simple) return false;
      if (simple[1] && simple[1] !== '*' && el.tagName.toLowerCase() !== simple[1].toLowerCase()) return false;
      const classes = String(el.className ?? el.attributes.class ?? '').split(/\s+/).filter(Boolean);
      for (const [, id, cls, name, op, dq, sq, uq, flag] of simple[2].matchAll(/#([\w-]+)|\.([\w-]+)|\[([\w-]+)(?:([\^$*~|]?=)(?:"([^"]*)"|'([^']*)'|([^\s\]]+))(?:\s+([is]))?)?\]/gi)) {
        if (id) { if ((el.id ?? el.attributes.id) !== id) return false; continue; }
        if (cls) { if (!classes.includes(cls)) return false; continue; }
        let actual;
        if (name === 'type') actual = el.type ?? el.attributes.type;
        else if (name === 'id') actual = el.id ?? el.attributes.id;
        else if (name === 'hidden') actual = el.hidden === true ? '' : el.hidden === false ? null : el.attributes.hidden;
        else if (name === 'disabled') actual = el.disabled === true ? '' : el.attributes.disabled;
        else actual = el.attributes[name];
        if (actual == null) return false;
        if (!op) continue;
        let a = String(actual), v = dq ?? sq ?? uq ?? '';
        if (flag?.toLowerCase() === 'i') { a = a.toLowerCase(); v = v.toLowerCase(); }
        if (op === '=' && a !== v || op === '^=' && !a.startsWith(v) || op === '$=' && !a.endsWith(v) || op === '*=' && !a.includes(v)
          || op === '~=' && !a.trim().split(/\s+/).includes(v) || op === '|=' && a !== v && !a.startsWith(v + '-')) return false;
      }
      return true;
    };
    const tokenizeChain = sel => {
      const tokens = [];
      let cur = '', quote = null, bracket = 0, pendingSpace = false;
      for (let i = 0; i < sel.length; i++) {
        const ch = sel[i];
        if (quote) { cur += ch; if (ch === quote && sel[i - 1] !== '\\') quote = null; continue; }
        if (ch === '"' || ch === "'") { if (pendingSpace && cur) { tokens.push(cur, ' '); cur = ''; } pendingSpace = false; quote = ch; cur += ch; continue; }
        if (ch === '[') { if (pendingSpace && cur) { tokens.push(cur, ' '); cur = ''; } pendingSpace = false; bracket++; cur += ch; continue; }
        if (ch === ']' && bracket > 0) { bracket--; cur += ch; continue; }
        if (!bracket && ch === '>') { if (cur) { tokens.push(cur); cur = ''; } tokens.push('>'); pendingSpace = false; continue; }
        if (!bracket && /\s/.test(ch)) { if (cur) pendingSpace = true; continue; }
        if (pendingSpace) {
          if (cur && tokens.at(-1) !== '>') tokens.push(cur, ' ');
          else if (cur) tokens.push(cur);
          cur = ''; pendingSpace = false;
        }
        cur += ch;
      }
      if (cur) tokens.push(cur);
      return tokens;
    };
    const matchChain = (el, tokens, idx) => {
      if (!matchCompound(el, tokens[idx])) return false;
      if (idx === 0) return true;
      const comb = tokens[idx - 1];
      if (comb === '>') return matchChain(el.parentNode, tokens, idx - 2);
      let p = el.parentNode;
      while (p) {
        if (matchChain(p, tokens, idx - 2)) return true;
        p = p.parentNode;
      }
      return false;
    };
    return splitTopLevel(selector.trim(), ',').some(sel => {
      const tokens = tokenizeChain(sel);
      return tokens.length > 0 && matchChain(this, tokens, tokens.length - 1);
    });
  }
  compareDocumentPosition(other) {
    let top = this; while (top.parentNode) top = top.parentNode;
    const order = [top, ...top.walk()];
    return order.indexOf(other) > order.indexOf(this) ? 4 : 2;
  }
  getClientRects() { return this.hidden ? [] : [{}]; }
  get previousElementSibling() { const list = this.parentNode?.children.filter(c => c.nodeType === 1) || []; return list[list.indexOf(this) - 1] || null; }
  querySelectorAll(selector) {
    const out = [];
    for (const e of this.walk()) if (e.matches(selector)) out.push(e);
    return out;
  }
  querySelector(selector) { return this.querySelectorAll(selector)[0] || null; }
  closest(selector) { let e = this; while (e) { if (e.matches(selector)) return e; e = e.parentNode; } return null; }
  contains(other) { return other === this || this.walk().includes(other); }
  addEventListener(type, fn) { (this.listeners[type] ??= []).push(fn); }
  removeEventListener(type, fn) { this.listeners[type] = (this.listeners[type] || []).filter(f => f !== fn); }
  dispatchEvent(event) { event.target ??= this; for (const f of this.listeners[event.type] || []) f(event); this['on' + event.type]?.(event); return !event.defaultPrevented; }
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
function harness({ store = memoryStore(), localStorage } = {}) {
  const doc = { clicked: [], queries: [], activeElement: null, documentElement: { clientWidth: 1440 }, createElement(tag) { return new Element(tag, doc); }, createTextNode(t) { const e = new Element('#text', doc); e.textContent = t; return e; } };
  doc.body = new Element('body', doc); doc.getElementById = id => doc.body.getElementById(id);
  doc.querySelectorAll = selector => { doc.queries.push(selector); return doc.body.querySelectorAll(selector); };
  doc.querySelector = selector => doc.querySelectorAll(selector)[0] || null;
  doc.createRange = () => ({ node: null, selectNodeContents(node) { this.node = node; } });
  const blobs = [], clipboards = [], pickers = [];
  const window = { innerHeight: 900, addEventListener() {}, removeEventListener() {}, getSelection: () => ({ toString: () => '' }), showDirectoryPicker: async () => { if (!pickers.length) throw Error('No test picker result'); return pickers.shift(); } };
  let agentListener = null;
  const tabListeners = { activated: [], updated: [], removed: [] };
  const chrome = {
    runtime: { id: 'test', onMessage: { addListener(fn) { agentListener = fn; } } },
    storage: { local: localStorage },
    tabs: { query: async () => [{ id: 1, url: 'https://chatgpt.com/' }], get: async () => ({ id: 1, url: 'https://chatgpt.com/' }),
      sendMessage: (tabId, msg) => new Promise((resolve, reject) => { if (!agentListener) return reject(Error('No receiver')); agentListener(msg, { id: 'test' }, resolve); }),
      onActivated: { addListener: fn => tabListeners.activated.push(fn) },
      onUpdated: { addListener: fn => tabListeners.updated.push(fn) },
      onRemoved: { addListener: fn => tabListeners.removed.push(fn) } },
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
  return { doc, root, context, store, blobs, clipboards, pickers, get, click, status, link, preview, settle, tabListeners, parse: context.__test.parse, lineDiff: context.__test.lineDiff };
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
  assert.equal(promptFs.onlyRequests('READ_FILE: a.js\nconsole.log(1)'), false);
  assert.equal(promptFs.fileRequests(Array.from({ length: 30 }, (_, i) => 'READ_FILE: f' + i + '.js').join('\n')).length, 20);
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

test('scan handles multi-MB repos and ~250 KB source files while keeping 2 MB send guard', async () => {
  const big = 'x\n'.repeat(120_000); // 240 KB, above old 200 KB cap
  const files = {};
  for (let i = 0; i < 10; i++) files[`release/chunk_${i}.json`] = '0'.repeat(240_000);
  files['src/engine.py'] = big + 'def target():\n    return 1\n';
  const h = harness(), dir = new Directory('repo', files);
  await h.link(dir);
  const rows = h.get('files').children;
  assert.equal(rows.length, 11);
  const targetRow = rows.find(row => row.textContent.includes('src/engine.py'));
  assert.ok(targetRow, 'src/engine.py should still be indexed after > 2 MB of release files');
  targetRow.children[0].children[0].checked = true;
  await h.click('copy');
  assert.match(h.clipboards.at(-1), /def target\(\):/);
  // Apply a SEARCH/REPLACE edit to the 240 KB file.
  h.get('source').value = '```python\nFILE: src/engine.py\n<<<<<<< SEARCH\ndef target():\n    return 1\n=======\ndef target():\n    return 2\n>>>>>>> REPLACE\n```';
  await h.click('preview');
  for (const box of h.get('changes').querySelectorAll('input')) if (!box.disabled) box.checked = true;
  await h.click('apply');
  assert.match(dir.shared.files.get('src/engine.py'), /return 2/);
  // Rescan, then verify selecting > 2 MB at once is still blocked at send time.
  await h.click('scan');
  await h.click('select-all');
  await h.click('copy');
  assert.match(h.status(), /exceeds 2 MB/);
});

function agentHarness({ url = 'https://aistudio.google.com/prompts/test', build, MutationObserver } = {}) {
  const doc = {
    clicked: [], queries: [], activeElement: null, listeners: {},
    createElement(tag) { return tag.toLowerCase() === 'textarea' ? new HTMLTextAreaElement(doc) : new Element(tag, doc); },
    createTextNode(t) { const e = new Element('#text', doc); e.textContent = t; return e; },
    addEventListener(type, fn) { (this.listeners[type] ??= []).push(fn); },
    removeEventListener(type, fn) { this.listeners[type] = (this.listeners[type] || []).filter(f => f !== fn); }
  };
  class HTMLTextAreaElement extends Element {
    constructor(d) { super('textarea', d); delete this.value; this.maxLength = -1; }
    setSelectionRange(start, end) { this.selectionStart = start; this.selectionEnd = end; }
  }
  Object.defineProperty(HTMLTextAreaElement.prototype, 'value', {
    get() { return this._taValue ?? ''; },
    set(v) { this._taValue = String(v ?? ''); },
    configurable: true
  });
  doc.documentElement = new Element('html', doc);
  doc.body = new Element('body', doc);
  doc.documentElement.append(doc.body);
  doc.getElementById = id => doc.documentElement.getElementById(id);
  doc.querySelectorAll = selector => { doc.queries.push(selector); return doc.documentElement.querySelectorAll(selector); };
  doc.querySelector = selector => doc.querySelectorAll(selector)[0] || null;
  doc.createRange = () => ({ node: null, selectNodeContents(n) { this.node = n; }, collapse() {} });
  const el = (tag, attrs = {}, ...kids) => {
    const e = doc.createElement(tag);
    for (const [k, v] of Object.entries(attrs)) {
      if (k === 'class') e.className = v;
      else if (k === 'value') e.value = v;
      else if (k === 'disabled') e.disabled = !!v;
      else e.setAttribute(k, v);
    }
    e.append(...kids);
    return e;
  };
  build?.(doc.body, el, doc);
  let agentListener = null;
  const parsedUrl = new URL(url);
  class Event { constructor(type, attrs) { this.type = type; this.defaultPrevented = false; Object.assign(this, attrs); } preventDefault() { this.defaultPrevented = true; } stopPropagation() {} stopImmediatePropagation() {} }
  class InputEvent extends Event {}
  class KeyboardEvent extends Event {}
  const context = {
    document: doc,
    window: { getSelection: () => ({ removeAllRanges() {}, addRange() {}, isCollapsed: true, toString: () => '' }) },
    location: { hostname: parsedUrl.hostname, href: parsedUrl.href },
    chrome: { runtime: { id: 'test', onMessage: { addListener(fn) { agentListener = fn; } } } },
    Element, HTMLTextAreaElement, Event, InputEvent, KeyboardEvent,
    getComputedStyle: node => ({
      visibility: node.style?.visibility || 'visible',
      display: node.style?.display || (node.hidden ? 'none' : 'block'),
      opacity: node.style?.opacity || '1'
    }),
    console, TextEncoder, TextDecoder, Map, Set, WeakMap, JSON, Math, Object, Array, String, Number, Error, Promise,
    setTimeout, clearTimeout, setInterval, clearInterval,
    ...(MutationObserver ? { MutationObserver } : {})
  };
  vm.createContext(context);
  vm.runInContext(agentScript, context);
  const send = msg => new Promise(resolve => {
    assert.ok(agentListener, 'agentListener must be registered');
    agentListener({ to: 'prompt-fs-agent', ...msg }, { id: 'test' }, res => resolve(JSON.parse(JSON.stringify(res))));
  });
  return { doc, el, context, send, promptFs: context.promptFs };
}

test('VM Element.matches supports *, case-insensitive attribute flags, descendant/child combinators, and comma lists', () => {
  const h = harness();
  const root = h.doc.createElement('ms-chat-turn');
  const container = h.doc.createElement('div'); container.className = 'chat-turn-container model';
  const wrapper = h.doc.createElement('ms-prompt-input-wrapper');
  const ta = h.doc.createElement('textarea'); ta.setAttribute('aria-label', 'Type your Prompt here');
  const badge = h.doc.createElement('span'); badge.id = 'prompt-fs';
  wrapper.append(ta); container.append(wrapper); root.append(container, badge);
  h.doc.body.append(root);
  assert.equal(ta.matches('*'), true);
  assert.equal(ta.matches('textarea[aria-label*="prompt" i]'), true);
  assert.equal(ta.matches('textarea[aria-label*="PROMPT" i]'), true);
  assert.equal(ta.matches('ms-prompt-input-wrapper textarea'), true);
  assert.equal(ta.matches('ms-chat-turn > .chat-turn-container.model'), false);
  assert.equal(container.matches('ms-chat-turn > .chat-turn-container.model'), true);
  assert.equal(badge.matches('#prompt-fs, [hidden], [aria-hidden="true"]'), true);
  assert.ok(ta.closest('form, ms-prompt-input-wrapper, [data-testid*="composer"]') === wrapper);
  assert.equal(h.doc.querySelectorAll('*').includes(ta), true);
});

test('agent sub-harness: fill() enforces rejectNonEmptyDraft unconditionally and autoSend waits for submitChatBox', async () => {
  let runBtn, ta, clicks = 0, keydowns = [];
  const a = agentHarness({
    url: 'https://aistudio.google.com/prompts/test',
    build(body, el) {
      runBtn = el('button', { 'aria-label': 'Run', disabled: true }, 'Run');
      runBtn.onclick = () => { clicks++; };
      ta = el('textarea', { 'aria-label': 'Prompt input' });
      ta.addEventListener('keydown', ev => keydowns.push(ev));
      body.append(
        el('button', { 'aria-label': 'Feedback' }, 'Thumb'),
        el('ms-prompt-input-wrapper', {}, ta, el('ms-run-button', {}, runBtn))
      );
    }
  });
  // Non-empty draft is blocked unconditionally, even if draft already includes prompt.
  ta.value = 'already has my prompt text';
  let res = await a.send({ type: 'fill', prompt: 'my prompt', autoSend: true, rejectNonEmptyDraft: true });
  assert.deepEqual(res, { ok: false, draftBlocked: true });
  assert.equal(ta.value, 'already has my prompt text');
  assert.equal(clicks, 0);

  // Manual fill (autoSend: false) appends MY TASK: marker.
  ta.value = '';
  res = await a.send({ type: 'fill', prompt: 'INITIAL_CTX', autoSend: false });
  assert.equal(res.ok, true);
  assert.match(ta.value, /INITIAL_CTX\n\nMY TASK: $/);
  assert.equal(clicks, 0);

  // Auto-send skips MY TASK: marker and waits briefly for disabled Run button to enable.
  ta.value = '';
  runBtn.disabled = true;
  setTimeout(() => { runBtn.disabled = false; }, 25);
  res = await a.send({ type: 'fill', prompt: 'FOLLOWUP_CTX', autoSend: true, rejectNonEmptyDraft: true });
  assert.equal(res.ok, true);
  assert.equal(res.sent, true);
  assert.equal(clicks, 1);
  assert.doesNotMatch(ta.value, /MY TASK:/);

  // When Run button stays disabled, submitChatBox falls back to Ctrl+Enter keydown on AI Studio.
  ta.value = '';
  runBtn.disabled = true;
  keydowns = [];
  res = await a.send({ type: 'fill', prompt: 'FALLBACK_CTX', autoSend: true, rejectNonEmptyDraft: true });
  assert.ok(keydowns.some(k => k.key === 'Enter' && k.ctrlKey === true));
  assert.ok(res.ok === true || res.sendFailed === true);

  // Windows CRLF line endings normalized to LF by HTML <textarea> must NOT false-fail verification.
  ta.value = '';
  runBtn.disabled = false;
  const origDesc = Object.getOwnPropertyDescriptor(a.context.HTMLTextAreaElement.prototype, 'value');
  Object.defineProperty(a.context.HTMLTextAreaElement.prototype, 'value', {
    configurable: true,
    get() { return origDesc.get.call(this); },
    set(v) { origDesc.set.call(this, String(v).replace(/\r\n?/g, '\n')); }
  });
  try {
    res = await a.send({ type: 'fill', prompt: 'FILE: win.txt\r\nline1\r\nline2', autoSend: true, rejectNonEmptyDraft: true });
    assert.deepEqual(res, { ok: true, sent: true });
    assert.equal(ta.value, 'FILE: win.txt\nline1\nline2');
    assert.equal(clicks, 2);
  } finally {
    Object.defineProperty(a.context.HTMLTextAreaElement.prototype, 'value', origDesc);
  }
});

test('agent deduplicates the raw refill payload and compares the complete recovery draft locally', async () => {
  let box;
  const a = agentHarness({ build(body, el) {
    box = el('textarea', { 'aria-label': 'Prompt input' });
    body.append(el('ms-prompt-input-wrapper', {}, box));
  } });
  const raw = 'Task and editable notes\n\nCOLAB SANDBOX (prompt-fs):\nKeep this note.\nEND COLAB SANDBOX';
  const first = raw + '\n\n' + 'Last observed status '.repeat(20);
  const latest = raw + '\n\nFresh status';
  const fill = (prompt) => a.send({ type: 'fill', prompt, rawPromptLength: raw.length, appendTaskMarker: false });
  assert.equal((await fill(first)).ok, true);
  const status = await a.send({ type: 'status', draftCandidate: first });
  assert.equal(status.draftText.length, 300);
  assert.equal(status.draftMatches, true);
  assert.equal((await a.send({ type: 'status', draftCandidate: first.trim() + ' edited' })).draftMatches, false);
  assert.deepEqual(await fill(latest), { already: true });
  assert.equal(box.value, first);
  box.value = '';
  assert.equal((await fill(latest)).ok, true);
  assert.equal(box.value, latest);
  // Stale already-sent draft matching lastSentCandidate is detected and cleared only on exact match.
  assert.equal((await a.send({ type: 'status', lastSentCandidate: latest + ' edited' })).draftMatchesLastSent, false);
  assert.equal((await a.send({ type: 'clearDraft', expected: latest + ' edited' })).cleared, false);
  assert.equal(box.value, latest);
  assert.equal((await a.send({ type: 'status', lastSentCandidate: latest })).draftMatchesLastSent, true);
  assert.equal((await a.send({ type: 'clearDraft', expected: latest })).cleared, true);
  assert.equal(box.value, '');
});

test('agent sub-harness: status handles prose-only replies, newest user turns, and readTokenUsage excludes chat replies', async () => {
  // 1. Primary AI Studio token selector + prose-only completion + decoy inside chat turn.
  const a1 = agentHarness({
    url: 'https://aistudio.google.com/prompts/test',
    build(body, el) {
      body.append(
        el('header', {}, el('ms-token-count', {}, '412,350 / 1,048,576')),
        el('ms-chat-turn', {}, el('div', { class: 'chat-turn-container user' }, 'PROJECT FILES:\nFILE: a.js\nMY TASK: Audit security')),
        el('ms-chat-turn', {}, el('div', { class: 'chat-turn-container model' },
          el('p', {}, 'Audit complete: no issues found. Ignoring 999,999 / 1,000,000 decoy.'))),
        el('ms-prompt-input-wrapper', {}, el('textarea', { 'aria-label': 'Prompt' }))
      );
    }
  });
  assert.equal(a1.promptFs.parseTokenNumber('142,350'), 142350);
  assert.equal(a1.promptFs.parseTokenNumber('1,048,576'), 1048576);
  assert.equal(a1.promptFs.parseTokenNumber('850k'), 850000);
  assert.equal(a1.promptFs.parseTokenNumber('1.05M'), 1050000);

  const s1 = await a1.send({ type: 'status', inventoryPaths: ['a.js'] });
  assert.equal(s1.generating, false);
  assert.equal(s1.hasReply, true);
  assert.deepEqual(s1.requests, []);
  assert.deepEqual(s1.files, []);
  assert.equal(s1.originalTask, 'Audit security');
  assert.deepEqual(s1.tokenUsage, { used: 412350, limit: 1048576, source: 'page' });
  assert.equal(s1.draftNonEmpty, false);
  assert.ok(s1.replyFingerprint);

  // 2. Fallback scan ignores #prompt-fs, ms-chat-turn, and pre>code decoys; newest user turn sets generating: true.
  const a2 = agentHarness({
    url: 'https://aistudio.google.com/prompts/test',
    build(body, el) {
      body.append(
        el('div', { class: 'toolbar' }, el('span', {}, '142,000 / 1,000,000')),
        el('div', { id: 'prompt-fs' }, '900,000 / 1,000,000'),
        el('ms-chat-turn', {}, el('div', { class: 'chat-turn-container user' }, 'MY TASK: Check auth')),
        el('ms-chat-turn', {}, el('div', { class: 'chat-turn-container model' },
          el('p', {}, '950,000 / 1,000,000'),
          el('pre', {}, el('code', {}, '980,000 / 1,000,000')))),
        el('ms-chat-turn', {}, el('div', { class: 'chat-turn-container user' }, 'Follow-up prompt'))
      );
    }
  });
  assert.deepEqual(JSON.parse(JSON.stringify(a2.promptFs.readTokenUsage(a2.doc))), { used: 142000, limit: 1000000, source: 'page' });
  const s2 = await a2.send({ type: 'status', inventoryPaths: [] });
  assert.equal(s2.generating, true);
  assert.equal(s2.hasReply, false);
  assert.equal(s2.originalTask, 'Check auth');
  assert.deepEqual(s2.tokenUsage, { used: 142000, limit: 1000000, source: 'page' });

  // 3. No page counter falls back to estimated token usage.
  const a3 = agentHarness({
    url: 'https://aistudio.google.com/prompts/test',
    build(body, el) {
      body.append(el('ms-chat-turn', {}, el('div', { class: 'chat-turn-container user' }, 'MY TASK: ' + 'x'.repeat(400))));
    }
  });
  const s3 = await a3.send({ type: 'status', inventoryPaths: [] });
  assert.equal(s3.hasReply, false);
  assert.equal(s3.tokenUsage.source, 'estimated');
  assert.ok(s3.tokenUsage.used >= 100);

  // 4. AI Studio top-bar single count ("143,390 tokens") + plain "Stop" button.
  const a4 = agentHarness({
    url: 'https://aistudio.google.com/prompts/test',
    build(body, el) {
      body.append(
        el('div', { class: 'top-bar' },
          el('span', {}, 'Final Bug Hunt Cleanup Pass'),
          el('span', {}, '143,390 tokens')),
        el('aside', {},
          el('button', {}, 'Add stop sequence'),
          el('p', {}, 'Up to 1,048,576. Responses beyond 65,536 tokens continue automatically in multiple parts.')),
        el('ms-chat-turn', {}, el('div', { class: 'chat-turn-container user' }, 'MY TASK: Audit')),
        el('ms-chat-turn', {}, el('div', { class: 'chat-turn-container model' }, 'Thinking...')),
        el('button', {}, 'Stop')
      );
    }
  });
  const s4 = await a4.send({ type: 'status', inventoryPaths: [] });
  assert.deepEqual(s4.tokenUsage, { used: 143390, limit: 1000000, source: 'page' });
  assert.equal(s4.generating, true);

  // Without the Stop button ("Add stop sequence" alone must NOT trigger generating,
  // but a Thinking...-only model turn MUST still report generating: true).
  a4.doc.body.children.pop();
  const s4Thinking = await a4.send({ type: 'status', inventoryPaths: [] });
  assert.equal(s4Thinking.generating, true);

  // Once the model outputs actual content (and Stop is gone), generating becomes false.
  a4.doc.body.children[3].children[0].textContent = 'Audit complete.';
  const s4Done = await a4.send({ type: 'status', inventoryPaths: [] });
  assert.equal(s4Done.generating, false);
  assert.equal(s4Done.hasReply, true);

  // Material icon ligature inside Stop button ("progress_activity\nStop") MUST trigger generating.
  const matStop = a4.doc.createElement('button');
  const matIcon = a4.doc.createElement('span');
  matIcon.setAttribute('class', 'material-symbols-outlined');
  matIcon.textContent = 'progress_activity';
  matStop.append(matIcon, '\nStop');
  a4.doc.body.append(matStop);
  const s4MatStop = await a4.send({ type: 'status', inventoryPaths: [] });
  assert.equal(s4MatStop.generating, true);

  // Inline concatenated icon + label ("progress_activityStop" with no space/newline) MUST trigger generating.
  a4.doc.body.children.pop();
  const inlineStop = a4.doc.createElement('button');
  const inlineIcon = a4.doc.createElement('span');
  inlineIcon.textContent = 'progress_activity';
  const inlineLabel = a4.doc.createElement('span');
  inlineLabel.textContent = 'Stop';
  inlineStop.append(inlineIcon, inlineLabel);
  a4.doc.body.append(inlineStop);
  const s4InlineStop = await a4.send({ type: 'status', inventoryPaths: [] });
  assert.equal(s4InlineStop.generating, true);

  // Model turn with "Model · 12:24 AM\nThought" (header + thought-only, no answer body yet) MUST trigger generating.
  a4.doc.body.children.pop();
  a4.doc.body.children[3].children[0].textContent = 'Model · 12:24 AM\nThought';
  const s4ThoughtOnly = await a4.send({ type: 'status', inventoryPaths: [] });
  assert.equal(s4ThoughtOnly.generating, true);

  // Background task button outside ms-run-button (e.g. AI Studio sidebar "3 of 4 done" with progress_activity/spinner) MUST NOT trigger generating.
  a4.doc.body.children[3].children[0].textContent = 'READ_FILE: src/app.js';
  const bgBtn = a4.doc.createElement('button');
  const bgIcon = a4.doc.createElement('span');
  bgIcon.textContent = 'progress_activity';
  bgBtn.append(bgIcon, '3 of 4 done', a4.doc.createElement('mat-progress-spinner'));
  a4.doc.body.append(bgBtn);
  const s4BgTask = await a4.send({ type: 'status', inventoryPaths: [] });
  assert.equal(s4BgTask.generating, false);

  // Unrelated button whose aria-label sentence contains the word "stop" (e.g. a chat history title) MUST NOT trigger generating.
  a4.doc.body.children.pop();
  const titleBtn = a4.doc.createElement('button');
  titleBtn.setAttribute('aria-label', 'you youb is to now stop and ma');
  titleBtn.textContent = 'History item';
  a4.doc.body.append(titleBtn);
  const s4TitleStop = await a4.send({ type: 'status', inventoryPaths: [] });
  assert.equal(s4TitleStop.generating, false);
});

const tick = async h => { for (let i = 0; i < 6; i++) await h.settle(); };
const startAuto = async h => {
  const toggle = h.get('auto-toggle');
  toggle.checked = true;
  await toggle.onchange?.({ target: toggle });
  await tick(h);
};

function mockOwnedColab(h, { visibleSessions = sessions => sessions, stopErrors = [], replies = {} } = {}) {
  const calls = [];
  let receive;
  let sessions = [{ owned: true, name: 'pfs-project', profile: 't4', status: 'running', startedAt: '2026-12-19T20:00:00Z' }];
  h.context.setInterval ??= () => 1;
  h.context.clearInterval = () => {};
  h.context.chrome.runtime.connectNative = () => ({
    onMessage: { addListener(fn) { receive = fn; } },
    onDisconnect: { addListener() {} },
    postMessage(msg) {
      calls.push(msg);
      const override = replies[msg.action]?.(msg);
      if (override?.then) {
        override.then(value => receive({ id: msg.id, ok: true, ...value }));
        return;
      }
      if (override) return receive({ id: msg.id, ok: true, ...override });
      if (msg.action === 'colabStop') {
        const errors = stopErrors.shift();
        if (errors) return receive({ id: msg.id, ok: false, stopped: [], errors });
        sessions = [];
      }
      const listed = visibleSessions(sessions);
      const result = msg.action === 'colabStart' ? { reused: true, session: 'pfs-project' }
        : msg.action === 'colabStatus' ? { installed: true, signedIn: true, sessions: listed, usage: { active: listed.length } }
        : {};
      receive({ id: msg.id, ok: true, ...result });
    }
  });
  h.get('opt-colab').checked = true;
  h.get('opt-colab').onchange();
  return calls;
}

const colabGuidance = /^COLAB:/gm;

test('outgoing Colab guidance uses fresh complete status, tracks sync dirty state, and never includes host account details', async () => {
  const h = harness();
  await h.link(new Directory('project', { 'a.js': 'const quoted = `value`;\n' }));
  h.get('files').querySelectorAll('input')[0].checked = true;
  let now = Date.parse('2026-12-19T20:00:00Z');
  h.context.Date = class extends Date { static now() { return now; } };
  let poll;
  h.context.setInterval = fn => { poll = fn; return 1; };
  let sessions = [{
    owned: true, name: 'pfs-private', profile: 't4', status: 'running',
    endpoint: 'https://private.invalid/vm', startedAt: new Date(now).toISOString()
  }];
  let probe = {};
  const calls = mockOwnedColab(h, {
    replies: {
      colabStatus: () => ({ installed: true, signedIn: true, sessions, usage: { active: sessions.length, balance: 987.65 }, ...probe }),
      colabSync: () => ({ session: 'pfs-private', sizeBytes: 2048 })
    }
  });
  const copy = async () => { await h.click('copy'); return h.clipboards.at(-1); };
  let output = await copy();
  assert.match(output, /Status: running \(t4; not synced yet — run COLAB_SYNC before remote repo jobs\) @ 2026-12-19T20:00:00\.000Z\./);
  assert.match(output, /FILE: a\.js\nconst quoted = `value`;/);
  assert.match(output, /COLAB_SYNC.*\/content\/work/);
  assert.match(output, /first line inside the fence/);
  assert.match(output, /Auto-start profiles: cpu, cpu-highmem, t4/);
  assert.doesNotMatch(output, /pfs-private|private\.invalid|987\.65|Colab sandbox available|Colab available \(auto-start/);
  assert.doesNotMatch(output, /^\s*(?:COLAB_START:|COLAB_SYNC\s*$|RUN_(?:CMD|CODE)@colab:)/m);
  assert.equal(output.match(colabGuidance).length, 1);

  // Syncing marks /content/work synced; editing local files marks dirty since sync; stopping clears sync state
  await h.click('colab-sync');
  output = await copy();
  assert.match(output, /Status: running \(t4; \/content\/work synced\)/);
  await h.preview([{ path: 'a.js', content: 'const quoted = `updated`;\n' }]);
  await h.click('apply');
  await h.click('scan');
  output = await copy();
  assert.match(output, /Status: running \(t4; local edits since last sync — run COLAB_SYNC before remote repo jobs\)/);

  // Compact 1-line steady-state guidance on follow-up turns (no full Auto-start block)
  const fills = [];
  h.context.chrome.tabs.sendMessage = async (id, msg) => {
    if (msg.type === 'ping') return { ok: true };
    if (msg.type === 'latest') return { replyId: 1, files: [], requests: ['a.js'], execRequests: [] };
    if (msg.type === 'fill') { fills.push(msg); return { ok: true }; }
    throw Error('Unexpected message: ' + msg.type);
  };
  await h.click('latest');
  await h.click('send-requests');
  assert.equal(fills.length, 1);
  assert.match(fills[0].prompt, /\n\nCOLAB: running \(t4; local edits since last sync — run COLAB_SYNC before remote repo jobs\)\.$/);
  assert.doesNotMatch(fills[0].prompt, /Auto-start profiles:/);

  // Syncing resets dirty state; a different owned session does not inherit sync state; transitional owned state is explicit
  await h.click('colab-sync');
  assert.match(await copy(), /Status: running \(t4; \/content\/work synced\)/);
  sessions = [{ owned: true, name: 'pfs-other', profile: 't4', status: 'running', startedAt: new Date(now).toISOString() }];
  poll(); await h.settle();
  const switched = await copy();
  assert.match(switched, /Status: running \(t4; not synced yet/);
  assert.doesNotMatch(switched, /pfs-other/);
  sessions = [{ owned: true, name: 'pfs-other', profile: 't4', status: 'starting' }];
  poll(); await h.settle();
  const transitionalOut = await copy();
  assert.match(transitionalOut, /Status: owned runtime transitional \(starting\)/);
  assert.doesNotMatch(transitionalOut, /pfs-other/);
  sessions = [{ owned: true, name: 'pfs-private', profile: 't4', status: 'running', startedAt: new Date(now).toISOString() }];
  poll(); await h.settle();

  const statusCalls = () => calls.filter(c => c.action === 'colabStatus').length;
  const before = statusCalls();
  now += 46_000;
  assert.match(await copy(), /Status: unverified/);
  assert.equal(statusCalls(), before, 'copy should use the polling cache without a host request');
  sessions = [{ owned: false, name: 'private-foreign' }];
  poll(); await h.settle();
  assert.match(await copy(), /Status: none @/);
  for (const invalid of [{ sessions: undefined }, { sessions: {} }, { usage: { active: 2 } }, { signedIn: false }, { ok: false, error: 'probe failed' }]) {
    probe = invalid;
    poll(); await h.settle();
    assert.match(await copy(), /Status: unverified/);
  }
  h.get('opt-colab').checked = false;
  assert.doesNotMatch(await copy(), colabGuidance);
});

test('relink invalidates Colab guidance until a probe for the new workspace succeeds', async () => {
  const h = harness({ localStorage: {
    async get(key) { return { [key]: { colab: true } }; },
    async set() {}
  } });
  let poll;
  h.context.setInterval = fn => { poll = fn; return 1; };
  await h.settle();
  await h.link(new Directory('first', { 'a.js': 'a()\n' }));
  const pending = [];
  let defer = false;
  const snapshot = {
    installed: true, signedIn: true, usage: { active: 1 },
    sessions: [{ owned: true, status: 'running', startedAt: '2026-12-19T20:00:00Z' }]
  };
  mockOwnedColab(h, { replies: {
    colabStatus: () => defer ? new Promise(resolve => pending.push(resolve)) : snapshot
  } });
  const copy = async () => {
    h.get('files').querySelectorAll('input')[0].checked = true;
    await h.click('copy');
    return h.clipboards.at(-1);
  };
  assert.match(await copy(), /Status: running \(runtime; not synced yet/);
  defer = true;
  poll();
  h.pickers.push(new Directory('second', { 'b.js': 'b()\n' }));
  await h.click('relink');
  assert.equal(pending.length, 2);
  assert.match(await copy(), /Status: unverified/);
  pending[0](snapshot);
  await h.settle();
  assert.match(await copy(), /Status: unverified/);
  pending[1](snapshot);
  await h.settle();
  const fresh = await copy();
  assert.match(fresh, /Status: running \(runtime; not synced yet/);
  assert.match(fresh, /COLAB_SYNC.*\/content\/work/);
  assert.match(fresh, /FILE: b\.js/);
});

test('Colab host rejection reaches manual mixed output and preserves sync ordering and approval', async () => {
  const h = harness();
  await h.link(new Directory('project', { 'a.js': 'a()\n' }));
  h.get('opt-exec').checked = true;
  const calls = mockOwnedColab(h, {
    visibleSessions: () => [],
    replies: { colabSync: () => ({
      ok: false, error: 'Upload failed for pfs-private: https://private.invalid/upload (person@example.com) from C:\\Users\\private\\source to /home/private/work.'
    }) }
  });
  const fills = [];
  h.context.chrome.tabs.sendMessage = async (id, msg) => {
    if (msg.type === 'ping') return { ok: true };
    if (msg.type === 'latest') return {
      replyId: 1, files: [], requests: ['a.js'],
      execRequests: [{ kind: 'colab_sync', code: 'COLAB_SYNC', target: 'colab', lang: 'colab' }]
    };
    assert.equal(msg.type, 'fill');
    fills.push(msg);
    return { ok: true };
  };
  await h.click('latest');
  assert.equal(calls.some(c => c.action === 'colabSync'), false);
  await h.get('exec-list').querySelectorAll('button').find(b => b.textContent === 'Run').click();
  assert.ok(calls.some(c => c.action === 'colabSync'));
  const preview = h.get('exec-batch-output').value;
  assert.match(preview, /EXEC_RESULT \(COLAB COLAB_SYNC, exit code unavailable/);
  assert.match(preview, /STDERR:\n```\nColab sync failed\. The workspace upload failed\./);
  assert.doesNotMatch(preview, colabGuidance);
  await h.click('exec-send-all');
  assert.equal(fills.length, 1);
  assert.equal(fills[0].autoSend, false);
  assert.match(fills[0].prompt, /FILE: a\.js/);
  assert.match(fills[0].prompt, /A failed or skipped step does not prove a result/);
  assert.match(fills[0].prompt, /Order: `COLAB_START:/);
  assert.doesNotMatch(fills[0].prompt, /pfs-private|private\.invalid|person@example\.com|C:\\Users|\/home\/private/);
  assert.equal(fills[0].prompt.slice(fills[0].rawPromptLength).startsWith('\n\nCOLAB:'), true);
  assert.equal(fills[0].prompt.match(colabGuidance).length, 1);
  assert.equal(calls.some(c => c.action === 'colabExec'), false);
});

test('Auto-recover retries the exact composed draft after Colab status expires', async () => {
  const h = harness();
  await h.link(new Directory('project', { 'a.js': 'a()\n' }));
  let now = Date.parse('2026-12-19T20:00:00Z');
  h.context.Date = class extends Date { static now() { return now; } };
  mockOwnedColab(h);
  const fills = [];
  let draftText = '';
  h.context.chrome.tabs.sendMessage = async (id, msg) => {
    if (msg.type === 'ping') return { ok: true };
    if (msg.type === 'status') return {
      hasReply: true, replyId: 1, replyFingerprint: 'retry', replyError: 'Model unavailable', replyErrorType: 'retryable',
      draftNonEmpty: Boolean(draftText), draftText: draftText.slice(0, 300), draftMatches: msg.draftCandidate === draftText
    };
    assert.equal(msg.type, 'fill');
    fills.push(msg);
    draftText = msg.prompt;
    return fills.length === 1 ? { ok: false, sendFailed: true, error: 'Submit did not start generation' } : { ok: true, sent: true };
  };
  h.get('auto-recover-delay').value = '2';
  const recover = async () => {
    h.get('auto-recover').checked = true;
    await h.get('auto-recover').onchange();
    now += 2100;
    await h.context.promptFs.autoStep();
  };
  await recover();
  assert.match(fills[0].prompt, /^continue where you left off\n\nCOLAB: running \(/);
  assert.doesNotMatch(fills[0].prompt, /Auto-start profiles:/);
  assert.equal(h.get('auto-recover').checked, false);
  now += 60_000;
  await recover();
  assert.equal(fills.length, 2);
  assert.equal(fills[1].prompt, fills[0].prompt);
  assert.equal(fills[1].rejectNonEmptyDraft, true);
});

test('guarded Colab start failure reports the host result and never fabricates dependent execution', async () => {
  const h = harness();
  await h.link(new Directory('project', { 'a.js': 'a()\n' }));
  const calls = mockOwnedColab(h, {
    visibleSessions: () => [],
    replies: { colabStart: () => ({ ok: false, error: 'Requested accelerator is unavailable. Log at /home/private/startup.log.' }) }
  });
  h.get('opt-exec-auto').checked = true;
  const fills = [];
  h.context.chrome.tabs.sendMessage = async (id, msg) => {
    if (msg.type === 'ping') return { ok: true };
    if (msg.type === 'status') return {
      hasReply: true, replyId: 1, replyFingerprint: 'colab-failed-start', files: [], requests: ['a.js'],
      execRequests: [
        { kind: 'colab_start', code: 't4', target: 'colab' },
        { kind: 'colab_sync', code: 'COLAB_SYNC', target: 'colab' },
        { kind: 'cmd', code: 'python benchmark.py --label "two words"', target: 'colab' }
      ],
      tokenUsage: { used: 10000, limit: 1000000, source: 'page' }
    };
    assert.equal(msg.type, 'fill');
    fills.push(msg);
    return { ok: true, sent: true };
  };
  await startAuto(h);
  await h.context.promptFs.autoStep();
  await h.context.promptFs.autoStep();
  assert.equal(fills.length, 1);
  assert.equal(fills[0].autoSend, true);
  assert.match(fills[0].prompt, /requested capacity could not be confirmed/);
  assert.doesNotMatch(fills[0].prompt, /\/home\/private|startup\.log/);
  assert.match(fills[0].prompt, /Skipped because the earlier COLAB_START in this batch failed/);
  assert.match(fills[0].prompt, /python benchmark\.py --label "two words"/);
  assert.match(fills[0].prompt, /A failed or skipped step does not prove a result/);
  assert.match(fills[0].prompt, /COLAB_SYNC.*\/content\/work/);
  assert.equal(fills[0].prompt.match(colabGuidance).length, 1);
  assert.equal(calls.filter(c => c.action === 'colabStart').length, 1);
  assert.equal(calls.some(c => c.action === 'colabSync' || c.action === 'colabExec'), false);
});

test('guarded batch skips execution after failed sync and permits standalone Colab commands', async () => {
  const h = harness();
  await h.link(new Directory('project', { 'a.js': 'a()\n' }));
  let transportBroken = false;
  const calls = mockOwnedColab(h, { replies: {
    colabSync: () => ({ ok: false, error: 'Unzip failed in /home/private/staging.' }),
    colabExec: () => {
      if (transportBroken) throw Error('Native port disconnected near /home/private/native-host.');
      return { exitCode: 7, stdout: 'one\ntwo\n', stderr: 'test fixture /home/example/data\n', durationMs: 19 };
    }
  } });
  h.get('opt-exec-auto').checked = true;
  const fills = [];
  let round = 1;
  const command = { kind: 'cmd', code: 'python benchmark.py', target: 'colab' };
  h.context.chrome.tabs.sendMessage = async (id, msg) => {
    if (msg.type === 'ping') return { ok: true };
    if (msg.type === 'status') return {
      hasReply: true, replyId: round, replyFingerprint: 'round-' + round,
      files: [], execRequests: round === 1 ? [{ kind: 'colab_sync', code: 'COLAB_SYNC', target: 'colab' }, command] : [command],
      tokenUsage: { used: 10000, limit: 1000000, source: 'page' }
    };
    assert.equal(msg.type, 'fill');
    fills.push(msg);
    return { ok: true, sent: true };
  };
  await startAuto(h);
  for (let i = 0; i < 3; i++) await h.context.promptFs.autoStep();
  assert.equal(fills.length, 1);
  assert.match(fills[0].prompt, /^EXEC_RESULTS \(2 batch items\):/);
  assert.match(fills[0].prompt, /Workspace extraction failed/);
  assert.match(fills[0].prompt, /Skipped because the earlier COLAB_SYNC in this batch failed/);
  assert.doesNotMatch(fills[0].prompt, /\/home\/private/);
  assert.equal(calls.some(c => c.action === 'colabExec'), false);
  round = 2;
  for (let i = 0; i < 3; i++) await h.context.promptFs.autoStep();
  assert.equal(fills.length, 2);
  assert.equal(calls.filter(c => c.action === 'colabExec').length, 1);
  assert.match(fills[1].prompt, /exit code 7/);
  assert.match(fills[1].prompt, /STDOUT:\n```\none\ntwo\n```/);
  assert.match(fills[1].prompt, /STDERR:\n```\ntest fixture \/home\/example\/data\n```/);
  round = 3;
  transportBroken = true;
  for (let i = 0; i < 3; i++) await h.context.promptFs.autoStep();
  assert.equal(fills.length, 3);
  assert.match(fills[2].prompt, /Colab execution request failed/);
  assert.doesNotMatch(fills[2].prompt, /\/home\/private|native-host/);
});

test('automatic submit failures keep owned Colab on file and wrap-up pauses until explicit Stop', async () => {
  for (const [usedTokens, error] of [
    [10000, 'Submit did not start generation — check Run button.'],
    [850000, 'Could not find an enabled Send/Run button or submit the chat box.']
  ]) {
    const h = harness();
    await h.link(new Directory('project', { 'a.js': 'a()\n' }));
    const calls = mockOwnedColab(h);
    const tab = { id: 1, url: 'https://aistudio.google.com/prompts/test' };
    h.context.chrome.tabs.query = async () => [tab];
    h.context.chrome.tabs.get = async () => tab;
    const fills = [];
    h.context.chrome.tabs.sendMessage = async (tabId, msg) => {
      if (msg.type === 'ping') return { ok: true };
      if (msg.type === 'status') return {
        generating: false, hasReply: true, replyId: 1, replyFingerprint: 'request',
        requests: ['a.js'], files: [], replyText: 'READ_FILE: a.js', originalTask: 'Audit',
        tokenUsage: { used: usedTokens, limit: 1000000, source: 'page' }, draftNonEmpty: false
      };
      assert.equal(msg.type, 'fill');
      fills.push(msg);
      return { ok: false, sendFailed: true, error };
    };
    await startAuto(h);
    await h.context.promptFs.autoStep();
    assert.equal(fills.length, 1);
    assert.equal(fills[0].autoSend, true);
    assert.equal(fills[0].rejectNonEmptyDraft, true);
    assert.match(fills[0].prompt, usedTokens === 850000 ? /HANDOFF_STATE:/ : /FILE: a\.js/);
    assert.equal(h.get('auto-toggle').checked, false);
    assert.match(h.get('auto-meta').textContent, /Paused \(round 0\)/);
    assert.ok(h.status().includes(error));
    assert.deepEqual(calls.filter(c => c.action === 'colabStop'), []);
    assert.equal(h.get('auto-stop').hidden, false);
    await h.click('auto-stop');
    assert.deepEqual(calls.filter(c => c.action === 'colabStop').map(c => [c.ownedAll, c.reason]), [[true, 'auto_paused']]);
  }
});

test('Stop auto handles an empty Colab snapshot and stays retryable after host failure', async () => {
  for (const refreshBeforeStop of [false, true]) {
    const h = harness();
    await h.link(new Directory('project', { 'a.js': 'a()\n' }));
    let showOwned = false;
    let pollColab;
    h.context.setInterval = callback => { pollColab = callback; return 1; };
    const calls = mockOwnedColab(h, {
      visibleSessions: sessions => showOwned ? sessions : [],
      stopErrors: [['pfs-project: temporary stop failure']]
    });
    const tab = { id: 1, url: 'https://aistudio.google.com/prompts/test' };
    h.context.chrome.tabs.query = async () => [tab];
    h.context.chrome.tabs.get = async () => tab;
    h.context.chrome.tabs.sendMessage = async (tabId, msg) => {
      if (msg.type === 'ping') return { ok: true };
      if (msg.type === 'status') return {
        generating: false, hasReply: true, replyId: 1, replyFingerprint: 'request',
        requests: ['a.js'], files: [], replyText: 'READ_FILE: a.js',
        tokenUsage: { used: 10000, limit: 1000000, source: 'page' }, draftNonEmpty: false
      };
      assert.equal(msg.type, 'fill');
      return { ok: false, sendFailed: true, error: 'Submit did not start generation — check Run button.' };
    };
    await startAuto(h);
    assert.equal(h.get('colab-stop').disabled, true);
    assert.equal(h.get('auto-stop').hidden, false);
    assert.equal(calls.some(c => c.action === 'colabStop'), false);
    if (refreshBeforeStop) {
      showOwned = true;
      pollColab();
      await h.settle();
      assert.equal(h.get('colab-stop').disabled, false);
      assert.equal(h.get('auto-stop').hidden, false);
    }
    await h.click('auto-stop');
    assert.match(h.status(), /pfs-project: temporary stop failure/);
    assert.equal(h.get('auto-stop').hidden, false);
    assert.equal(h.get('auto-stop').disabled, false);
    await h.click('auto-stop');
    assert.equal(h.get('auto-stop').hidden, true);
    assert.deepEqual(calls.filter(c => c.action === 'colabStop').map(c => [c.ownedAll, c.all, c.reason]), [
      [true, undefined, 'auto_paused'], [true, undefined, 'auto_paused']
    ]);
  }
});

test('draft blocks, generic fill errors, and turning off Auto-serve still stop owned Colab', async () => {
  for (const fillReply of [
    { ok: false, draftBlocked: true },
    { error: 'Submit did not start generation — check Run button.' },
    null
  ]) {
    const h = harness();
    await h.link(new Directory('project', { 'a.js': 'a()\n' }));
    const calls = mockOwnedColab(h, { visibleSessions: sessions => fillReply ? sessions : [] });
    h.context.chrome.tabs.sendMessage = async (tabId, msg) => {
      if (msg.type === 'ping') return { ok: true };
      if (msg.type === 'status') return {
        generating: !fillReply, hasReply: Boolean(fillReply), replyId: 1, replyFingerprint: 'request',
        requests: ['a.js'], files: [], replyText: 'READ_FILE: a.js',
        tokenUsage: { used: 10000, limit: 1000000, source: 'page' }, draftNonEmpty: false
      };
      assert.equal(msg.type, 'fill');
      return fillReply;
    };
    await startAuto(h);
    if (!fillReply) {
      assert.equal(h.get('auto-toggle').checked, true);
      h.get('auto-toggle').checked = false;
      await h.get('auto-toggle').onchange();
    }
    assert.equal(h.get('auto-toggle').checked, false);
    assert.deepEqual(calls.filter(c => c.action === 'colabStop').map(c => c.reason), ['auto_paused']);
  }
});

test('explicit Stop with an empty Colab snapshot leaves another active tab alone', async () => {
  const h = harness();
  await h.link(new Directory('project', { 'a.js': 'a()\n' }));
  const calls = mockOwnedColab(h, { visibleSessions: () => [] });
  h.get('opt-colab').checked = false;
  const tab = id => ({ id, url: `https://aistudio.google.com/prompts/${id}` });
  let activeTab = 1;
  h.context.chrome.tabs.query = async () => [tab(activeTab)];
  h.context.chrome.tabs.get = async id => tab(id);
  h.context.chrome.tabs.sendMessage = async (tabId, msg) => {
    if (msg.type === 'ping') return { ok: true };
    assert.equal(msg.type, 'status');
    return { generating: true, hasReply: false };
  };
  const view = async id => {
    activeTab = id;
    for (const activate of h.tabListeners.activated) activate({ tabId: id });
    await h.settle();
  };
  await startAuto(h);
  await view(2);
  await startAuto(h);
  await h.click('auto-stop');
  assert.equal(calls.some(c => c.action === 'colabStop'), false);
  await view(1);
  assert.equal(h.get('auto-toggle').checked, true);
  await h.click('auto-stop');
  assert.deepEqual(calls.filter(c => c.action === 'colabStop').map(c => c.ownedAll), [true]);
});

test('failed automatic exec output and post-exec wrap-up keep the result and owned Colab', async () => {
  for (const usedTokens of [10000, 849990]) {
    const h = harness();
    await h.link(new Directory('project', { 'a.js': 'a()\n' }));
    const calls = mockOwnedColab(h);
    h.get('opt-exec-auto').checked = true;
    const fills = [];
    h.context.chrome.tabs.sendMessage = async (tabId, msg) => {
      if (msg.type === 'ping') return { ok: true };
      if (msg.type === 'status') return {
        generating: false, hasReply: true, replyId: 1, replyFingerprint: 'colab-start',
        requests: [], files: [], execRequests: [{ kind: 'colab_start', code: 't4', target: 'colab' }],
        replyText: 'COLAB_START: t4',
        tokenUsage: { used: usedTokens, limit: 1000000, source: 'page' }, draftNonEmpty: false
      };
      assert.equal(msg.type, 'fill');
      fills.push(msg);
      return { ok: false, sendFailed: true, error: 'Submit did not start generation — check Run button.' };
    };
    await startAuto(h);
    await h.context.promptFs.autoStep();
    await h.context.promptFs.autoStep();
    await h.context.promptFs.autoStep();
    assert.deepEqual(calls.filter(c => c.action === 'colabStart').map(c => c.idleMin), [45]);
    assert.equal(fills.length, 1);
    assert.match(fills[0].prompt, usedTokens === 849990 ? /HANDOFF_STATE:/ : /Reusing an owned Colab runtime/);
    assert.match(h.get('exec-batch-output').value, /Reusing an owned Colab runtime/);
    assert.doesNotMatch(fills[0].prompt, /pfs-project/);
    assert.match(h.status(), /Submit did not start generation/);
    assert.equal(h.get('auto-toggle').checked, false);
    assert.deepEqual(calls.filter(c => c.action === 'colabStop'), []);
  }
});

test('Colab starts send a 45-minute default and preserve saved folder and global idle limits', async () => {
  for (const [folderIdle, globalIdle, expected] of [[undefined, undefined, 45], [20, 120, 20], [5, 20, 5], [undefined, 120, 120]]) {
    const prefs = { 'folder:project': { colabIdleMin: folderIdle }, 'settings:global': { colabIdleMin: globalIdle } };
    const localStorage = {
      async get(key) { return { [key]: snapshot(prefs[key]) }; },
      async set(values) { Object.assign(prefs, snapshot(values)); }
    };
    const h = harness({ localStorage });
    await h.settle();
    await h.link(new Directory('project', { 'a.js': 'a()\n' }));
    assert.equal(h.get('set-colabIdleMin').value, String(globalIdle ?? 45));
    assert.equal(h.get('colab-idle-min').value, String(expected));
    const calls = mockOwnedColab(h);
    await h.settle();
    await h.click('colab-start');
    assert.deepEqual(calls.filter(c => c.action === 'colabStart').map(c => c.idleMin), [expected]);
    assert.equal(prefs['folder:project'].colabIdleMin, expected);
  }
});

test('auto-serve completes multi-round READ_FILE loop and stages final edits without auto-writing', async () => {
  const dir = new Directory('project', { 'main.js': 'main\n', 'a.js': 'const a = 1;\n', 'b.js': 'const b = 2;\n' });
  const h = harness();
  await h.link(dir);
  assert.equal(h.get('auto-threshold').value, '850');

  const replies = [
    { generating: false, hasReply: true, replyId: 1, replyFingerprint: 'r1', requests: ['a.js'], files: [], replyText: 'READ_FILE: a.js', originalTask: 'Fix bug', tokenUsage: { used: 10000, limit: 1000000, source: 'page' }, draftNonEmpty: false },
    { generating: false, hasReply: true, replyId: 2, replyFingerprint: 'r2', requests: ['b.js'], files: [], replyText: 'READ_FILE: b.js', originalTask: 'Fix bug', tokenUsage: { used: 20000, limit: 1000000, source: 'page' }, draftNonEmpty: false },
    { generating: false, hasReply: true, replyId: 3, replyFingerprint: 'r3', requests: [], files: [{ path: 'a.js', content: 'const a = 42;\n' }], replyText: 'Done', originalTask: 'Fix bug', tokenUsage: { used: 30000, limit: 1000000, source: 'page' }, draftNonEmpty: false }
  ];
  let idx = 0;
  const fills = [];
  h.context.chrome.tabs.sendMessage = async (tabId, msg) => {
    if (msg.type === 'ping') return { ok: true };
    if (msg.type === 'status') return replies[Math.min(idx, replies.length - 1)];
    if (msg.type === 'fill') { fills.push(msg); idx++; return { ok: true, sent: true }; }
    if (msg.type === 'latest') return { files: replies[2].files, requests: [], replyId: 3 };
    throw Error('Unexpected message: ' + msg.type);
  };

  await startAuto(h);
  assert.equal(fills.length, 1);
  assert.equal(fills[0].autoSend, true);
  assert.equal(fills[0].rejectNonEmptyDraft, true);
  assert.match(fills[0].prompt, /FILE: a\.js/);

  await h.context.promptFs.autoStep();
  await tick(h);
  assert.equal(fills.length, 2);
  assert.match(fills[1].prompt, /FILE: b\.js/);

  await h.context.promptFs.autoStep();
  await tick(h);
  // First poll with 0 requests waits for settle confirmation (stays checked).
  assert.equal(h.get('auto-toggle').checked, true);
  await h.context.promptFs.autoStep();
  await tick(h);
  assert.equal(h.get('auto-toggle').checked, true);
  await h.context.promptFs.autoStep();
  await tick(h);
  assert.equal(h.get('auto-toggle').checked, false);
  assert.equal(h.get('review-pane').hidden, false);
  assert.equal(dir.shared.files.get('a.js'), 'const a = 1;\n');
  assert.match(h.get('auto-meta').textContent, /30k|tok/i);
  await h.click('write');
  assert.equal(dir.shared.files.get('a.js'), 'const a = 42;\n');
});

test('auto-serve does not prematurely stop when a streaming reply flushes READ_FILE lines on the next poll', async () => {
  const dir = new Directory('project', { 'a.js': 'const a = 1;\n' });
  const h = harness();
  await h.link(dir);
  const statuses = [
    { generating: false, hasReply: true, replyId: 1, replyFingerprint: 'partial1', requests: [], files: [], replyText: 'Requesting Batch 6:', originalTask: 'Audit', tokenUsage: { used: 221982, limit: 1000000, source: 'page' }, draftNonEmpty: false },
    { generating: false, hasReply: true, replyId: 1, replyFingerprint: 'full1', requests: ['a.js'], files: [], replyText: 'Requesting Batch 6:\nREAD_FILE: a.js', originalTask: 'Audit', tokenUsage: { used: 221982, limit: 1000000, source: 'page' }, draftNonEmpty: false }
  ];
  let pollIdx = 0;
  const fills = [];
  h.context.chrome.tabs.sendMessage = async (tabId, msg) => {
    if (msg.type === 'ping') return { ok: true };
    if (msg.type === 'status') return statuses[Math.min(pollIdx++, statuses.length - 1)];
    if (msg.type === 'fill') { fills.push(msg); return { ok: true, sent: true }; }
    throw Error('Unexpected message: ' + msg.type);
  };
  await startAuto(h);
  // Poll 1 saw partial text with 0 requests -> stays checked, does not stop.
  assert.equal(h.get('auto-toggle').checked, true);
  assert.equal(fills.length, 0);
  // Poll 2 sees the rendered READ_FILE line -> sends a.js and stays checked.
  await h.context.promptFs.autoStep();
  await tick(h);
  assert.equal(h.get('auto-toggle').checked, true);
  assert.equal(fills.length, 1);
  assert.match(fills[0].prompt, /FILE: a\.js/);
});

test('auto-serve stops cleanly on prose-only completion without staging files', async () => {
  const dir = new Directory('project', { 'main.js': 'main\n' });
  const h = harness();
  await h.link(dir);
  const fills = [];
  h.context.chrome.tabs.sendMessage = async (tabId, msg) => {
    if (msg.type === 'ping') return { ok: true };
    if (msg.type === 'status') return { generating: false, hasReply: true, replyId: 1, replyFingerprint: 'prose1', requests: [], files: [], replyText: 'Audit passed with zero defects.', originalTask: 'Audit', tokenUsage: { used: 25000, limit: 1000000, source: 'page' }, draftNonEmpty: false };
    if (msg.type === 'fill') { fills.push(msg); return { ok: true, sent: true }; }
    throw Error('Unexpected message: ' + msg.type);
  };
  await startAuto(h);
  assert.equal(fills.length, 0);
  assert.equal(h.get('auto-toggle').checked, true);
  await h.context.promptFs.autoStep();
  await tick(h);
  await h.context.promptFs.autoStep();
  await tick(h);
  assert.equal(h.get('auto-toggle').checked, false);
  assert.equal(h.get('review-pane').hidden, true);
  assert.match(h.status(), /complete|stopped requesting/i);
});

test('auto-serve triggers 1M-token wrap-up and generates fresh-chat handoff prompt including baseline', async () => {
  const dir = new Directory('project', { 'main.js': 'main()\n', 'a.js': 'a()\n', 'b.js': 'b()\n' });
  const h = harness();
  await h.link(dir);
  const calls = mockOwnedColab(h);
  // Share main.js initially so baseline includes main.js before auto-serve starts.
  h.get('files').querySelectorAll('input').find(b => b.attributes['aria-label'] === 'Share main.js').checked = true;
  await h.click('copy');

  // Verify buildContext unavailable note contract directly.
  const ctxWithMissing = h.context.promptFs.buildContext({ folder: 'project', files: [{ path: 'a.js', content: 'a()\n' }], followUp: true, unavailable: [{ path: 'ghost.js', reason: 'not in folder' }] });
  assert.match(ctxWithMissing, /UNAVAILABLE REQUESTED FILES/);
  assert.match(ctxWithMissing, /ghost\.js \(not in folder\)/);

  const replies = [
    { generating: false, hasReply: true, replyId: 1, replyFingerprint: 'w1', requests: ['a.js'], files: [], replyText: 'READ_FILE: a.js', originalTask: 'Audit entire repo', tokenUsage: { used: 100000, limit: 1000000, source: 'page' }, draftNonEmpty: false },
    { generating: false, hasReply: true, replyId: 2, replyFingerprint: 'w2', requests: ['b.js'], files: [], replyText: 'READ_FILE: b.js', originalTask: 'Audit entire repo', tokenUsage: { used: 849950, limit: 1000000, source: 'page' }, draftNonEmpty: false },
    { generating: false, hasReply: true, replyId: 3, replyFingerprint: 'w3', requests: [], files: [{ path: 'a.js', content: 'aFixed()\n' }], replyText: 'Partial work.\nHANDOFF_STATE:\nCompleted main.js and a.js; next inspect b.js.', originalTask: 'Audit entire repo', tokenUsage: { used: 860000, limit: 1000000, source: 'page' }, draftNonEmpty: false }
  ];
  let idx = 0;
  const fills = [];
  h.context.chrome.tabs.sendMessage = async (tabId, msg) => {
    if (msg.type === 'ping') return { ok: true };
    if (msg.type === 'status') return replies[Math.min(idx, replies.length - 1)];
    if (msg.type === 'fill') { fills.push(msg); idx++; return { ok: true, sent: true }; }
    throw Error('Unexpected message: ' + msg.type);
  };

  await startAuto(h);
  assert.equal(fills.length, 1);
  assert.match(fills[0].prompt, /FILE: a\.js/);

  await h.context.promptFs.autoStep();
  await tick(h);
  assert.equal(fills.length, 2);
  assert.match(fills[1].prompt, /HANDOFF_STATE:/);
  assert.doesNotMatch(fills[1].prompt, /FILE: b\.js/);
  assert.equal(h.get('auto-toggle').checked, true);

  await h.context.promptFs.autoStep();
  await tick(h);
  assert.equal(h.get('auto-toggle').checked, true);
  await h.context.promptFs.autoStep();
  await tick(h);
  await h.context.promptFs.autoStep();
  await tick(h);
  assert.equal(h.get('auto-toggle').checked, false);
  assert.equal(h.get('review-pane').hidden, false);
  assert.equal(dir.shared.files.get('a.js'), 'a()\n');
  assert.equal(h.get('handoff-pane').hidden, false);
  assert.deepEqual(calls.filter(c => c.action === 'colabStop').map(c => c.reason), ['auto_done']);
  const handoff = h.get('handoff-prompt').value;
  assert.match(handoff, /Audit entire repo/);
  assert.match(handoff, /main\.js/);
  assert.match(handoff, /a\.js/);
  assert.match(handoff, /b\.js/);
  assert.match(handoff, /Completed main\.js and a\.js; next inspect b\.js\./);
  assert.match(handoff, /READ_FILE:/);

  await h.click('copy-handoff');
  assert.ok(h.clipboards.at(-1).startsWith(handoff + '\n\n'));
  assert.match(h.clipboards.at(-1), /Status: none @/);
  assert.match(h.clipboards.at(-1), /Auto-start profiles:/);
});

test('auto-threshold initializes to 850 (850k) and respects custom threshold values', async () => {
  const dir = new Directory('project', { 'a.js': 'x'.repeat(24000) });
  const h = harness();
  await h.link(dir);
  assert.equal(h.get('auto-threshold').value, '850');
  h.get('auto-threshold').value = '900';
  const fills = [];
  h.context.chrome.tabs.sendMessage = async (tabId, msg) => {
    if (msg.type === 'ping') return { ok: true };
    if (msg.type === 'status') return { generating: false, hasReply: true, replyId: 1, replyFingerprint: 't1', requests: ['a.js'], files: [], replyText: 'READ_FILE: a.js', originalTask: 'Task', tokenUsage: { used: 848000, limit: 1000000, source: 'page' }, draftNonEmpty: false };
    if (msg.type === 'fill') { fills.push(msg); return { ok: true, sent: true }; }
    throw Error('Unexpected message: ' + msg.type);
  };
  await startAuto(h);
  assert.equal(fills.length, 1);
  assert.match(fills[0].prompt, /FILE: a\.js/);
  assert.doesNotMatch(fills[0].prompt, /HANDOFF_STATE:/);
});

test('auto-serve pauses on possible secret and displays requests pane without sending', async () => {
  const dir = new Directory('project', { 'config.js': 'const api_key = "sk-abcdefghijklmnopqrstuvwxyz123456";\n' });
  const h = harness();
  await h.link(dir);
  const calls = mockOwnedColab(h);
  const fills = [];
  h.context.chrome.tabs.sendMessage = async (tabId, msg) => {
    if (msg.type === 'ping') return { ok: true };
    if (msg.type === 'status') return { generating: false, hasReply: true, replyId: 1, replyFingerprint: 'sec1', requests: ['config.js'], files: [], replyText: 'READ_FILE: config.js', originalTask: 'Task', tokenUsage: { used: 10000, limit: 1000000, source: 'page' }, draftNonEmpty: false };
    if (msg.type === 'fill') { fills.push(msg); return { ok: true, sent: true }; }
    throw Error('Unexpected message: ' + msg.type);
  };
  await startAuto(h);
  assert.equal(fills.length, 0);
  assert.equal(h.get('auto-toggle').checked, false);
  assert.equal(h.get('requests-pane').hidden, false);
  assert.match(h.status(), /secret/i);
  assert.deepEqual(calls.filter(c => c.action === 'colabStop').map(c => c.reason), ['auto_paused']);
});

test('auto-serve pauses on non-empty draft (status flag and race-condition draftBlocked)', async () => {
  const dir = new Directory('project', { 'a.js': 'const a = 1;\n' });
  const h = harness();
  await h.link(dir);
  let draftNonEmpty = true, fillReply = { ok: false, draftBlocked: true };
  const fills = [];
  h.context.chrome.tabs.sendMessage = async (tabId, msg) => {
    if (msg.type === 'ping') return { ok: true };
    if (msg.type === 'status') return { generating: false, hasReply: true, replyId: 1, replyFingerprint: 'd1', requests: ['a.js'], files: [], replyText: 'READ_FILE: a.js', originalTask: 'Task', tokenUsage: { used: 10000, limit: 1000000, source: 'page' }, draftNonEmpty };
    if (msg.type === 'fill') { fills.push(msg); return fillReply; }
    throw Error('Unexpected message: ' + msg.type);
  };
  await startAuto(h);
  assert.equal(fills.length, 0);
  assert.equal(h.get('auto-toggle').checked, false);
  assert.match(h.status(), /draft/i);

  draftNonEmpty = false;
  await startAuto(h);
  assert.equal(fills.length, 1);
  assert.equal(h.get('auto-toggle').checked, false);
  assert.match(h.status(), /draft/i);
});

test('auto-serve stops on duplicate-request loop and prevents repeat fill', async () => {
  const dir = new Directory('project', { 'a.js': 'const a = 1;\n' });
  const h = harness();
  await h.link(dir);
  let round = 0;
  const fills = [];
  h.context.chrome.tabs.sendMessage = async (tabId, msg) => {
    if (msg.type === 'ping') return { ok: true };
    if (msg.type === 'status') {
      round++;
      return { generating: false, hasReply: true, replyId: round, replyFingerprint: 'dup' + round, requests: [round === 1 ? 'a.js' : 'A.JS'], files: [], replyText: 'READ_FILE: a.js', originalTask: 'Task', tokenUsage: { used: 10000, limit: 1000000, source: 'page' }, draftNonEmpty: false };
    }
    if (msg.type === 'fill') { fills.push(msg); return { ok: true, sent: true }; }
    throw Error('Unexpected message: ' + msg.type);
  };
  await startAuto(h);
  assert.equal(fills.length, 1);
  await h.context.promptFs.autoStep();
  await tick(h);
  assert.equal(fills.length, 1);
  assert.equal(h.get('auto-toggle').checked, false);
  assert.match(h.status(), /same|repeat|duplicate|loop/i);
});

test('auto-serve pins the starting tab and stops cleanly if it closes or navigates away', async () => {
  const dir = new Directory('project', { 'a.js': 'const a = 1;\n' });
  const h = harness();
  await h.link(dir);
  let activeTab = { id: 10, url: 'https://aistudio.google.com/prompts/1' };
  let pinnedTabState = { id: 10, url: 'https://aistudio.google.com/prompts/1' };
  const polledTabs = [];
  h.context.chrome.tabs.query = async () => [activeTab];
  h.context.chrome.tabs.get = async id => {
    if (id !== 10 || !pinnedTabState) throw Error('No tab with id: ' + id);
    return pinnedTabState;
  };
  h.context.chrome.tabs.sendMessage = async (tabId, msg) => {
    if (msg.type === 'ping') return { ok: true };
    if (msg.type === 'status') {
      polledTabs.push(tabId);
      return { generating: true, hasReply: false, replyId: null, replyFingerprint: '', requests: [], files: [], replyText: '', originalTask: '', tokenUsage: { used: 5000, limit: 1000000, source: 'page' }, draftNonEmpty: false };
    }
    throw Error('Unexpected message: ' + msg.type);
  };

  await startAuto(h);
  // Active tab changes in the browser, but auto-serve keeps polling pinned tab 10.
  activeTab = { id: 99, url: 'https://chatgpt.com/' };
  await h.context.promptFs.autoStep();
  await tick(h);
  assert.deepEqual(polledTabs, [10, 10]);

  // Pinned tab navigates to an unsupported site -> stop cleanly.
  pinnedTabState = { id: 10, url: 'https://example.com/' };
  await h.context.promptFs.autoStep();
  await tick(h);
  assert.equal(h.get('auto-toggle').checked, false);

  // Restart on tab 10, then close tab 10 -> stop cleanly.
  pinnedTabState = { id: 10, url: 'https://aistudio.google.com/prompts/1' };
  activeTab = pinnedTabState;
  await startAuto(h);
  pinnedTabState = null;
  await h.context.promptFs.autoStep();
  await tick(h);
  assert.equal(h.get('auto-toggle').checked, false);
});

test('auto-stop works while busy and mid-await without letting an in-flight poll fill the chat', async () => {
  const dir = new Directory('project', { 'a.js': 'const a = 1;\n' });
  const h = harness();
  await h.link(dir);
  let resolveStatus = null, statusCalls = 0;
  const fills = [];
  h.context.chrome.tabs.sendMessage = async (tabId, msg) => {
    if (msg.type === 'ping') return { ok: true };
    if (msg.type === 'status') {
      statusCalls++;
      return new Promise(resolve => { resolveStatus = resolve; });
    }
    if (msg.type === 'fill') { fills.push(msg); return { ok: true, sent: true }; }
    throw Error('Unexpected message: ' + msg.type);
  };

  // Start auto-serve: pollAutoStep suspends awaiting status.
  const toggle = h.get('auto-toggle');
  toggle.checked = true;
  const startPromise = toggle.onchange?.({ target: toggle });
  await tick(h);
  assert.equal(statusCalls, 1);
  assert.equal(h.get('auto-stop').hidden, false);

  // Stop mid-await, then resolve the stale status response: fill must NOT run.
  await h.click('auto-stop');
  assert.equal(h.get('auto-toggle').checked, false);
  assert.equal(h.get('auto-stop').hidden, true);
  resolveStatus({ generating: false, hasReply: true, replyId: 1, replyFingerprint: 'stale1', requests: ['a.js'], files: [], replyText: 'READ_FILE: a.js', originalTask: 'Task', tokenUsage: { used: 10000, limit: 1000000, source: 'page' }, draftNonEmpty: false });
  await startPromise;
  await tick(h);
  assert.equal(fills.length, 0);

  // Also test clicking #auto-stop while busy === true (e.g. during an in-flight scan).
  resolveStatus = null;
  const origEntries = dir.entries.bind(dir);
  let releaseScan;
  let blockScan = false;
  dir.entries = async function* () {
    if (blockScan) await new Promise(r => { releaseScan = r; });
    yield* origEntries();
  };
  toggle.checked = true;
  toggle.onchange?.({ target: toggle });
  await tick(h);
  resolveStatus?.({ generating: true, hasReply: false, replyId: null, replyFingerprint: '', requests: [], files: [], replyText: '', originalTask: '', tokenUsage: { used: 1000, limit: 1000000, source: 'page' }, draftNonEmpty: false });
  await tick(h);

  blockScan = true;
  const scanPromise = h.click('scan');
  await tick(h);
  assert.equal(h.get('auto-stop').disabled, false);
  await h.click('auto-stop');
  assert.equal(h.get('auto-toggle').checked, false);
  assert.equal(h.get('auto-stop').hidden, true);
  releaseScan();
  await scanPromise;
});

test('manual Fresh-chat prompt button builds, copies, and dismisses the continuation prompt', async () => {
  const dir = new Directory('project', { 'main.js': 'console.log(1);\n' });
  const h = harness();
  await h.link(dir);
  h.get('files').querySelectorAll('input').find(b => b.attributes['aria-label'] === 'Share main.js').checked = true;
  await h.click('copy');
  h.context.chrome.tabs.sendMessage = async (tabId, msg) => {
    if (msg.type === 'ping') return { ok: true };
    if (msg.type === 'status') return { generating: false, hasReply: true, replyId: 1, replyFingerprint: 'h1', requests: ['other.js'], files: [], replyText: 'Notes\nHANDOFF_STATE:\nChecked main.js.', originalTask: 'Review security', tokenUsage: { used: 300000, limit: 1000000, source: 'page' }, draftNonEmpty: false };
    throw Error('Unexpected message: ' + msg.type);
  };
  await h.click('build-handoff');
  assert.equal(h.get('handoff-pane').hidden, false);
  const prompt = h.get('handoff-prompt').value;
  assert.match(prompt, /Review security/);
  assert.match(prompt, /main\.js/);
  assert.match(prompt, /Checked main\.js\./);
  await h.click('copy-handoff');
  assert.equal(h.clipboards.at(-1), prompt);
  assert.match(h.status(), /Copied/i);
  await h.click('close-handoff');
  assert.equal(h.get('handoff-pane').hidden, true);
});

test('READ_FILE parser normalizes backslashes, leading slashes, and trailing annotations without breaking spaces', async () => {
  const h = harness();
  const got = h.context.promptFs.fileRequests([
    'READ_FILE: src\\auth\\login.py',
    'READ_FILE: /src/app.js (lines 1-80)',
    'READ_FILE: ./docs/plan.md — check section 2',
    'READ_FILE: my docs/final report.md'
  ].join('\n'));
  assert.deepEqual([...got], [
    'src/auth/login.py',
    'src/app.js',
    'docs/plan.md',
    'my docs/final report.md'
  ]);
});

test('agent ignores READ_FILE inside Thought blocks and non-request code blocks, but keeps pure request blocks', async () => {
  const a1 = agentHarness({
    url: 'https://aistudio.google.com/prompts/test',
    build(body, el) {
      body.append(
        el('ms-chat-turn', {}, el('div', { class: 'chat-turn-container user' }, 'MY TASK: Audit')),
        el('ms-chat-turn', {}, el('div', { class: 'chat-turn-container model' },
          el('ms-thought-chunk', {}, 'Maybe I should check\nREAD_FILE: from_thought.py'),
          el('p', {}, 'Audit complete! Example syntax:'),
          el('pre', {}, el('code', {}, '# example\nREAD_FILE: from_code_example.py')),
          el('p', {}, 'READ_FILE: real_request.py')))
      );
    }
  });
  const s1 = await a1.send({ type: 'status', inventoryPaths: [] });
  assert.deepEqual(s1.requests, ['real_request.py']);

  // Pure request-only code block MUST still be parsed.
  const a2 = agentHarness({
    url: 'https://aistudio.google.com/prompts/test',
    build(body, el) {
      body.append(
        el('ms-chat-turn', {}, el('div', { class: 'chat-turn-container user' }, 'MY TASK: Audit')),
        el('ms-chat-turn', {}, el('div', { class: 'chat-turn-container model' },
          el('pre', {}, el('code', {}, 'READ_FILE: inside_pure_block.py\nREAD_FILE: second.py'))))
      );
    }
  });
  const s2 = await a2.send({ type: 'status', inventoryPaths: [] });
  assert.deepEqual(s2.requests, ['inside_pure_block.py', 'second.py']);
});

test('auto-serve pauses with a warning when AI Studio returns an error turn instead of claiming completion', async () => {
  const a = agentHarness({
    url: 'https://aistudio.google.com/prompts/test',
    build(body, el) {
      body.append(
        el('ms-chat-turn', {}, el('div', { class: 'chat-turn-container user' }, 'MY TASK: Audit')),
        el('ms-chat-turn', {}, el('div', { class: 'chat-turn-container model' }, 'Model · 12:30 AM\nAn internal error has occurred. Please try again.'))
      );
    }
  });
  const st = await a.send({ type: 'status', inventoryPaths: [] });
  assert.match(st.replyError, /internal error/i);

  const dir = new Directory('project', { 'a.js': 'export const a = 1;\n' });
  const h = harness();
  await h.link(dir);
  h.context.chrome.tabs.sendMessage = async (tabId, msg) => {
    if (msg.type === 'ping') return { ok: true };
    if (msg.type === 'status') return { generating: false, hasReply: true, replyId: 1, replyFingerprint: 'err1', requests: [], files: [], replyText: 'An internal error has occurred.', replyError: 'An internal error has occurred.', originalTask: 'Audit', tokenUsage: { used: 50000, limit: 1000000, source: 'page' }, draftNonEmpty: false };
    throw Error('Unexpected message: ' + msg.type);
  };
  await startAuto(h);
  assert.equal(h.get('auto-toggle').checked, false);
  assert.match(h.status(), /paused: chat returned an error/i);
  assert.doesNotMatch(h.status(), /complete/i);
});

test('auto-serve supports line-range READ_FILE: path:start-end spot-checks', async () => {
  const dir = new Directory('project', {
    'engine.py': 'line1\nline2\nline3\nline4\nline5\n'
  });
  const h = harness();
  await h.link(dir);
  const fills = [];
  let step = 0;
  h.context.chrome.tabs.sendMessage = async (tabId, msg) => {
    if (msg.type === 'ping') return { ok: true };
    if (msg.type === 'status') {
      if (step === 0) return { generating: false, hasReply: true, replyId: 1, replyFingerprint: 'lr1', requests: ['engine.py:2-4'], files: [], replyText: 'READ_FILE: engine.py:2-4', originalTask: 'Spot check', tokenUsage: { used: 10000, limit: 1000000, source: 'page' }, draftNonEmpty: false };
      return { generating: false, hasReply: true, replyId: 2, replyFingerprint: 'lr2', requests: [], files: [], replyText: 'Verified lines 2-4.', originalTask: 'Spot check', tokenUsage: { used: 11000, limit: 1000000, source: 'page' }, draftNonEmpty: false };
    }
    if (msg.type === 'fill') { fills.push(msg); step++; return { ok: true, sent: true }; }
    throw Error('Unexpected message: ' + msg.type);
  };
  await startAuto(h);
  assert.equal(fills.length, 1);
  assert.match(fills[0].prompt, /FILE: engine\.py:2-4/);
  assert.match(fills[0].prompt, /2: line2\n3: line3\n4: line4/);
  assert.doesNotMatch(fills[0].prompt, /1: line1/);
  assert.doesNotMatch(fills[0].prompt, /5: line5/);
});

test('pxpipe toggle sends PNG pages via local bridge and shows friendly error when offline', async () => {
  const dir = new Directory('project', { 'a.js': 'export const a = 1;\n', 'b.js': 'export const b = 2;\n' });
  const h = harness();
  await h.link(dir);
  for (const box of h.get('files').querySelectorAll('input')) box.checked = true;
  h.get('opt-pxpipe').checked = true;
  h.get('pxpipe-model').value = 'google/gemini-4-neon-xhigh';

  // Offline bridge -> friendly actionable error
  h.context.fetch = async () => { throw Error('ECONNREFUSED'); };
  await h.click('fill');
  assert.match(h.status(), /pxpipe bridge is not running/i);

  // Online bridge -> attaches PNG pages + neutral hybrid prompt + savings report
  h.get('opt-colab').checked = true;
  const sent = [];
  h.context.fetch = async (url, opts) => {
    assert.match(url, /127\.0\.0\.1:47822\/export$/);
    const body = JSON.parse(opts.body);
    assert.equal(body.files.length, 2);
    assert.equal(body.model, 'google/gemini-4-neon-xhigh');
    return {
      ok: true,
      status: 200,
      async json() {
        return {
          ok: true,
          pages: [{ name: 'page-001.png', mimeType: 'image/png', base64: 'iVBORw0KGgo=' }],
          factsheet: '[Exact identifiers: a.js · b.js]',
          stats: { fileCount: 2, pageCount: 1, textTokens: 4000, imageTokens: 1120, percentSaved: 72 }
        };
      }
    };
  };
  h.context.chrome.tabs.sendMessage = async (tabId, msg) => {
    if (msg.type === 'ping') return { ok: true };
    if (msg.type === 'fill') { sent.push(msg); return { ok: true }; }
    throw Error('Unexpected message: ' + msg.type);
  };
  await h.click('fill');
  assert.equal(sent.length, 1);
  assert.equal(sent[0].images.length, 1);
  assert.equal(sent[0].images[0].name, 'page-001.png');
  assert.match(sent[0].prompt, /VERBATIM IDENTIFIER INDEX/);
  assert.match(sent[0].prompt, /DO NOT write or run Python, PIL, OpenCV, or OCR scripts/i);
  assert.match(sent[0].prompt, /READ_FILE: path\/to\/file\.ext:start-end/);
  assert.match(sent[0].prompt, /Status: unverified/);
  assert.match(h.status(), /Attached 1 pxpipe PNG page.*72% saved/i);
});

test('pxpipe model id is forwarded to the native host and blank falls back to the host default', async () => {
  const dir = new Directory('project', { 'a.js': 'export const a = 1;\n' });
  const h = harness();
  await h.link(dir);
  h.get('files').querySelectorAll('input')[0].checked = true;
  h.get('opt-pxpipe').checked = true;
  const requests = [];
  let onMessage;
  h.context.chrome.runtime.connectNative = () => ({
    onMessage: { addListener(fn) { onMessage = fn; } },
    onDisconnect: { addListener() {} },
    postMessage(msg) {
      requests.push(msg);
      if (msg.action === 'export') {
        onMessage({ id: msg.id, event: 'pageChunk', pageIndex: 0, name: 'page-001.png', mimeType: 'image/png', chunkIndex: 0, data: 'iVBORw0KGgo=' });
        return onMessage({ id: msg.id, ok: true, pageCount: 1, factsheet: '', stats: { model: msg.model || 'gemini-4-neon', pageCount: 1, percentSaved: 10 } });
      }
      onMessage({ id: msg.id, ok: true, pxpipe: true, version: '0.18.4', model: 'gemini-4-neon' });
    }
  });
  h.context.chrome.tabs.sendMessage = async (tabId, msg) => {
    if (msg.type === 'ping') return { ok: true };
    if (msg.type === 'fill') return { ok: true };
    throw Error('Unexpected message: ' + msg.type);
  };

  // Provider prefix + effort suffix survive the trip (pxpipe resolves them).
  h.get('pxpipe-model').value = 'google/gemini-4-argon-xhigh';
  await h.click('fill');
  let exports = requests.filter(r => r.action === 'export');
  assert.equal(exports.length, 1);
  assert.equal(exports[0].model, 'google/gemini-4-argon-xhigh');

  // Leaving the field blank omits the override so the host default applies.
  h.get('pxpipe-model').value = '';
  await h.click('fill');
  exports = requests.filter(r => r.action === 'export');
  assert.equal(exports.length, 2);
  assert.equal(Object.hasOwn(exports[1], 'model'), false);
});

test('QoL: auto-serve pre-send grace, fill-handoff, pxpipe health badge, and excluded dirs', async () => {
  const dir = new Directory('project', {
    'app.py': 'print(1)\n',
    '.venv': { 'lib.py': 'ignored\n' },
    '__pycache__': { 'app.py': 'ignored\n' }
  });
  const h = harness();
  await h.link(dir);
  // .venv and __pycache__ must be excluded
  const listedPaths = [...h.get('files').querySelectorAll('span.path')].map(s => s.textContent);
  assert.deepEqual(listedPaths, ['app.py']);

  // pxpipe health check updates badge when toggled on
  h.context.fetch = async url => {
    assert.match(url, /\/health$/);
    return { ok: true, async json() { return { ok: true, model: 'gemini-4-neon', version: '0.18.4' }; } };
  };
  h.get('opt-pxpipe').checked = true;
  h.get('opt-pxpipe').onchange();
  await tick(h);
  assert.equal(h.get('pxpipe-status').hidden, false);
  assert.match(h.get('pxpipe-status').textContent, /ready.*gemini-4-neon/);

  // Auto-serve pre-send grace: if draft is non-empty on first poll with a stale reply (0 READ_FILEs), wait instead of stopping
  let polls = 0;
  h.context.chrome.tabs.sendMessage = async (tabId, msg) => {
    if (msg.type === 'ping') return { ok: true };
    if (msg.type === 'status') {
      polls++;
      return { generating: false, hasReply: true, replyId: 1, replyFingerprint: 'stale1', requests: [], files: [], replyText: 'Old reply', originalTask: 'Task', tokenUsage: { used: 10000, limit: 1000000, source: 'page' }, draftNonEmpty: true };
    }
    if (msg.type === 'fill') return { ok: true };
    throw Error('Unexpected message: ' + msg.type);
  };
  await startAuto(h);
  assert.equal(h.get('auto-toggle').checked, true);
  assert.match(h.get('auto-meta').textContent, /Waiting for draft send/);
  await h.click('auto-stop');

  // Fill-handoff fills the continuation prompt into the active chat without MY TASK marker
  const filled = [];
  h.context.chrome.tabs.sendMessage = async (tabId, msg) => {
    if (msg.type === 'ping') return { ok: true };
    if (msg.type === 'fill') { filled.push(msg); return { ok: true }; }
    throw Error('Unexpected message: ' + msg.type);
  };
  h.get('handoff-prompt').value = 'CONTINUE IN FRESH CHAT';
  await h.click('fill-handoff');
  assert.equal(filled.length, 1);
  assert.equal(filled[0].prompt, 'CONTINUE IN FRESH CHAT');
  assert.equal(filled[0].appendTaskMarker, false);
});

test('large multi-project workspace uses BFS lazy mode without crashing and still protects secrets', async () => {
  const tree = {};
  for (let p = 1; p <= 10; p++) {
    const prefix = `proj_${String(p).padStart(2, '0')}`;
    for (let i = 1; i <= 45; i++) tree[`${prefix}/f${i}.js`] = `export const v_${p}_${i} = ${i};\n`;
    if (p === 1) tree[`${prefix}/secret_cfg.js`] = 'const api_key = "sk-live-supersecret123456";\n';
  }
  // 451 files (> EAGER_FILE_LIMIT = 400) -> enters lazy mode cleanly
  const dir = new Directory('projects_root', tree);
  const h = harness();
  await h.link(dir);
  const rows = h.get('files').querySelectorAll('details.row');
  assert.equal(rows.length, 451);
  // Select All on >300 unhydrated files warns instead of hanging/leaking
  await h.click('select-all');
  assert.match(h.status(), /Narrow the list with Filter first/i);

  // Filter down to proj_01 (46 files <= 300) and Select All -> hydrates & skips secret_cfg.js
  h.get('filter').value = 'proj_01/';
  h.get('filter').oninput();
  await h.click('select-all');
  const checkedPaths = h.get('files').querySelectorAll('input').filter(b => b.checked).map(b => b.attributes['aria-label']);
  assert.equal(checkedPaths.length, 45);
  assert.ok(!checkedPaths.includes('Share proj_01/secret_cfg.js'));
});

test('LIST_DIR protocol browses folders on demand alongside READ_FILE in Auto-serve', async () => {
  const dir = new Directory('projects_root', {
    'alpha/src/main.py': 'print("hi")\n',
    'alpha/src/util.py': 'x = 1\n',
    'alpha/node_modules/pkg.js': 'ignored\n',
    'alpha/.gitignore': 'ignored_dir/\n',
    'alpha/ignored_dir/secret.py': 'nope\n',
    'beta/README.md': '# Beta\n'
  });
  const h = harness();
  await h.link(dir);

  // Verify dirRequests normalization
  const parsedDirs = h.context.promptFs.dirRequests([
    'LIST_DIR: .',
    'LIST_DIR: ./alpha/src/',
    'LIST_DIR: alpha\\src (check files)'
  ].join('\n'));
  assert.deepEqual([...parsedDirs], ['.', 'alpha/src']);

  const fills = [];
  let step = 0;
  h.context.chrome.tabs.sendMessage = async (tabId, msg) => {
    if (msg.type === 'ping') return { ok: true };
    if (msg.type === 'status') {
      if (step === 0) return { generating: false, hasReply: true, replyId: 1, replyFingerprint: 'ld1', requests: ['beta/README.md'], dirRequests: ['.', 'alpha/src', 'alpha/node_modules', 'alpha/ignored_dir'], files: [], replyText: 'LIST_DIR: .\nLIST_DIR: alpha/src\nREAD_FILE: beta/README.md', originalTask: 'Explore workspace', tokenUsage: { used: 5000, limit: 1000000, source: 'page' }, draftNonEmpty: false };
      return { generating: false, hasReply: true, replyId: 2, replyFingerprint: 'ld2', requests: [], dirRequests: [], files: [], replyText: 'Explored!', originalTask: 'Explore workspace', tokenUsage: { used: 7000, limit: 1000000, source: 'page' }, draftNonEmpty: false };
    }
    if (msg.type === 'fill') { fills.push(msg); step++; return { ok: true, sent: true }; }
    throw Error('Unexpected message: ' + msg.type);
  };

  await startAuto(h);
  assert.equal(fills.length, 1);
  assert.match(fills[0].prompt, /DIRECTORY LISTINGS:/);
  assert.match(fills[0].prompt, /DIR: \. \(2 entries\)/);
  assert.match(fills[0].prompt, /alpha\//);
  assert.match(fills[0].prompt, /beta\//);
  assert.match(fills[0].prompt, /DIR: alpha\/src \(2 entries\)/);
  assert.match(fills[0].prompt, /main\.py/);
  assert.match(fills[0].prompt, /FILE: beta\/README\.md/);
  assert.match(fills[0].prompt, /UNAVAILABLE REQUESTED DIRECTORIES/);
  assert.match(fills[0].prompt, /alpha\/node_modules/);
  assert.match(fills[0].prompt, /alpha\/ignored_dir/);
});

test('auto-serve settles requests after generation so a mid-stream truncated READ_FILE path is never sent early', async () => {
  const dir = new Directory('projects_root', {
    'deadlock-curiosity-advisor/src/main.py': 'print("full")\n'
  });
  const h = harness();
  await h.link(dir);
  const statuses = [
    { generating: true, hasReply: true, replyId: 1, replyFingerprint: 'g1', requests: [], dirRequests: [], files: [], replyText: 'Thinking...', originalTask: 'Audit', tokenUsage: { used: 100000, limit: 1000000, source: 'page' }, draftNonEmpty: false },
    // Stop flickers off while last line is still flushing ("deadlock-cu")
    { generating: false, hasReply: true, replyId: 1, replyFingerprint: 'partial1', requests: ['deadlock-cu'], dirRequests: [], files: [], replyText: 'READ_FILE: deadlock-cu', originalTask: 'Audit', tokenUsage: { used: 100000, limit: 1000000, source: 'page' }, draftNonEmpty: false },
    // 1.5s later full line has flushed
    { generating: false, hasReply: true, replyId: 1, replyFingerprint: 'full1', requests: ['deadlock-curiosity-advisor/src/main.py'], dirRequests: [], files: [], replyText: 'READ_FILE: deadlock-curiosity-advisor/src/main.py', originalTask: 'Audit', tokenUsage: { used: 100000, limit: 1000000, source: 'page' }, draftNonEmpty: false },
    // Next poll confirms unchanged full1 -> sends!
    { generating: false, hasReply: true, replyId: 1, replyFingerprint: 'full1', requests: ['deadlock-curiosity-advisor/src/main.py'], dirRequests: [], files: [], replyText: 'READ_FILE: deadlock-curiosity-advisor/src/main.py', originalTask: 'Audit', tokenUsage: { used: 100000, limit: 1000000, source: 'page' }, draftNonEmpty: false }
  ];
  let idx = 0;
  const fills = [];
  h.context.chrome.tabs.sendMessage = async (tabId, msg) => {
    if (msg.type === 'ping') return { ok: true };
    if (msg.type === 'status') return statuses[Math.min(idx++, statuses.length - 1)];
    if (msg.type === 'fill') { fills.push(msg); return { ok: true, sent: true }; }
    throw Error('Unexpected message: ' + msg.type);
  };
  await startAuto(h); // poll 0: generating: true
  assert.equal(fills.length, 0);
  await h.context.promptFs.autoStep(); await tick(h); // poll 1: partial "deadlock-cu" -> settles, does NOT send!
  assert.equal(fills.length, 0);
  await h.context.promptFs.autoStep(); await tick(h); // poll 2: fingerprint changed to full1 -> settles 1 poll!
  assert.equal(fills.length, 0);
  await h.context.promptFs.autoStep(); await tick(h); // poll 3: full1 unchanged -> sends complete file!
  assert.equal(fills.length, 1);
  assert.match(fills[0].prompt, /FILE: deadlock-curiosity-advisor\/src\/main\.py/);
  assert.doesNotMatch(fills[0].prompt, /deadlock-cu \(not in folder\)/);
});

test('5-layer error detector catches (!) icon and Material 3 red text after code execution while ignoring thoughts/code', async () => {
  const a1 = agentHarness({
    url: 'https://aistudio.google.com/prompts/test',
    build(body, el) {
      const errIcon = el('mat-icon', { class: 'material-symbols-outlined' }, 'error_outline');
      const errWrap = el('div', {}, errIcon, el('span', {}, "Model isn't available right now. Please wait a minute and try again."));
      body.append(
        el('ms-chat-turn', {}, el('div', { class: 'chat-turn-container user' }, 'Run benchmark')),
        el('ms-chat-turn', {}, el('div', { class: 'chat-turn-container model' },
          el('ms-thought-chunk', {}, el('span', { style: 'color: rgb(255, 180, 171)' }, 'Internal thought red text')),
          el('pre', {}, el('code', {}, 'print("red error inside code")\nraise RuntimeError("boom")')),
          errWrap))
      );
    }
  });
  const s1 = await a1.send({ type: 'status', inventoryPaths: [] });
  assert.equal(s1.replyErrorType, 'retryable');
  assert.match(s1.replyError, /Model isn't available/i);

  // Red text inside <pre><code> or <ms-thought-chunk> ONLY must NOT trigger an error!
  const a2 = agentHarness({
    url: 'https://aistudio.google.com/prompts/test',
    build(body, el) {
      const codeErr = el('span', { style: 'color: rgb(255, 180, 171)' }, 'Traceback error in code');
      body.append(
        el('ms-chat-turn', {}, el('div', { class: 'chat-turn-container user' }, 'Explain error')),
        el('ms-chat-turn', {}, el('div', { class: 'chat-turn-container model' },
          el('ms-thought-chunk', {}, el('mat-icon', {}, 'error_outline')),
          el('pre', {}, el('code', {}, codeErr)),
          el('p', {}, 'Everything completed normally.')))
      );
    }
  });
  const s2 = await a2.send({ type: 'status', inventoryPaths: [] });
  assert.equal(s2.replyError, '');

  // Material 3 red text outside thoughts/code + fatal context limit classification
  const a3 = agentHarness({
    url: 'https://aistudio.google.com/prompts/test',
    build(body, el) {
      body.append(
        el('ms-chat-turn', {}, el('div', { class: 'chat-turn-container user' }, 'Continue')),
        el('ms-chat-turn', {}, el('div', { class: 'chat-turn-container model' },
          el('span', { style: 'color: rgb(255, 180, 171)' }, 'Context length exceeds the maximum token limit.')))
      );
    }
  });
  const s3 = await a3.send({ type: 'status', inventoryPaths: [] });
  assert.equal(s3.replyErrorType, 'fatal');
  assert.match(s3.replyError, /Context length/i);
});

test('Auto-recover errors waits retry delay, sends "continue where you left off", and works standalone without a folder', async () => {
  const h = harness(); // No folder linked!
  h.get('opt-colab').checked = true;
  let now = 1000000;
  h.context.Date = class extends Date { static now() { return now; } };

  let step = 0;
  const fills = [];
  h.context.chrome.tabs.sendMessage = async (tabId, msg) => {
    if (msg.type === 'ping') return { ok: true };
    if (msg.type === 'status') {
      if (step === 0) return { generating: false, hasReply: true, replyId: 1, replyFingerprint: 'e1', requests: [], dirRequests: [], files: [], replyText: '', replyError: "Model isn't available right now.", replyErrorType: 'retryable', originalTask: '', tokenUsage: { used: 20000, limit: 1000000, source: 'page' }, draftNonEmpty: false };
      if (step === 1) return { generating: false, hasReply: true, replyId: 2, replyFingerprint: 'ok1', requests: [], dirRequests: [], files: [], replyText: 'All finished cleanly.', replyError: '', replyErrorType: '', originalTask: '', tokenUsage: { used: 22000, limit: 1000000, source: 'page' }, draftNonEmpty: false };
      return { generating: false, hasReply: true, replyId: 3, replyFingerprint: 'f1', requests: [], dirRequests: [], files: [], replyText: '', replyError: 'Context length exceeds the maximum token limit.', replyErrorType: 'fatal', originalTask: '', tokenUsage: { used: 990000, limit: 1000000, source: 'page' }, draftNonEmpty: false };
    }
    if (msg.type === 'fill') { fills.push(msg); step++; return { ok: true, sent: true }; }
    throw Error('Unexpected message: ' + msg.type);
  };

  h.get('auto-recover-delay').value = '5';
  h.get('auto-recover').checked = true;
  await h.get('auto-recover').onchange();
  await tick(h);
  // Countdown started (5s remaining) — must NOT have sent yet
  assert.equal(fills.length, 0);
  assert.match(h.status(), /Error detected.*sending "continue where you left off" in 5s/i);

  // Advance clock 5.1s -> sends "continue where you left off"
  now += 5100;
  await h.context.promptFs.autoStep();
  await tick(h);
  assert.equal(fills.length, 1);
  assert.equal(fills[0].prompt, 'continue where you left off');
  assert.equal(fills[0].autoSend, true);
  assert.equal(fills[0].appendTaskMarker, false);

  // Next polls settle cleanly with no error -> done!
  await h.context.promptFs.autoStep(); await tick(h);
  await h.context.promptFs.autoStep(); await tick(h);
  await h.context.promptFs.autoStep(); await tick(h);
  assert.equal(h.get('auto-recover').checked, false);
  assert.match(h.status(), /finished cleanly with no errors/i);

  // Fatal error pauses immediately without retrying
  step = 2;
  h.get('auto-recover').checked = true;
  await h.get('auto-recover').onchange();
  await tick(h);
  assert.equal(fills.length, 1);
  assert.equal(h.get('auto-recover').checked, false);
  assert.match(h.status(), /fatal chat error/i);
});

test('Auto-recover errors does not repeatedly resend continue on an already-handled errored reply', async () => {
  const h = harness();
  let now = 2000000;
  h.context.Date = class extends Date { static now() { return now; } };
  const fills = [];
  h.context.chrome.tabs.sendMessage = async (tabId, msg) => {
    if (msg.type === 'ping') return { ok: true };
    if (msg.type === 'status') {
      return {
        generating: false,
        hasReply: true,
        replyId: 1,
        replyFingerprint: 'stuck-e1',
        requests: [],
        dirRequests: [],
        execRequests: [],
        files: [],
        replyText: '',
        replyError: "Model isn't available right now.",
        replyErrorType: 'retryable',
        replyErrorSource: 'toast',
        originalTask: '',
        tokenUsage: { used: 20000, limit: 1000000, source: 'page' },
        draftNonEmpty: false
      };
    }
    if (msg.type === 'fill') { fills.push(msg); return { ok: true, sent: true }; }
    throw Error('Unexpected message: ' + msg.type);
  };

  h.get('auto-recover-delay').value = '5';
  h.get('auto-recover').checked = true;
  await h.get('auto-recover').onchange();
  await tick(h);
  assert.equal(fills.length, 0);

  now += 5100;
  await h.context.promptFs.autoStep();
  await tick(h);
  assert.equal(fills.length, 1);

  // Even after retry delay elapses again, the exact same replyFingerprint must not re-fire
  now += 25000;
  await h.context.promptFs.autoStep();
  await tick(h);
  now += 25000;
  await h.context.promptFs.autoStep();
  await tick(h);
  assert.equal(fills.length, 1);
  assert.equal(h.get('auto-recover').checked, true);
});

test('concurrent per-tab background sessions isolate state, show attention pills without clobbering viewed tab, and scope stops', async () => {
  const dir = new Directory('project', {
    'a.js': 'export const a = 1;\n',
    'config.js': 'const api_key = "sk-live-secret1234567890";\n'
  });
  const h = harness();
  const tabListeners = h.tabListeners;
  let activeTab = { id: 10, url: 'https://aistudio.google.com/prompts/t10' };
  const tabsById = {
    10: { id: 10, url: 'https://aistudio.google.com/prompts/t10' },
    20: { id: 20, url: 'https://chatgpt.com/c/t20' }
  };
  h.context.chrome.tabs.query = async () => [activeTab];
  h.context.chrome.tabs.get = async id => {
    if (!tabsById[id]) throw Error('No tab: ' + id);
    return tabsById[id];
  };
  const fills = { 10: [], 20: [] };
  let step10 = 0, step20 = 0;
  h.context.chrome.tabs.sendMessage = async (tabId, msg) => {
    if (msg.type === 'ping') return { ok: true };
    if (tabId === 10) {
      if (msg.type === 'status') {
        if (step10 === 0) return { generating: false, hasReply: true, replyId: 1, replyFingerprint: 't10_1', requests: ['a.js'], dirRequests: [], files: [], replyText: 'READ_FILE: a.js', originalTask: 'T10', tokenUsage: { used: 10000, limit: 1000000, source: 'page' }, draftNonEmpty: false };
        return { generating: false, hasReply: true, replyId: 2, replyFingerprint: 't10_2', requests: ['config.js'], dirRequests: [], files: [], replyText: 'READ_FILE: config.js', originalTask: 'T10', tokenUsage: { used: 12000, limit: 1000000, source: 'page' }, draftNonEmpty: false };
      }
      if (msg.type === 'fill') { fills[10].push(msg); step10++; return { ok: true, sent: true }; }
    }
    if (tabId === 20) {
      if (msg.type === 'status') {
        if (step20 === 0) return { generating: false, hasReply: true, replyId: 1, replyFingerprint: 't20_1', requests: ['a.js'], dirRequests: [], files: [], replyText: 'READ_FILE: a.js', originalTask: 'T20', tokenUsage: { used: 20000, limit: 128000, source: 'page' }, draftNonEmpty: false };
        return { generating: true, hasReply: false, replyId: null, replyFingerprint: '', requests: [], dirRequests: [], files: [], replyText: '', originalTask: 'T20', tokenUsage: { used: 22000, limit: 128000, source: 'page' }, draftNonEmpty: false };
      }
      if (msg.type === 'fill') { fills[20].push(msg); step20++; return { ok: true, sent: true }; }
    }
    throw Error('Unexpected message: ' + tabId + ':' + msg.type);
  };

  await h.link(dir);
  const calls = mockOwnedColab(h);
  // Start Auto-serve on Tab 10 -> sends a.js
  await startAuto(h);
  assert.equal(fills[10].length, 1);

  // Switch to Tab 20 -> start Auto-serve on Tab 20 (same a.js request must NOT false-trigger duplicate loop!)
  activeTab = tabsById[20];
  for (const fn of tabListeners.activated) fn({ tabId: 20, windowId: null });
  await tick(h);
  await startAuto(h);
  assert.equal(fills[20].length, 1);
  assert.equal(h.get('auto-sessions').hidden, false);

  // Poll all active sessions: background Tab 10 hits config.js and pauses WITHOUT clobbering viewed Tab 20!
  await h.context.promptFs.autoStep();
  await tick(h);
  assert.equal(h.get('auto-toggle').checked, true); // Tab 20 still running!
  assert.equal(h.get('requests-pane').hidden, true); // Tab 20's UI NOT clobbered by Tab 10's secret pause!

  // Switch back to Tab 10 -> restores Tab 10's requests-pane and paused status
  activeTab = tabsById[10];
  for (const fn of tabListeners.activated) fn({ tabId: 10, windowId: null });
  await tick(h);
  assert.equal(h.get('auto-toggle').checked, false);
  assert.equal(h.get('requests-pane').hidden, false);
  assert.match(h.status(), /contain a secret|possible secret/i);
  assert.deepEqual(calls.filter(c => c.action === 'colabStop'), []);

  // Closing Tab 10 removes its pill while Tab 20 stays active
  delete tabsById[10];
  for (const fn of tabListeners.removed) fn(10);
  await tick(h);
  activeTab = tabsById[20];
  for (const fn of tabListeners.activated) fn({ tabId: 20, windowId: null });
  await tick(h);
  assert.equal(h.get('auto-toggle').checked, true);
  await h.click('auto-stop');
  assert.deepEqual(calls.filter(c => c.action === 'colabStop').map(c => c.reason), ['auto_paused']);
});

test('Auto-serve debounces empty_turn so transient Thinking->code gaps do not pause immediately', async () => {
  const dir = new Directory('project', { 'a.js': 'export const a = 1;\n' });
  const h = harness();
  await h.link(dir);
  let now = 3000000;
  h.context.Date = class extends Date { static now() { return now; } };
  let phase = 'empty';
  h.context.chrome.tabs.sendMessage = async (tabId, msg) => {
    if (msg.type === 'ping') return { ok: true };
    if (msg.type === 'status') {
      if (phase === 'empty') {
        return {
          generating: false,
          hasReply: true,
          replyId: 9,
          replyFingerprint: 'fp-empty-9',
          requests: [],
          dirRequests: [],
          ragRequests: [],
          execRequests: [],
          files: [],
          replyText: '',
          replyError: 'Empty model response after stop',
          replyErrorType: 'retryable',
          replyErrorSource: 'empty_turn',
          originalTask: '',
          tokenUsage: { used: 20000, limit: 1000000, source: 'page' },
          draftNonEmpty: false
        };
      }
      return {
        generating: false,
        hasReply: true,
        replyId: 9,
        replyFingerprint: 'fp-done-9',
        requests: [],
        dirRequests: [],
        ragRequests: [],
        execRequests: [],
        files: [],
        replyText: 'Done!',
        replyError: '',
        replyErrorType: '',
        replyErrorSource: '',
        originalTask: '',
        tokenUsage: { used: 20000, limit: 1000000, source: 'page' },
        draftNonEmpty: false
      };
    }
    throw Error('Unexpected message: ' + msg.type);
  };

  await startAuto(h);
  assert.equal(h.get('auto-toggle').checked, true);
  assert.match(h.get('auto-meta').textContent, /Waiting for reply body/i);

  // Still within 15s grace window -> stays active
  now += 8000;
  await h.context.promptFs.autoStep();
  await tick(h);
  assert.equal(h.get('auto-toggle').checked, true);

  // Reply finishes mounting before 15s -> clears empty wait cleanly without pausing
  phase = 'done';
  now += 2000;
  await h.context.promptFs.autoStep();
  await tick(h);
  await h.context.promptFs.autoStep();
  await tick(h);
  await h.context.promptFs.autoStep();
  await tick(h);
  assert.equal(h.get('auto-toggle').checked, false);
  assert.match(h.status(), /Auto-serve complete/i);

  // Persistent empty_turn past 15s grace -> pauses with empty_turn error
  phase = 'empty';
  await startAuto(h);
  assert.equal(h.get('auto-toggle').checked, true);
  now += 14000;
  await h.context.promptFs.autoStep();
  await tick(h);
  assert.equal(h.get('auto-toggle').checked, true);
  now += 2000;
  await h.context.promptFs.autoStep();
  await tick(h);
  assert.equal(h.get('auto-toggle').checked, false);
  assert.match(h.status(), /Empty model response after stop/i);
});

test('detectReplyErrorInfo ignores empty_turn for .code-block and bounds getNonThoughtText to scope', () => {
  const ctx = { console, TextEncoder, TextDecoder, Map, Set, JSON };
  vm.createContext(ctx);
  vm.runInContext(['src/shared.js', 'src/edits.js', 'src/replies.js'].map(f => fs.readFileSync(path.join(__dirname, '..', f), 'utf8')).join('\n'), ctx);
  const doc = { querySelectorAll: () => [] };
  const codeBlockOnly = {
    nodeType: 1,
    tagName: 'DIV',
    children: [],
    childNodes: [],
    matches: () => false,
    closest: () => null,
    querySelector: sel => sel.includes('.code-block') ? {} : null,
    querySelectorAll: () => [],
    style: {}
  };
  assert.equal(ctx.promptFs.detectReplyErrorInfo(codeBlockOnly, doc, { sawGeneration: true }), null);

  const ancestorCodeBlock = {
    nodeType: 1,
    tagName: 'DIV',
    matches: sel => sel.includes('.code-block'),
    parentElement: null,
    closest: () => null
  };
  const scope = {
    nodeType: 1,
    tagName: 'DIV',
    parentElement: ancestorCodeBlock,
    matches: () => false,
    closest: () => null,
    querySelector: () => null,
    querySelectorAll: () => [],
    style: {},
    children: [],
    childNodes: [{ nodeType: 3, nodeValue: 'Reply text inside wrapper' }]
  };
  assert.equal(ctx.promptFs.detectReplyErrorInfo(scope, doc, { sawGeneration: true }), null);
});

test('Colab guard-stopped exec preserves partial stdout/stderr/autoStopped, skips later batch steps, keeps Stop enabled, and labels progress', async () => {
  const dir = new Directory('project', { 'train.py': 'print("epoch 1")\n' });
  const h = harness();
  await h.link(dir);
  h.get('opt-exec').checked = true;
  h.get('opt-exec-auto').checked = true;
  h.get('opt-colab').checked = true;

  h.get('set-colabExecTimeoutMin').value = '9999';
  h.get('set-colabExecTimeoutMin').onchange();
  assert.equal(h.get('set-colabExecTimeoutMin').value, '2880');
  h.get('set-colabStallMin').value = '0';
  h.get('set-colabStallMin').onchange();
  assert.equal(h.get('set-colabStallMin').value, '1');

  let onMessage;
  let pendingExec = null;
  const hostCalls = [];
  h.context.chrome.runtime.connectNative = () => ({
    onMessage: { addListener(fn) { onMessage = fn; } },
    onDisconnect: { addListener() {} },
    postMessage(msg) {
      hostCalls.push(msg);
      if (msg.action === 'ping') return onMessage({ id: msg.id, ok: true, dcg: false, pxpipe: false });
      if (msg.action === 'guardCheck') return onMessage({ id: msg.id, ok: true, engine: 'builtin', dcg: false, results: (msg.items || []).map(() => ({ blocked: false, reasons: [] })) });
      if (msg.action === 'colabStatus') {
        return onMessage({
          id: msg.id, ok: true, installed: true, signedIn: true,
          usage: { balance: 400, ratePerHr: 1.5, active: 1 },
          sessions: [{ name: 'pfs-t4-1', owned: true, profile: 't4', status: 'running', startedAt: new Date().toISOString(), sessionSpent: 0.5 }]
        });
      }
      if (msg.action === 'colabExec') {
        pendingExec = msg;
        onMessage({ id: msg.id, event: 'colabProgress', phase: 'exec', indeterminate: false, pct: 10, state: 'running', message: 'Running on Colab…', detail: 'elapsed 2s' });
        return;
      }
      if (msg.action === 'colabStart') {
        return onMessage({ id: msg.id, ok: true, reused: false, session: 'pfs-t4-unexpected', profile: 't4', ms: 10 });
      }
      if (msg.action === 'kill') {
        onMessage({ id: msg.id, ok: true, killed: true, killedColab: ['pfs-t4-1'] });
        if (pendingExec) {
          const p = pendingExec;
          pendingExec = null;
          onMessage({ id: p.id, ok: true, killed: true, autoStopped: true, session: 'pfs-t4-1', exitCode: -1, durationMs: 2500, cwd: '/content/work', stdout: 'partial output\n', stderr: 'Stopped by user.' });
        }
        return;
      }
      onMessage({ id: msg.id, ok: true });
    }
  });

  const fills = [];
  h.context.chrome.tabs.sendMessage = async (tabId, msg) => {
    if (msg.type === 'ping') return { ok: true };
    if (msg.type === 'status') {
      return {
        generating: false,
        hasReply: true,
        replyId: 1,
        replyFingerprint: 'colab-guard-1',
        requests: [],
        dirRequests: [],
        ragRequests: [],
        execRequests: [
          { kind: 'code', lang: 'python', code: 'print("epoch 1")', target: 'colab', fp: 'c1' },
          { kind: 'cmd', lang: 'cmd', code: 'echo step2', target: 'colab', fp: 'c2' }
        ],
        files: [],
        replyText: 'RUN_CODE@colab: python\nprint("epoch 1")\nRUN_CMD@colab: echo step2',
        originalTask: 'Train model',
        tokenUsage: { used: 10000, limit: 1000000, source: 'page' },
        draftNonEmpty: false
      };
    }
    if (msg.type === 'fill') { fills.push(msg); return { ok: true, sent: true }; }
    throw Error('Unexpected message: ' + msg.type);
  };

  await startAuto(h);
  await h.context.promptFs.autoStep(); await tick(h);
  const autoStart = h.context.promptFs.autoStep();
  for (let i = 0; i < 20 && !pendingExec; i++) await tick(h);
  assert.ok(pendingExec, 'colabExec should be in flight');
  assert.equal(h.get('colab-progress').hidden, false);
  assert.equal(h.get('colab-progress-label').textContent, 'Colab exec');
  assert.equal(h.get('colab-stop').disabled, false);

  const execMsg = pendingExec;
  pendingExec = null;
  onMessage({
    id: execMsg.id,
    ok: false,
    guardBlocked: true,
    autoStopped: true,
    stalled: true,
    timedOut: false,
    session: 'pfs-t4-1',
    exitCode: -1,
    durationMs: 4200,
    cwd: '/content/work',
    stdout: 'epoch 1 loss=0.42\n',
    stderr: 'partial stderr',
    error: 'Stopped by Colab guard: No output or GPU/CPU activity for 60s (activity watchdog); auto-stopping "pfs-t4-1" to stop compute charges.'
  });
  await autoStart;
  await tick(h);

  assert.equal(fills.length, 1);
  assert.match(fills[0].prompt, /epoch 1 loss=0\.42/);
  assert.match(fills[0].prompt, /partial stderr/);
  assert.match(fills[0].prompt, /auto-stopped/i);
  assert.doesNotMatch(fills[0].prompt, /exit code unavailable.*epoch 1/);
  assert.equal(hostCalls.filter(c => c.action === 'colabStart').length, 0, 'must not auto-start a fresh runtime after guard stop');
  assert.match(fills[0].prompt, /Skipped because an earlier Colab step in this batch was stopped by a runtime guard/);
});

test('resilience hardening: quota classification + model switch, 300k sector auto-rollover, non-blocking auto-recover, crashed tab reload, and thought-only guard', async () => {
  // 1. Quota classification + reset parsing + thought-only whyGenerating guard
  const rctx = { console, TextEncoder, TextDecoder, Map, Set, JSON };
  vm.createContext(rctx);
  vm.runInContext(['src/shared.js', 'src/edits.js', 'src/replies.js'].map(f => fs.readFileSync(path.join(__dirname, '..', f), 'utf8')).join('\n'), rctx);
  const quotaToast = {
    nodeType: 1, tagName: 'MAT-SNACK-BAR-CONTAINER', hidden: false, style: {},
    innerText: 'Quota exceeded: you have reached the daily limit of requests for this model (resets in 12 hours, 36 minutes). Please select a different model, or try again tomorrow.',
    textContent: 'Quota exceeded: you have reached the daily limit of requests for this model (resets in 12 hours, 36 minutes). Please select a different model, or try again tomorrow.',
    getAttribute: () => null, closest: () => null, querySelectorAll: () => [], getClientRects: () => [{ width: 100, height: 20 }]
  };
  const qInfo = rctx.promptFs.detectReplyErrorInfo(null, { querySelectorAll: sel => sel.includes('mat-snack-bar-container') ? [quotaToast] : [] });
  assert.equal(qInfo.type, 'quota');
  assert.equal(qInfo.resetMs, (12 * 60 + 36) * 60_000);

  const thoughtChild = { nodeType: 1, tagName: 'MS-THOUGHT-CHUNK', hidden: false, textContent: 'Thinking about next step...', matches: sel => sel.includes('ms-thought-chunk'), closest: () => null, parentElement: null };
  const thoughtOnlyScope = {
    nodeType: 1, tagName: 'DIV', hidden: false, innerText: 'Model · 9:30 PM\nThought for 8s', textContent: 'Model · 9:30 PM\nThought for 8s',
    matches: () => false,
    querySelector: sel => sel.includes('ms-thought-chunk') ? thoughtChild : null,
    querySelectorAll: () => [],
    childNodes: [{ nodeType: 3, nodeValue: 'Model · 9:30 PM ' }, thoughtChild],
    children: [thoughtChild]
  };
  assert.equal(rctx.promptFs.isGenerating({ querySelectorAll: () => [] }, thoughtOnlyScope), true);

  // 2. Non-blocking Auto-recover toggle while Auto-serve is in-flight + quota model switch + crashed tab auto-reload + 300k sector auto-rollover
  const storageData = new Map();
  const fakeLocalStorage = {
    async get(k) {
      if (Array.isArray(k)) return Object.fromEntries(k.map(x => [x, storageData.get(x)]));
      return { [k]: storageData.get(k) };
    },
    async set(obj) { for (const [k, v] of Object.entries(obj)) storageData.set(k, v); }
  };
  const dir = new Directory('project', { 'a.js': 'export const a = 1;\n', 'b.js': 'export const b = 2;\n' });
  const h = harness({ localStorage: fakeLocalStorage });
  await h.link(dir);
  let resolveStatus = null;
  let reloadCount = 0;
  let crashOnce = false;
  let tabObj = { id: 10, url: 'https://aistudio.google.com/prompts/p1', status: 'complete' };
  const fills = [];
  const switches = [];
  h.context.chrome.tabs.query = async () => [tabObj];
  h.context.chrome.tabs.get = async id => (id === 10 ? tabObj : { id, url: 'https://aistudio.google.com/prompts/new_chat', status: 'complete' });
  h.context.chrome.tabs.reload = async id => { if (id === 10) { reloadCount++; crashOnce = false; } };
  const createdTabs = [];
  h.context.chrome.tabs.create = async opts => { const t = { id: 20 + createdTabs.length, url: opts.url, status: 'complete' }; createdTabs.push(t); return t; };

  let mode = 'pending';
  h.context.chrome.tabs.sendMessage = async (tabId, msg) => {
    if (msg.type === 'ping') return { ok: true };
    if (msg.type === 'switchModel') { switches.push(msg); return { ok: true, model: 'Gemini 4 Neon', previousModel: 'Gemini Helium' }; }
    if (msg.type === 'fill') { fills.push({ tabId, ...msg }); return { ok: true, sent: true }; }
    if (msg.type === 'status') {
      if (tabId !== 10) {
        return {
          generating: true, hasReply: false, replyId: null, replyFingerprint: '',
          requests: [], dirRequests: [], ragRequests: [], execRequests: [], files: [],
          replyText: '', originalTask: 'Finish phase 2',
          tokenUsage: { used: 5000, limit: 1000000, source: 'page' }, draftNonEmpty: false
        };
      }
      if (crashOnce) throw Error('Could not establish connection. Receiving end does not exist.');
      if (mode === 'pending') return new Promise(r => { resolveStatus = r; });
      if (mode === 'quota') {
        return {
          generating: false, hasReply: true, replyId: 2, replyFingerprint: 'q-fp',
          requests: [], dirRequests: [], ragRequests: [], execRequests: [], files: [],
          replyText: '', replyError: 'Quota exceeded: daily limit reached (resets in 12 hours, 36 minutes).',
          replyErrorType: 'quota', replyErrorSource: 'toast', replyErrorResetMs: (12 * 60 + 36) * 60_000,
          currentModel: 'Gemini Helium', originalTask: 'Finish phase 2',
          tokenUsage: { used: 220000, limit: 1000000, source: 'page' }, draftNonEmpty: false
        };
      }
      if (mode === 'reloaded_handled') {
        return {
          generating: false, hasReply: true, replyId: 1, replyFingerprint: 'fp-a',
          requests: ['a.js'], dirRequests: [], ragRequests: [], execRequests: [], files: [],
          replyText: 'READ_FILE: a.js', originalTask: 'Finish phase 2',
          tokenUsage: { used: 250000, limit: 1000000, source: 'page' }, draftNonEmpty: false
        };
      }
      if (mode === 'rollover_trigger') {
        return {
          generating: false, hasReply: true, replyId: 3, replyFingerprint: 'fp-roll-1',
          requests: ['b.js'], dirRequests: [], ragRequests: [], execRequests: [], files: [],
          replyText: 'READ_FILE: b.js', originalTask: 'Finish phase 2',
          tokenUsage: { used: 305000, limit: 1000000, source: 'page' }, draftNonEmpty: false
        };
      }
      if (mode === 'rollover_wrap_reply') {
        return {
          generating: false, hasReply: true, replyId: 4, replyFingerprint: 'fp-roll-2',
          requests: [], dirRequests: [], ragRequests: [], execRequests: [], files: [],
          replyText: 'HANDOFF_STATE:\n1. Completed a.js\n2. Next inspect b.js',
          originalTask: 'Finish phase 2',
          tokenUsage: { used: 310000, limit: 1000000, source: 'page' }, draftNonEmpty: false
        };
      }
      return {
        generating: true, hasReply: false, replyId: null, replyFingerprint: '',
        requests: [], dirRequests: [], ragRequests: [], execRequests: [], files: [],
        replyText: '', originalTask: 'Finish phase 2',
        tokenUsage: { used: 5000, limit: 1000000, source: 'page' }, draftNonEmpty: false
      };
    }
    throw Error('Unexpected message: ' + msg.type);
  };

  h.get('auto-toggle').checked = true;
  const startP = h.get('auto-toggle').onchange();
  for (let i = 0; i < 10 && !resolveStatus; i++) await tick(h);
  assert.ok(resolveStatus, 'pollAutoStep should be suspended on status');

  // Arming Auto-recover while Auto-serve is inFlight MUST succeed immediately!
  h.get('auto-recover').checked = true;
  await h.get('auto-recover').onchange();
  assert.equal(h.get('auto-recover').checked, true, 'Auto-recover must arm without blocking while inFlight');
  assert.match(h.status(), /Error auto-recover enabled/i);

  // Resolve initial status with READ_FILE: a.js (marks fp-a as handled + persisted)
  resolveStatus({
    generating: false, hasReply: true, replyId: 1, replyFingerprint: 'fp-a',
    requests: ['a.js'], dirRequests: [], ragRequests: [], execRequests: [], files: [],
    replyText: 'READ_FILE: a.js', originalTask: 'Finish phase 2',
    tokenUsage: { used: 100000, limit: 1000000, source: 'page' }, draftNonEmpty: false
  });
  await startP;
  await tick(h);
  assert.equal(fills.length, 1);

  // Quota hit -> auto-switches to non-paid fallback model and sends continue
  mode = 'quota';
  await h.context.promptFs.autoStep(10);
  await tick(h);
  assert.equal(switches.length, 1);
  assert.equal(fills.length, 2);
  assert.equal(fills[1].prompt, 'continue where you left off');

  // Simulated renderer crash -> auto-reloads tab and resumes without re-serving fp-a
  crashOnce = true;
  mode = 'reloaded_handled';
  await h.context.promptFs.autoStep(10);
  await tick(h);
  assert.equal(reloadCount, 1, 'crashed tab should auto-reload when Auto-recover is on');
  assert.equal(fills.length, 3);
  assert.equal(fills[2].prompt, 'continue where you left off');
  assert.doesNotMatch(fills[2].prompt, /FILE: a\.js/);
  assert.equal(h.get('auto-toggle').checked, true);

  // 3. Sector auto-rollover at 300k tokens -> settles request, wraps up, opens fresh chat tab, submits Sector 2 continuation
  h.get('opt-auto-rollover').checked = true;
  h.get('opt-auto-rollover').onchange();
  mode = 'rollover_trigger';
  await h.context.promptFs.autoStep(10); await tick(h);
  await h.context.promptFs.autoStep(10); await tick(h);
  assert.equal(fills.length, 4);
  assert.match(fills[3].prompt, /SECTOR 1 ROLLOVER CHECKPOINT/);

  mode = 'rollover_wrap_reply';
  await h.context.promptFs.autoStep(10); await tick(h);
  await h.context.promptFs.autoStep(10); await tick(h);
  await h.context.promptFs.autoStep(10); await tick(h);
  assert.equal(createdTabs.length, 1, 'auto-rollover should open a fresh chat tab');
  assert.equal(createdTabs[0].url, 'https://aistudio.google.com/prompts/new_chat');
  const freshFill = fills.find(f => f.tabId === createdTabs[0].id);
  assert.ok(freshFill, 'fresh chat tab must receive the Sector 2 continuation prompt');
  assert.match(freshFill.prompt, /SECTOR 2 CONTINUATION/);
  assert.match(freshFill.prompt, /Completed a\.js/);
  assert.equal(h.get('resume-sector').hidden, false, 'saved sector handoff button should be visible');
});

test('extractLatestReplyText strips AI Studio toolbar/footer icons and keeps prose and code blocks', () => {
  const rctx = { console, TextEncoder, TextDecoder, Map, Set, JSON };
  vm.createContext(rctx);
  vm.runInContext(['src/shared.js', 'src/edits.js', 'src/replies.js'].map(f => fs.readFileSync(path.join(__dirname, '..', f), 'utf8')).join('\n'), rctx);
  const el = (tag, attrs = {}, children = [], text = '') => {
    const node = {
      nodeType: 1, tagName: tag.toUpperCase(), attributes: attrs, className: attrs.class || '',
      hidden: Boolean(attrs.hidden), children: [], childNodes: [], parentElement: null,
      textContent: text, innerText: text,
      getAttribute(k) { return this.attributes[k] ?? null; },
      matches(sel) {
        return sel.split(',').map(s => s.trim()).filter(Boolean).some(part => {
          const lower = part.toLowerCase();
          if (lower === this.tagName.toLowerCase()) return true;
          if (lower.startsWith('.')) return this.className.split(/\s+/).includes(lower.slice(1));
          const cm = lower.match(/^\[class\*="([^"]+)"(?:\s+i)?\]$/);
          if (cm) return this.className.toLowerCase().includes(cm[1].toLowerCase());
          const tm = lower.match(/^\[data-testid="([^"]+)"\]$/);
          if (tm) return this.attributes['data-testid'] === tm[1];
          return false;
        });
      },
      closest(sel) {
        let cur = this;
        while (cur) {
          if (cur.matches?.(sel) || (sel.includes('[hidden]') && cur.hidden) || (sel.includes('[aria-hidden="true"]') && cur.attributes?.['aria-hidden'] === 'true')) return cur;
          cur = cur.parentElement;
        }
        return null;
      },
      querySelector(sel) { return this.querySelectorAll(sel)[0] || null; },
      querySelectorAll(sel) {
        const out = [];
        const visit = n => { for (const c of n.children || []) { if (c.matches?.(sel)) out.push(c); visit(c); } };
        visit(this);
        return out;
      }
    };
    for (const c of children) {
      if (typeof c === 'string') node.childNodes.push({ nodeType: 3, nodeValue: c, textContent: c, parentElement: node });
      else { c.parentElement = node; node.children.push(c); node.childNodes.push(c); }
    }
    return node;
  };
  const turn = el('ms-chat-turn', {}, [
    el('ms-thought-chunk', {}, [], 'Internal thinking notes'),
    el('div', { class: 'actions-container' }, [
      el('button', {}, [el('mat-icon', {}, [], 'edit')]),
      el('button', {}, [el('mat-icon', {}, [], 'more_vert')])
    ]),
    el('ms-chat-turn-options', {}, [], 'copy_all'),
    el('p', {}, ['Completed patch in src/app.js cleanly.']),
    el('ms-code-block', {}, [
      el('button', {}, [el('mat-icon', {}, [], 'content_copy')]),
      el('pre', {}, [el('code', {}, [], 'const answer = 42;')])
    ]),
    el('span', { class: 'sr-only' }, [], 'Screen reader label'),
    el('span', { class: 'cdk-visually-hidden' }, [], 'Hidden a11y label'),
    el('div', { class: 'turn-footer' }, [
      el('button', {}, [el('mat-icon', {}, [], 'thumb_up')]),
      el('button', {}, [el('mat-icon', {}, [], 'thumb_down')]),
      el('span', {}, [], '12:57 AM · 31.6s')
    ]),
    el('ms-turn-footer', {}, [], 'Model footer timestamp')
  ]);
  const cleaned = rctx.promptFs.extractLatestReplyText(turn);
  assert.match(cleaned, /Completed patch in src\/app\.js cleanly\./);
  assert.match(cleaned, /const answer = 42;/);
  for (const noise of ['Internal thinking notes', 'edit', 'more_vert', 'copy_all', 'content_copy', 'thumb_up', 'thumb_down', '12:57 AM', '31.6s', 'Screen reader label', 'Hidden a11y label', 'Model footer timestamp']) {
    assert.ok(!cleaned.includes(noise), `Expected extractLatestReplyText to strip "${noise}", got: ${cleaned}`);
  }
});

test('cross-session handoff URL paste, tab reuse, fill-here, quota overflow rotation, and shared host handoff sync', async () => {
  const storageData = new Map();
  const fakeLocalStorage = {
    async get(k) {
      if (Array.isArray(k)) return Object.fromEntries(k.map(x => [x, storageData.get(x)]));
      return { [k]: storageData.get(k) };
    },
    async set(obj) { for (const [k, v] of Object.entries(obj)) storageData.set(k, v); }
  };
  const dir = new Directory('project', { 'a.js': 'export const a = 1;\n' });
  const h = harness({ localStorage: fakeLocalStorage });

  const hostCalls = [];
  let hostHandoff = null;
  let onHostMsg;
  h.context.chrome.runtime.connectNative = () => ({
    onMessage: { addListener(fn) { onHostMsg = fn; } },
    onDisconnect: { addListener() {} },
    postMessage(msg) {
      hostCalls.push(msg);
      if (msg.action === 'handoffSave') {
        hostHandoff = msg.handoff;
        return onHostMsg({ id: msg.id, ok: true, handoff: msg.handoff });
      }
      if (msg.action === 'handoffLoad') {
        return onHostMsg({ id: msg.id, ok: true, handoff: hostHandoff });
      }
      onHostMsg({ id: msg.id, ok: true });
    }
  });

  // Pre-seed older local handoff and newer host handoff (simulating Chrome Instance 2).
  storageData.set('handoff:project', {
    version: 1, folder: 'project', sectorNum: 2, reason: 'wrap_up',
    createdAt: '2026-12-19T10:00:00.000Z', promptText: 'OLD LOCAL SECTOR 2'
  });
  hostHandoff = {
    version: 1, folder: 'project', sectorNum: 4, reason: 'quota_overflow',
    createdAt: '2026-12-19T12:00:00.000Z', promptText: 'NEWER HOST SECTOR 4',
    targetUrl: 'https://aistudio.google.com/u/1/prompts/new_chat'
  };
  await h.link(dir);
  assert.equal(h.get('resume-sector').hidden, false);
  assert.equal(h.get('resume-sector').textContent, 'Resume Sector 4');

  // Clicking Resume Sector refreshes from host even if local memory was older.
  hostHandoff = {
    version: 1, folder: 'project', sectorNum: 5, reason: 'quota_overflow',
    createdAt: '2026-12-19T13:00:00.000Z', promptText: 'FRESHEST HOST SECTOR 5',
    targetUrl: 'https://aistudio.google.com/u/1/prompts/new_chat'
  };
  await h.get('resume-sector').onclick();
  assert.equal(h.get('handoff-pane').hidden, false);
  assert.equal(h.get('handoff-prompt').value, 'FRESHEST HOST SECTOR 5');
  assert.equal(h.get('handoff-target-url').value, 'https://aistudio.google.com/u/1/prompts/new_chat');

  // Track tab queries/updates/creates/sends.
  const tabMap = new Map([
    [10, { id: 10, url: 'https://aistudio.google.com/u/0/prompts/new_chat', status: 'complete' }],
    [15, { id: 15, url: 'https://aistudio.google.com/u/1/prompts/new_chat', status: 'complete' }]
  ]);
  const createdTabs = [];
  const updatedTabs = [];
  const fills = [];
  let activeTabId = 10;
  let quotaTabIds = new Set();
  h.context.chrome.tabs.query = async () => [...tabMap.values()].map(t => ({ ...t, active: t.id === activeTabId }));
  h.context.chrome.tabs.get = async id => tabMap.get(id) || null;
  h.context.chrome.tabs.update = async (id, opts) => {
    updatedTabs.push({ id, ...opts });
    if (opts.active) activeTabId = id;
    return tabMap.get(id) || null;
  };
  h.context.chrome.tabs.create = async opts => {
    const t = { id: 20 + createdTabs.length, url: opts.url, status: 'complete' };
    createdTabs.push(t);
    tabMap.set(t.id, t);
    if (opts.active) activeTabId = t.id;
    return t;
  };
  h.context.chrome.tabs.sendMessage = async (tabId, msg) => {
    if (msg.type === 'ping') return { ok: true };
    if (msg.type === 'switchModel') return { ok: false, error: 'no fallback' };
    if (msg.type === 'fill') { fills.push({ tabId, ...msg }); return { ok: true, sent: true }; }
    if (msg.type === 'status') {
      if (quotaTabIds.has(tabId)) {
        return {
          generating: false, hasReply: true, replyId: 9, replyFingerprint: 'q-' + tabId,
          requests: [], dirRequests: [], ragRequests: [], execRequests: [], files: [],
          replyText: 'Completed step 1.', replyError: 'Quota exceeded: reached daily limit.',
          replyErrorType: 'quota', replyErrorSource: 'toast', currentModel: 'Gemini 4 Neon',
          originalTask: 'Keep going', tokenUsage: { used: 50000, limit: 1000000, source: 'page' },
          draftNonEmpty: false
        };
      }
      return {
        generating: true, hasReply: false, replyId: null, replyFingerprint: '',
        requests: [], dirRequests: [], ragRequests: [], execRequests: [], files: [],
        replyText: '', originalTask: 'Keep going',
        tokenUsage: { used: 50000, limit: 1000000, source: 'page' }, draftNonEmpty: false
      };
    }
    throw Error('Unexpected message: ' + msg.type);
  };

  // Invalid target URLs must be rejected without creating/querying tabs.
  for (const badUrl of ['javascript:alert(1)', 'http://aistudio.google.com/prompts/new_chat', 'file:///etc/passwd', 'https://evil.example/chat']) {
    h.get('handoff-target-url').value = badUrl;
    h.get('handoff-pane').hidden = false;
    await h.click('launch-fresh-chat');
    assert.match(h.status(), /supported HTTPS/i);
    assert.equal(createdTabs.length, 0, badUrl);
  }

  // Exact normalized URL already open in tab 15 -> focus & reuse tab 15 (no duplicate tab created).
  h.get('handoff-target-url').value = 'https://aistudio.google.com/u/1/prompts/new_chat#frag';
  await h.click('launch-fresh-chat');
  assert.equal(createdTabs.length, 0, 'existing tab with matching normalized URL must be reused');
  assert.ok(updatedTabs.some(u => u.id === 15 && u.active === true));
  assert.equal(fills.at(-1).tabId, 15);
  assert.equal(fills.at(-1).prompt, 'FRESHEST HOST SECTOR 5');
  assert.equal(h.get('handoff-pane').hidden, true);
  assert.equal(h.get('auto-toggle').checked, true);
  assert.equal(h.get('auto-recover').checked, true);

  // Valid URL NOT yet open -> creates new tab.
  h.get('handoff-pane').hidden = false;
  h.get('handoff-prompt').value = 'SECTOR 6 PROMPT';
  h.get('handoff-target-url').value = 'https://claude.ai/new';
  await h.click('launch-fresh-chat');
  assert.equal(createdTabs.length, 1);
  assert.equal(createdTabs[0].url, 'https://claude.ai/new');
  assert.equal(fills.at(-1).tabId, createdTabs[0].id);

  // Blank target URL -> falls back to sites.freshChatUrl(host).
  h.get('handoff-pane').hidden = false;
  h.get('handoff-prompt').value = 'SECTOR 7 PROMPT';
  h.get('handoff-target-url').value = '';
  await h.click('launch-fresh-chat');
  assert.equal(createdTabs.length, 2);
  assert.equal(createdTabs[1].url, 'https://claude.ai/new');

  // Fill & start auto here -> submits into currently active tab and arms Auto-serve + Auto-recover.
  activeTabId = 10;
  h.get('handoff-pane').hidden = false;
  h.get('handoff-prompt').value = 'RESUME HERE PROMPT';
  await h.click('resume-here-handoff');
  assert.equal(fills.at(-1).tabId, 10);
  assert.equal(fills.at(-1).prompt, 'RESUME HERE PROMPT');
  assert.equal(h.get('handoff-pane').hidden, true);
  assert.equal(h.get('auto-toggle').checked, true);
  assert.equal(h.get('auto-recover').checked, true);

  // Quota auto-overflow rotation: skips invalid & current (/u/0/), rotates tab 10 -> tab 15 (/u/1/), then tab 15 -> /u/2/, keeps Colab alive, and saves to host.
  h.get('set-overflowChatUrls').value = [
    'http://aistudio.google.com/bad',
    'https://aistudio.google.com/u/0/prompts/new_chat',
    'https://aistudio.google.com/u/1/prompts/new_chat',
    'https://aistudio.google.com/prompts/new_chat?authuser=2'
  ].join('\n');
  h.get('set-overflowChatUrls').onchange();
  quotaTabIds.add(10);
  const savesBefore = hostCalls.filter(c => c.action === 'handoffSave').length;
  await h.context.promptFs.autoStep(10);
  await tick(h);
  assert.equal(activeTabId, 15, 'quota overflow should rotate from /u/0/ to existing /u/1/ tab');
  assert.equal(hostCalls.filter(c => c.action === 'handoffSave').length, savesBefore + 1);
  assert.equal(hostHandoff.targetUrl, 'https://aistudio.google.com/u/1/prompts/new_chat');
  assert.equal(hostCalls.filter(c => c.action === 'colabStop').length, 0, 'quota overflow must keep Colab alive');

  // Second quota hit on tab 15 (/u/1/) rotates forward to ?authuser=2 without bouncing back to /u/1/.
  quotaTabIds.add(15);
  await h.context.promptFs.autoStep(15);
  await tick(h);
  assert.equal(createdTabs.length, 3);
  assert.equal(createdTabs[2].url, 'https://aistudio.google.com/prompts/new_chat?authuser=2');
  assert.equal(hostCalls.filter(c => c.action === 'colabStop').length, 0);
});

test('per-folder opt-auto-send-secrets allows possible-secret files/outputs in Auto-serve while keeping sensitive files blocked', async () => {
  const storageData = new Map();
  const fakeLocalStorage = {
    async get(k) {
      if (Array.isArray(k)) return Object.fromEntries(k.map(x => [x, storageData.get(x)]));
      return { [k]: storageData.get(k) };
    },
    async set(obj) { for (const [k, v] of Object.entries(obj)) storageData.set(k, v); }
  };
  const dir = new Directory('project', {
    'config.js': 'const api_key = "sk-abcdefghijklmnopqrstuvwxyz123456";\n',
    '.env': 'SECRET=1\n'
  });
  const h = harness({ localStorage: fakeLocalStorage });
  await h.link(dir);
  assert.equal(h.get('opt-auto-send-secrets').checked, false, 'override must default to off');

  h.get('opt-auto-send-secrets').checked = true;
  h.get('opt-auto-send-secrets').onchange();
  assert.equal(storageData.get('folder:project').autoSendSecrets, true);

  let onHostMsg;
  h.context.chrome.runtime.connectNative = () => ({
    onMessage: { addListener(fn) { onHostMsg = fn; } },
    onDisconnect: { addListener() {} },
    postMessage(msg) {
      if (msg.action === 'guardCheck') {
        return onHostMsg({ id: msg.id, ok: true, dcg: false, results: msg.items.map(() => ({ blocked: false, reasons: [] })) });
      }
      if (msg.action === 'exec') {
        return onHostMsg({ id: msg.id, ok: true, exitCode: 0, durationMs: 5, cwd: '/proj', stdout: 'fixture="sk_live_1234567890abcdef"\n', stderr: '' });
      }
      onHostMsg({ id: msg.id, ok: true });
    }
  });

  h.get('opt-exec').checked = true;
  h.get('opt-exec-auto').checked = true;
  const fills = [];
  let replyMode = 'file';
  h.context.chrome.tabs.sendMessage = async (tabId, msg) => {
    if (msg.type === 'ping') return { ok: true };
    if (msg.type === 'fill') { fills.push(msg); return { ok: true, sent: true }; }
    if (msg.type === 'status') {
      if (replyMode === 'file') {
        return {
          generating: false, hasReply: true, replyId: 1, replyFingerprint: 'sec-ov-1',
          requests: ['config.js', '.env'], dirRequests: [], ragRequests: [], execRequests: [], files: [],
          replyText: 'READ_FILE: config.js\nREAD_FILE: .env', originalTask: 'Task',
          tokenUsage: { used: 10000, limit: 1000000, source: 'page' }, draftNonEmpty: false
        };
      }
      return {
        generating: false, hasReply: true, replyId: 2, replyFingerprint: 'sec-ov-2',
        requests: [], dirRequests: [], ragRequests: [],
        execRequests: [{ kind: 'cmd', lang: 'cmd', code: 'echo fixture', target: 'local', fp: 'ex-sec-1' }],
        files: [], replyText: 'RUN_CMD: echo fixture', originalTask: 'Task',
        tokenUsage: { used: 12000, limit: 1000000, source: 'page' }, draftNonEmpty: false
      };
    }
    throw Error('Unexpected message: ' + msg.type);
  };

  await startAuto(h);
  assert.equal(fills.length, 1, 'possible-secret file should be auto-sent when override is enabled');
  assert.match(fills[0].prompt, /FILE: config\.js/);
  assert.match(fills[0].prompt, /sk-abcdefghijklmnopqrstuvwxyz123456/);
  assert.doesNotMatch(fills[0].prompt, /SECRET=1/, 'sensitive .env must stay blocked');
  assert.match(fills[0].prompt, /\.env.*sensitive, not sent/i);
  assert.match(h.status(), /possible-secret/i);

  replyMode = 'exec';
  await h.context.promptFs.autoStep(); await tick(h);
  await h.context.promptFs.autoStep(); await tick(h);
  await h.context.promptFs.autoStep(); await tick(h);
  assert.equal(fills.length, 2, 'exec output with possible secret should auto-send when override is enabled');
  assert.match(fills[1].prompt, /sk_live_1234567890abcdef/);
  assert.equal(h.get('auto-toggle').checked, true);

  // Linking another folder without the pref resets the toggle back to off.
  const otherDir = new Directory('other', { 'a.js': 'export const a = 1;\n' });
  await h.link(otherDir);
  assert.equal(h.get('opt-auto-send-secrets').checked, false);
});

test('Auto-serve stays armed across background tab access loss, transient RPC errors, hidden empty_turn, and stale onActivated', async () => {
  const dir = new Directory('project', { 'a.js': 'export const a = 1;\n' });
  const h = harness();
  await h.link(dir);

  let now = 5000000;
  h.context.Date = class extends Date { static now() { return now; } };

  const tab10 = { id: 10, url: 'https://aistudio.google.com/prompts/run10' };
  const tab20 = { id: 20, url: 'https://aistudio.google.com/prompts/other20' };
  let activeTab = tab10;
  let resolveTab20 = null;
  h.context.chrome.tabs.query = async () => [activeTab];
  h.context.chrome.tabs.get = async id => {
    if (id === 10) return tab10;
    if (id === 20) return await new Promise(res => { resolveTab20 = () => res(tab20); });
    throw Error('No tab: ' + id);
  };

  let mode = 'idle';
  let transientFails = 0;
  const fills = [];
  const origExec = h.context.chrome.scripting.executeScript;
  h.context.chrome.scripting.executeScript = async () => {
    if (mode === 'access_lost') throw Error('Cannot access contents of the page. Extension manifest must request permission to access the respective host.');
    return origExec();
  };
  h.context.chrome.tabs.sendMessage = async (tabId, msg) => {
    if (msg.type === 'ping') {
      if (mode === 'access_lost') throw Error('Could not establish connection.');
      return { ok: true };
    }
    if (msg.type === 'fill') {
      fills.push({ tabId, prompt: msg.prompt });
      return { ok: true, sent: true };
    }
    if (msg.type === 'status') {
      if (mode === 'rpc_fail') {
        transientFails += 1;
        throw Error('Could not establish connection. Receiving end does not exist.');
      }
      if (mode === 'hidden_empty') {
        return {
          generating: false, hasReply: true, replyId: 5, replyFingerprint: 'fp-hempty',
          requests: [], dirRequests: [], ragRequests: [], execRequests: [], files: [],
          replyText: '', replyError: 'Empty model response after stop', replyErrorType: 'retryable',
          replyErrorSource: 'empty_turn', tabHidden: true,
          tokenUsage: { used: 10000, limit: 1000000, source: 'page' }, draftNonEmpty: false
        };
      }
      if (mode === 'serve_a') {
        return {
          generating: false, hasReply: true, replyId: 6, replyFingerprint: 'fp-serve-a',
          requests: ['a.js'], dirRequests: [], ragRequests: [], execRequests: [], files: [],
          replyText: 'READ_FILE: a.js',
          tokenUsage: { used: 12000, limit: 1000000, source: 'page' }, draftNonEmpty: false
        };
      }
      return {
        generating: true, hasReply: false, replyId: null, replyFingerprint: '',
        requests: [], dirRequests: [], ragRequests: [], execRequests: [], files: [],
        replyText: '', tokenUsage: { used: 10000, limit: 1000000, source: 'page' }, draftNonEmpty: false
      };
    }
    throw Error('Unexpected message: ' + msg.type);
  };

  await startAuto(h);
  assert.equal(h.get('auto-toggle').checked, true);

  // 1) Background tab access loss keeps Auto-serve armed and wakes cleanly on tab activation.
  mode = 'access_lost';
  await h.context.promptFs.autoStep(10);
  await tick(h);
  assert.equal(h.get('auto-toggle').checked, true, 'access loss in background must not uncheck Auto-serve');
  assert.match(h.get('auto-meta').textContent, /Waiting for tab access/i);

  mode = 'serve_a';
  const scheduled = [];
  h.context.setTimeout = (fn, ms) => { scheduled.push({ fn, ms }); return scheduled.length; };
  for (const fn of h.tabListeners.activated) fn({ tabId: 10, windowId: null });
  const wake = scheduled.find(x => x.ms === 50);
  assert.ok(wake, 'returning to active session tab should wake throttled poll immediately');
  wake.fn();
  await tick(h);
  // First post-generation poll settles requests; second poll sends READ_FILE.
  await h.context.promptFs.autoStep(10);
  await tick(h);
  assert.equal(fills.length, 1, 'pending READ_FILE should be served once tab access returns');
  assert.match(fills[0].prompt, /FILE: a\.js/);
  assert.equal(h.get('auto-toggle').checked, true);

  // 2) Stale async tabs.get() resolution from a briefly focused supported tab must not steal the view.
  for (const fn of h.tabListeners.activated) fn({ tabId: 20, windowId: null });
  for (const fn of h.tabListeners.activated) fn({ tabId: 10, windowId: null });
  assert.ok(resolveTab20);
  resolveTab20();
  await tick(h);
  assert.equal(h.get('auto-toggle').checked, true, 'stale onActivated must not switch away and uncheck Auto-serve');

  // 3) Transient RPC errors retry up to 3 times even with recoverErrors=false, then reset on recovery.
  mode = 'rpc_fail';
  for (let i = 1; i <= 3; i++) {
    await h.context.promptFs.autoStep(10);
    await tick(h);
    assert.equal(h.get('auto-toggle').checked, true, `transient RPC error ${i}/3 must keep Auto-serve checked`);
    assert.match(h.get('auto-meta').textContent, new RegExp(`retrying \\(${i}/3\\)`, 'i'));
  }
  mode = 'idle';
  await h.context.promptFs.autoStep(10);
  await tick(h);
  assert.equal(h.get('auto-toggle').checked, true);

  // 4) Hidden-tab empty_turn uses 60s grace window instead of pausing at 16s.
  mode = 'hidden_empty';
  await h.context.promptFs.autoStep(10);
  await tick(h);
  assert.equal(h.get('auto-toggle').checked, true);
  now += 25000;
  await h.context.promptFs.autoStep(10);
  await tick(h);
  assert.equal(h.get('auto-toggle').checked, true, 'hidden tab empty_turn must stay armed past 15s');
  assert.match(h.get('auto-meta').textContent, /Waiting for background tab reply/i);
  now += 36000;
  await h.context.promptFs.autoStep(10);
  await tick(h);
  assert.equal(h.get('auto-toggle').checked, false, 'persistent hidden empty_turn pauses after 60s');
  assert.match(h.status(), /Empty model response after stop/i);
});

test('MutationObserver submitChatBox handles outer composer root, delayed late-click, failure-only sendDiag, and aiStudioOnly fallback', async () => {
  const observers = [];
  class FakeMutationObserver {
    constructor(cb) { this.cb = cb; this.target = null; this.disconnected = false; observers.push(this); }
    observe(target) { this.target = target; }
    disconnect() { this.disconnected = true; }
    trigger() { if (!this.disconnected) this.cb([]); }
  }
  const makeAiStudioPage = ({ outerBtn = false, clearOnClick = true, extra = () => [] } = {}) => {
    let runBtn, ta, clicks = 0, keydowns = [];
    const a = agentHarness({
      url: 'https://aistudio.google.com/prompts/test',
      MutationObserver: FakeMutationObserver,
      build(body, el) {
        runBtn = el('button', { 'aria-label': 'Run', disabled: true }, 'PRIVATE_BUTTON_TEXT');
        runBtn.onclick = () => { clicks++; if (clearOnClick) ta.value = ''; };
        ta = el('textarea', { 'aria-label': 'Prompt input' });
        ta.addEventListener('keydown', ev => keydowns.push(ev));
        const inner = outerBtn
          ? el('ms-prompt-input-wrapper', {}, ta)
          : el('ms-prompt-input-wrapper', {}, ta, el('ms-run-button', {}, runBtn));
        const root = outerBtn
          ? el('ms-chunk-editor', {}, inner, el('ms-run-button', {}, runBtn))
          : inner;
        body.append(root, ...extra(el));
      }
    });
    return { a, runBtn, ta, getClicks: () => clicks, getKeydowns: () => keydowns };
  };

  // 1) waitForSendButton observes outermost composer root (ms-chunk-editor) and wakes on MutationObserver.
  observers.length = 0;
  const p1 = makeAiStudioPage({ outerBtn: true });
  setTimeout(() => {
    p1.runBtn.disabled = false;
    for (const o of observers) o.trigger();
  }, 90);
  let res = await p1.a.send({ type: 'fill', prompt: 'OUTER_ROOT', autoSend: true, rejectNonEmptyDraft: true });
  assert.deepEqual(res, { ok: true, sent: true });
  assert.equal(p1.getClicks(), 1);
  assert.ok(observers.length >= 1, 'waitForSendButton must create a MutationObserver');
  assert.ok(observers.some(o => o.target?.tagName === 'MS-CHUNK-EDITOR'));
  assert.ok(observers.every(o => o.disconnected));

  // 2) ctrlVerified late-click waits >= 400ms before clicking, clicks exactly once, and returns exact { ok: true, sent: true }.
  observers.length = 0;
  const p2 = makeAiStudioPage();
  let clickAtEarlyCheck = -1;
  p2.ta.addEventListener('keydown', ev => {
    if (ev.key !== 'Enter' || !ev.ctrlKey) return;
    // Enable briefly at 150ms -> must NOT be clicked yet before 400ms.
    setTimeout(() => {
      p2.runBtn.disabled = false;
      for (const o of observers) o.trigger();
      clickAtEarlyCheck = p2.getClicks();
    }, 150);
    // Keep checking after 450ms -> single-shot click must happen once.
    setTimeout(() => {
      for (const o of observers) o.trigger();
    }, 450);
    setTimeout(() => {
      for (const o of observers) o.trigger();
    }, 550);
  });
  res = await p2.a.send({ type: 'fill', prompt: 'LATE_CLICK', autoSend: true, rejectNonEmptyDraft: true });
  assert.equal(clickAtEarlyCheck, 0, 'ctrlVerified must not click Run button before 400ms');
  assert.equal(p2.getClicks(), 1, 'late click must fire exactly once');
  assert.deepEqual(res, { ok: true, sent: true });

  // 3) Failure-only sendDiag preserves exact error text, omits raw textContent, and survives sanitizeLogData with no [max-depth].
  observers.length = 0;
  const p3 = makeAiStudioPage();
  res = await p3.a.send({ type: 'fill', prompt: 'FAIL_DIAG', autoSend: true, rejectNonEmptyDraft: true });
  assert.equal(res.ok, false);
  assert.equal(res.sendFailed, true);
  assert.equal(res.error, 'Could not find an enabled Send/Run button or submit the chat box.');
  assert.ok(res.sendDiag && Array.isArray(res.sendDiag.candidates));
  assert.ok(res.sendDiag.candidates.length >= 1);
  assert.ok(res.sendDiag.candidates.every(c => typeof c === 'string' && !c.includes('PRIVATE_BUTTON_TEXT')));
  const h = harness();
  const sanitized = h.context.promptFs.sanitizeLogData({
    type: 'fill', tabId: 1, error: res.error, ensureAgentMs: 1, sendMessageMs: 3200, scriptInjected: false, sendDiag: res.sendDiag
  });
  assert.doesNotMatch(JSON.stringify(sanitized), /\[max-depth\]/);
  assert.doesNotMatch(JSON.stringify(sanitized), /PRIVATE_BUTTON_TEXT/);
  assert.equal(sanitized.sendDiag.candCount, res.sendDiag.candCount);
  assert.ok(Array.isArray(sanitized.sendDiag.candidates) && sanitized.sendDiag.candidates.length >= 1);

  // 4) When composer candidate is disabled, document-level fallback uses aiStudioOnly and skips ms-chat-turn (including shadow-DOM ms-run-button).
  observers.length = 0;
  let genericClicks = 0, turnRunClicks = 0, shadowTurnRunClicks = 0, realRunClicks = 0;
  const p4 = makeAiStudioPage({
    extra: el => {
      const generic = el('button', { type: 'submit', 'aria-label': 'Unrelated Submit' }, 'Save');
      generic.onclick = () => { genericClicks++; p4.ta.value = ''; };
      const turnRun = el('button', { 'aria-label': 'Run' }, 'Run');
      turnRun.onclick = () => { turnRunClicks++; p4.ta.value = ''; };
      const shadowHost = el('ms-run-button', {});
      const shadowTurnBtn = el('button', { 'aria-label': 'Run' }, 'Run');
      shadowTurnBtn.onclick = () => { shadowTurnRunClicks++; p4.ta.value = ''; };
      shadowTurnBtn.getRootNode = () => ({ host: shadowHost });
      shadowHost.shadowRoot = {
        host: shadowHost,
        children: [shadowTurnBtn],
        querySelectorAll: sel => [shadowTurnBtn].filter(b => b.matches(sel))
      };
      const realRun = el('button', { 'aria-label': 'Run' }, 'Run');
      realRun.onclick = () => { realRunClicks++; p4.ta.value = ''; };
      return [
        el('form', {}, generic),
        el('ms-chat-turn', {}, el('ms-run-button', {}, turnRun), shadowHost),
        el('div', { class: 'toolbar' }, el('ms-run-button', {}, realRun))
      ];
    }
  });
  res = await p4.a.send({ type: 'fill', prompt: 'FALLBACK_SCOPED', autoSend: true, rejectNonEmptyDraft: true });
  assert.deepEqual(res, { ok: true, sent: true });
  assert.equal(genericClicks, 0, 'must not click GENERIC_SEND outside composer');
  assert.equal(turnRunClicks, 0, 'must not click ms-run-button inside ms-chat-turn');
  assert.equal(shadowTurnRunClicks, 0, 'must not click shadow-DOM ms-run-button inside ms-chat-turn');
  assert.equal(realRunClicks, 1, 'must click enabled ms-run-button outside ms-chat-turn');

  // 5) Light-DOM GENERIC_SEND inside composer must NOT override an enabled shadow-DOM AI Studio button.
  observers.length = 0;
  let formGenericClicks = 0, customShadowAiClicks = 0;
  const p5 = agentHarness({
    url: 'https://aistudio.google.com/prompts/test',
    MutationObserver: FakeMutationObserver,
    build(body, el) {
      const ta = el('textarea', { 'aria-label': 'Prompt input' });
      const generic = el('button', { type: 'submit', 'aria-label': 'Generic Submit' }, 'Submit');
      generic.onclick = () => { formGenericClicks++; ta.value = ''; };
      const shadowWrapper = el('div', { class: 'shadow-wrapper' });
      const aiHost = el('ms-run-button', {});
      const aiShadowBtn = el('button', { 'aria-label': 'Run' }, 'Run');
      aiShadowBtn.onclick = () => { customShadowAiClicks++; ta.value = ''; };
      aiShadowBtn.getRootNode = () => ({ host: aiHost });
      aiHost.shadowRoot = {
        host: aiHost,
        children: [aiShadowBtn],
        querySelectorAll: sel => [aiShadowBtn].filter(b => b.matches(sel))
      };
      shadowWrapper.shadowRoot = {
        host: shadowWrapper,
        children: [aiHost],
        querySelectorAll: sel => [aiHost, aiShadowBtn].filter(n => n.matches(sel))
      };
      body.append(el('form', {}, ta, generic, shadowWrapper));
    }
  });
  res = await p5.send({ type: 'fill', prompt: 'SHADOW_PRIORITY', autoSend: true, rejectNonEmptyDraft: true });
  assert.deepEqual(res, { ok: true, sent: true });
  assert.equal(formGenericClicks, 0, 'light-DOM GENERIC_SEND must not override shadow-DOM AI Studio button');
  assert.equal(customShadowAiClicks, 1, 'must prefer shadow-DOM AI Studio Run button');

  // 6) btn-found verification failure returns sendDiag.btnClickMs, lateClicked: false, and labels shadow-DOM ms-run-button.
  observers.length = 0;
  const p6 = agentHarness({
    url: 'https://aistudio.google.com/prompts/test',
    MutationObserver: FakeMutationObserver,
    build(body, el) {
      const ta = el('textarea', { 'aria-label': 'Prompt input' });
      const runHost = el('ms-run-button', {});
      const runBtn = el('button', { 'aria-label': 'Run' }, 'Run');
      runBtn.onclick = () => {}; // Intentionally do not clear draft or start generating.
      runBtn.getRootNode = () => ({ host: runHost });
      runHost.shadowRoot = {
        host: runHost,
        children: [runBtn],
        querySelectorAll: sel => [runBtn].filter(b => b.matches(sel))
      };
      body.append(el('ms-prompt-input-wrapper', {}, ta, runHost));
    }
  });
  res = await p6.send({ type: 'fill', prompt: 'BTN_VERIFY_FAIL', autoSend: true, rejectNonEmptyDraft: true });
  assert.equal(res.ok, false);
  assert.equal(res.sendFailed, true);
  assert.equal(res.error, 'Submit did not start generation — check Run button.');
  assert.equal(res.sendDiag.lateClicked, false);
  assert.equal(typeof res.sendDiag.btnClickMs, 'number');
  assert.ok(res.sendDiag.candidates.some(c => c.startsWith('ms-run-button>button[Run]')));

  // 7) panel.js agentOnTab logs integer ensureAgentMs/sendMessageMs, scriptInjected, and sendDiag on sendFailed.
  const hp = harness();
  hp.get('advanced').open = true;
  await hp.link(new Directory('project', { 'a.js': 'a()\n' }));
  const tab = { id: 9, url: 'https://aistudio.google.com/prompts/test' };
  hp.context.chrome.tabs.query = async () => [tab];
  hp.context.chrome.tabs.get = async () => tab;
  hp.context.chrome.tabs.sendMessage = async (_tabId, msg) => {
    if (msg.type === 'ping') return { ok: true };
    if (msg.type === 'status') return {
      generating: false, hasReply: true, replyId: 1, replyFingerprint: 'req1',
      requests: ['a.js'], files: [], replyText: 'READ_FILE: a.js', originalTask: 'Audit',
      tokenUsage: { used: 1000, limit: 1000000, source: 'page' }, draftNonEmpty: false
    };
    return {
      ok: false, sendFailed: true, error: res.error, sendDiag: res.sendDiag
    };
  };
  await startAuto(hp);
  await hp.context.promptFs.autoStep();
  await hp.click('diag-refresh');
  const diagText = hp.get('diag-log').textContent;
  assert.match(diagText, /agent\.rpc_error/, 'expected agent.rpc_error in diagnostics log');
  assert.match(diagText, /"ensureAgentMs":\d+(?:,|})/, 'ensureAgentMs must be an integer');
  assert.match(diagText, /"sendMessageMs":\d+(?:,|})/, 'sendMessageMs must be an integer');
  assert.match(diagText, /"scriptInjected":false/);
  assert.match(diagText, /"sendDiag":\{/);
  assert.match(diagText, /ms-run-button>button\[Run\]/);
  assert.doesNotMatch(diagText, /\[max-depth\]/);
});

(async () => {
  let failed = 0;
  for (const { name, fn } of tests) {
    try { await fn(); console.log('PASS ' + name); }
    catch (error) { failed++; console.error('FAIL ' + name + '\n' + String(error.stack).slice(0, 1600)); }
  }
  console.log(`${tests.length - failed}/${tests.length} safety checks passed.`); if (failed) process.exitCode = 1;
})();
