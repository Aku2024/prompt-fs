'use strict';
// Finds the latest AI reply on a chat page and reads the files in it.
(() => {
  const promptFs = globalThis.promptFs = globalThis.promptFs || {};
  /* Browser helpers for the bridge. AI Studio structure was inspected in a live
   * authenticated tab: ms-chat-turn > .chat-turn-container.model.render,
   * .model-prompt-container, and ms-code-block ... pre > code.
   * Other sites are matched by their assistant message markers below. Those
   * markers come from each site's public page structure and can change. */
  const EXCLUDED_UI = '#prompt-fs, [hidden], [aria-hidden="true"]';
  const ASSISTANT_SELECTOR = [
    // ChatGPT's 2026 layout (no data-message-author-role): each message is a
    // unit whose key ends in its role, e.g. "...:1:assistant".
    '[data-content-search-unit-key$=":assistant"]', '[data-chatgpt-search-unit-key$=":assistant"]',
    // ChatGPT before late 2026, and sites using the same convention
    '[data-message-author-role="assistant"]', '[data-message-role="assistant"]',
    '[data-role="assistant"]', '[data-role="model"]', '[data-author="assistant"]',
    '[data-testid="assistant-message"]', '[data-testid="model-response"]',
    // Claude
    '.font-claude-response', '.font-claude-message',
    // Gemini
    'model-response',
    // DeepSeek
    '.ds-markdown',
    // Microsoft Copilot
    '[data-content="ai-message"]',
    'ms-model-response'
  ].join(',');
  const USER_SELECTOR = [
    '[data-content-search-unit-key$=":user"]', '[data-chatgpt-search-unit-key$=":user"]', '[data-user-message-bubble="true"]',
    '[data-message-author-role="user"]', '[data-message-role="user"]', '[data-role="user"]',
    '[data-testid="user-message"]', 'user-query', '[data-content="user-message"]'
  ].join(',');
  const STREAMING_SELECTOR = '[data-is-streaming="true"], [data-streaming="true"], [aria-busy="true"]';
  const STOP_BUTTON_SELECTOR = [
    'button[aria-label="Stop generating"]', 'button[aria-label="Stop response"]',
    'button[aria-label="Stop generating response"]', 'button[aria-label="Stop streaming"]',
    'button[aria-label="Stop answering"]', 'button[aria-label="Stop"]',
    'button[data-testid="stop-button"]'
  ].join(',');
  const excludedNode = node => !!node?.closest?.(EXCLUDED_UI);

  function detectLatestReply(doc = document) {
    const excluded = excludedNode;
    const studioTurns = [...doc.querySelectorAll('ms-chat-turn')].filter(node => !excluded(node));
    if (studioTurns.length) {
      const modelTurns = studioTurns.filter(turn =>
        !turn.querySelector('.chat-turn-container.user') &&
        (turn.querySelector('.chat-turn-container.model, .model-prompt-container, ms-model-response') ||
          turn.matches('[data-role="model"], [data-role="assistant"], [data-message-role="model"], [data-message-role="assistant"]')));
      if (!modelTurns.length) throw Error('No AI Studio model reply found yet. Wait for the AI response.');
      const latest = modelTurns.at(-1);
      const afterLatest = studioTurns.slice(studioTurns.indexOf(latest) + 1);
      if (afterLatest.some(turn => turn.querySelector('.chat-turn-container.user'))) {
        throw Error('The newest turn is your prompt. Wait for the new model reply before applying.');
      }
      assertReplyFinished(latest, doc);
      return latest;
    }
    // Other providers require explicit assistant identity, never generic PRE/CODE.
    let candidates = [...doc.querySelectorAll(ASSISTANT_SELECTOR)].filter(node => !excluded(node) && !node.closest(USER_SELECTOR));
    // A provider may nest assistant markers inside one message; use that message once.
    candidates = candidates.filter(node => !candidates.some(parent => parent !== node && parent.contains(node)));
    if (!candidates.length) throw Error('Cannot identify the AI reply on this page. Select the reply on the page and use Read selection in More tools, or paste it there.');
    const latest = candidates.at(-1);
    // If you have sent a newer message, its reply has not arrived yet; never apply the older one.
    const newerPrompt = [...doc.querySelectorAll(USER_SELECTOR)].some(node =>
      !excluded(node) && !latest.contains(node) && !node.contains(latest) &&
      (latest.compareDocumentPosition(node) & 4));
    if (newerPrompt) throw Error('The newest message is your prompt. Wait for the new AI reply before applying.');
    assertReplyFinished(latest, doc);
    return latest;
  }

  function whyGenerating(doc = document, scope = null) {
    const isVisibleEl = el => isElementVisible(el, false) && !excludedNode(el);
    if (scope) {
      if (scope.matches?.(STREAMING_SELECTOR) || scope.querySelector?.(STREAMING_SELECTOR)) return 'streaming-attr';
    } else if ([...(doc?.querySelectorAll?.(STREAMING_SELECTOR) || [])].some(node => !excludedNode(node))) {
      return 'streaming-attr';
    }
    for (const btn of doc?.querySelectorAll?.(STOP_BUTTON_SELECTOR) || []) {
      if (isVisibleEl(btn) && !btn.disabled && btn.getAttribute?.('aria-disabled') !== 'true') return 'stop-selector';
    }
    const isStopButtonLabel = (btn, inRunButton = false) => {
      if (btn.disabled || btn.getAttribute?.('aria-disabled') === 'true') return false;
      const aria = (btn.getAttribute?.('aria-label') || '').trim();
      if (/^stop(?:\s+(?:generating|response|streaming|answering))?$/i.test(aria)) return true;
      const cls = String(btn.className ?? btn.getAttribute?.('class') ?? '');
      if (inRunButton && /\b(?:stoppable|running)\b/i.test(cls)) return true;
      if (inRunButton && btn.querySelector?.('mat-progress-spinner, [role="progressbar"]')) return true;
      const rawText = (btn.innerText || btn.textContent || '').trim();
      if (!rawText || /stop\s+sequence/i.test(rawText)) return false;
      const lines = rawText.split(/\r?\n/).map(s => s.trim()).filter(Boolean);
      if (lines.some(line => /^stop(?:\s+(?:generating|response|streaming|answering))?$/i.test(line))) return true;
      // Handle inline Angular Material icon + label concatenation like "progress_activityStop".
      if (/(?:progress_activity|stop_circle)stop$/i.test(rawText.replace(/\s+/g, ''))) return true;
      for (const child of btn.querySelectorAll?.('span, div, mat-icon') || []) {
        const t = (child.innerText || child.textContent || '').trim();
        if (/^stop(?:\s+(?:generating|response|streaming|answering))?$/i.test(t)) return true;
        if (inRunButton && /^(?:progress_activity|stop_circle)$/i.test(t)) return true;
      }
      return false;
    };
    const runButtons = [...(doc?.querySelectorAll?.('ms-run-button') || [])].filter(node => !excludedNode(node));
    for (const runBtn of runButtons) {
      for (const btn of [runBtn, ...(runBtn.shadowRoot ? runBtn.shadowRoot.querySelectorAll('button') : runBtn.querySelectorAll('button'))]) {
        if (isStopButtonLabel(btn, true) && isVisibleEl(btn)) return 'ms-run-button';
      }
    }
    for (const btn of doc?.querySelectorAll?.('button') || []) {
      if (btn.closest?.('ms-chat-turn, nav, aside') || !isVisibleEl(btn)) continue;
      if (isStopButtonLabel(btn, false)) return 'button:' + (btn.getAttribute?.('aria-label') || btn.innerText || btn.textContent || '').trim().slice(0, 30);
    }
    if (scope) {
      const spinners = [...(scope.querySelectorAll?.('mat-progress-spinner, [role="progressbar"], .thinking-indicator') || [])]
        .filter(el => !el.closest?.(THOUGHT_SELECTOR));
      if (spinners.some(isVisibleEl)) return 'scope-spinner';
      for (const el of scope.querySelectorAll?.('span, div, p, button') || []) {
        if (excludedNode(el) || el.closest?.('pre, code') || el.closest?.(THOUGHT_SELECTOR)) continue;
        if (el.children && el.children.length > 0) continue;
        if (!isVisibleEl(el)) continue;
        const txt = (el.innerText || el.textContent || '').trim();
        if (/^(?:still\s+generating|thinking)(?:\.{3}|…)?$/i.test(txt)) return 'scope-label:' + txt;
      }
      const scopeText = (scope.innerText || scope.textContent || '').trim();
      const withoutModelHeader = scopeText.replace(/^model\s*(?:[·•]\s*\d{1,2}:\d{2}\s*(?:AM|PM)?)?\s*/i, '').trim();
      if (/^(?:thinking|thought)(?:\.{3}|…)?(?:\s+\d{1,2}:\d{2}\s*(?:AM|PM)?(?:\s*[·•]\s*[\d.]+s)?)?$/i.test(withoutModelHeader)) return 'scope-thinking-only';
    }
    return null;
  }

  function isGenerating(doc = document, scope = null) {
    return Boolean(whyGenerating(doc, scope));
  }

  function assertReplyFinished(scope, doc = scope.ownerDocument) {
    const reason = whyGenerating(doc, scope);
    if (reason) {
      throw Error(`The AI reply is still generating (${reason}). Wait until it finishes, then apply again.`);
    }
  }

  function filesFromReply(scope, { parse, headerPath, validateFiles, inventoryPaths = [] }) {
    // No page-wide query: every code block below belongs to the detected reply.
    const preBlocks = [...scope.querySelectorAll('pre')];
    const customBlocks = [...scope.querySelectorAll('ms-code-block, [data-testid="code-block"], .cm-editor')]
      .filter(block => !block.querySelector('pre') && !block.closest('pre') && (block.querySelector('code') || block.querySelector('.cm-line')));
    const blocks = [...preBlocks, ...customBlocks].sort((a, b) => {
      if (a === b) return 0;
      return a.compareDocumentPosition(b) & 4 ? -1 : 1;
    });
    if (!blocks.length) {
      const raw = scope.innerText || scope.textContent || '';
      if (/^\s*\{|^\s*```|^\s*~~~/m.test(raw)) return parse(raw);
      throw Error('The latest AI reply contains no file code. Older replies were not used.');
    }
    const files = [], unresolved = [];
    for (const block of blocks) {
      const code = block.querySelector('code') || block;
      const text = codeText(block, code);
      if (globalThis.promptFs.onlyRequests?.(text)) continue; // READ_FILE lines, handled by the panel
      if (new TextEncoder().encode(text).length > 2_000_000) throw Error('An AI code block exceeds 2 MB.');
      const newline = text.indexOf('\n');
      const firstLine = (newline < 0 ? text : text.slice(0, newline)).replace(/\r$/, '');
      // AI Studio can display a plain FILE: header; the bridge headerPath should
      // accept it as well as comment-wrapped FILE headers.
      const removed = globalThis.promptFs.deletePath?.(firstLine) ?? null;
      if (removed !== null && !(newline < 0 ? '' : text.slice(newline + 1)).trim()) {
        files.push({ path: removed, content: '', delete: true });
        continue;
      }
      const plain = firstLine.match(/^\s*FILE:\s*(.*?)\s*$/i);
      const path = plain ? plain[1] : headerPath(firstLine);
      if (path !== null) {
        files.push({ path, content: newline < 0 ? '' : text.slice(newline + 1) });
        continue;
      }
      let manifest;
      try { manifest = JSON.parse(text.trim()); } catch {}
      if (manifest?.version === 1 && Array.isArray(manifest.files)) {
        files.push(...manifest.files); continue;
      }
      // Some chat renderers retain fences rather than producing a nested PRE.
      if (/^\s*(?:```|~~~)/.test(text)) {
        files.push(...parse(text)); continue;
      }
      const caption = replyBlockFilename(block, code, scope, inventoryPaths);
      if (caption) { files.push({ path: caption, content: text }); continue; }
      unresolved.push({ block, code, content: text });
    }
    if (unresolved.length > 1) {
      throw Error('The latest reply has several code blocks without filenames. Ask the AI for complete files with FILE: path headers.');
    }
    if (unresolved.length === 1) {
      const item = unresolved[0];
      const language = replyBlockLanguage(item.block, item.code, item.content);
      if (/^(diff|patch|bash|shell|sh|console|terminal|powershell|ps1)$/i.test(language)) throw Error('The latest block is a command or patch, not a named complete file. Ask for complete files with FILE: headers.');
      const extMap = {
        html: ['html', 'htm'], css: ['css'], scss: ['scss'], javascript: ['js', 'mjs', 'cjs'], js: ['js', 'mjs', 'cjs'],
        typescript: ['ts', 'mts', 'cts'], ts: ['ts', 'mts', 'cts'], jsx: ['jsx'], tsx: ['tsx'],
        python: ['py'], py: ['py'], json: ['json'], markdown: ['md'], md: ['md'],
        yaml: ['yaml', 'yml'], yml: ['yaml', 'yml'], sql: ['sql'], vue: ['vue'], svelte: ['svelte'],
        rust: ['rs'], go: ['go'], java: ['java'], toml: ['toml']
      };
      const alreadyNamed = new Set(files.map(file => file.path.normalize('NFC').toLowerCase()));
      let paths = [...new Set(inventoryPaths)].filter(path => !alreadyNamed.has(path.normalize('NFC').toLowerCase()));
      if (extMap[language]) paths = paths.filter(path => extMap[language].includes(path.split('.').at(-1).toLowerCase()));
      if (paths.length !== 1) throw Error('The latest code block has no filename and the destination is ambiguous. Ask the AI to put FILE: path/to/file.ext on its first line.');
      files.push({ path: paths[0], content: item.content });
    }
    return validateFiles(files);
  }

  // Editors such as CodeMirror keep each line in its own element, so their
  // textContent has no line breaks; join the lines instead. Reading only the
  // code element also leaves out labels like "JavaScript" in the box header.
  function codeText(block, code) {
    const lines = [...block.querySelectorAll('.cm-line')];
    if (lines.length) return lines.map(line => line.textContent).join('\n');
    return code.textContent || '';
  }

  function replyBlockFilename(block, code, scope, inventoryPaths = []) {
    const supported = /\.(?:html?|css|scss|js|mjs|cjs|jsx|ts|mts|cts|tsx|json|py|md|txt|yaml|yml|toml|rs|go|java|vue|svelte|sql)$/i;
    const clean = (value, explicit = false) => {
      if (!value) return null;
      const original = value.trim();
      const labeled = /^(?:file(?:name)?|path)\s*:\s*/i.test(original);
      const wrapped = /^([`"']).*\1$/.test(original);
      const text = original.replace(/^(?:file(?:name)?|path)\s*:\s*/i, '').replace(/^[`"']|[`"']$/g, '').trim();
      // A paragraph such as "Here is updated main.js" is not a filename. Spaces
      // need explicit filename metadata, wrapping/labels, or a known project path.
      if (/\s/.test(text) && !explicit && !labeled && !wrapped && !inventoryPaths.includes(text)) return null;
      return text.length <= 240 && !/[\n\r<>|?*]/.test(text) && supported.test(text) ? text : null;
    };
    for (const node of [code, block]) {
      for (const attribute of ['data-filepath', 'data-file-path', 'data-filename', 'filename', 'data-path']) {
        const path = clean(node.getAttribute(attribute), true); if (path) return path;
      }
    }
    let node = block;
    for (let depth = 0; node && node !== scope && depth < 3; depth++, node = node.parentElement) {
      const previous = node.previousElementSibling;
      if (previous && /^(?:H[1-6]|P|FIGCAPTION)$/.test(previous.tagName)) {
        const path = clean(previous.textContent); if (path) return path;
      }
      // Only inspect a caption inside a wrapper that owns this single code block.
      const wrapper = node.parentElement;
      if (wrapper && wrapper !== scope && wrapper.querySelectorAll('pre, ms-code-block').length <= 1) {
        const caption = wrapper.querySelector('figcaption, [data-filename], [data-testid="code-block-header"], .code-header');
        const metadata = caption?.getAttribute('data-filename');
        const path = clean(metadata || caption?.textContent, !!metadata); if (path) return path;
      }
    }
    return null;
  }

  function replyBlockLanguage(block, code, content) {
    const languages = [code.getAttribute('data-language'), block.getAttribute('data-language'), code.getAttribute('lang')];
    const classMatch = (code.getAttribute('class') || '').match(/(?:^|\s)language-([\w-]+)/i);
    if (classMatch) languages.unshift(classMatch[1]);
    const language = languages.find(Boolean);
    if (language) return language.toLowerCase();
    if (/^\s*(?:<!doctype\s+html|<html(?:\s|>))/i.test(content)) return 'html';
    return '';
  }
  function parseTokenNumber(raw) {
    if (raw === null || raw === undefined) return null;
    const text = String(raw).trim();
    if (!text) return null;
    const match = text.match(/^(\d+(?:,\d{3})*(?:\.\d+)?|\d+(?:\.\d+)?)\s*([km])?$/i);
    if (!match) return null;
    const num = Number(match[1].replace(/,/g, ''));
    if (!Number.isFinite(num) || num < 0) return null;
    const suffix = (match[2] || '').toLowerCase();
    const mult = suffix === 'm' ? 1_000_000 : suffix === 'k' ? 1_000 : 1;
    return Math.round(num * mult);
  }

  const EXCLUDED_TOKEN_CONTAINERS = [
    EXCLUDED_UI,
    'ms-chat-turn', '.chat-turn-container', '.model-prompt-container',
    'pre', 'code', 'ms-code-block', '[data-testid="code-block"]', '.cm-editor',
    'textarea', 'input', '[contenteditable="true"]', '[contenteditable="plaintext-only"]',
    'script', 'style',
    ASSISTANT_SELECTOR, USER_SELECTOR
  ].join(',');

  function isElementVisible(node, allowContainerWithShadow = false) {
    if (!node || node.hidden || node.getAttribute?.('aria-hidden') === 'true') return false;
    let display = '';
    if (typeof getComputedStyle === 'function') {
      const style = getComputedStyle(node);
      if (style) {
        display = style.display || '';
        if (display === 'none' || style.visibility === 'hidden' || style.opacity === '0') return false;
      }
    }
    if (display === 'contents' || (allowContainerWithShadow && node.shadowRoot)) return true;
    return !node.getClientRects || node.getClientRects().length > 0;
  }

  function collectNonExcludedElements(doc) {
    const elements = [];
    const seen = new Set();
    const visit = node => {
      if (!node || seen.has(node)) return;
      seen.add(node);
      const isEl = node.nodeType === 1;
      if (isEl && (node.matches?.(EXCLUDED_TOKEN_CONTAINERS) || node.closest?.(EXCLUDED_TOKEN_CONTAINERS))) return;
      if (isEl) elements.push(node);
      if (node.shadowRoot) visit(node.shadowRoot);
      for (const child of node.children || []) visit(child);
    };
    const root = (doc?.documentElement?.children?.length ? doc.documentElement : null) || doc?.body || doc;
    visit(root);
    return elements;
  }

  function matchTokenPair(text, minLimit) {
    if (!text) return null;
    const match = String(text).match(/(\d+(?:,\d{3})*(?:\.\d+)?\s*[km]?)\s*(?:\/|of)\s*(\d+(?:,\d{3})*(?:\.\d+)?\s*[km]?)/i);
    if (!match) return null;
    const used = parseTokenNumber(match[1]);
    const limit = parseTokenNumber(match[2]);
    if (used === null || limit === null || limit < minLimit || used < 0 || used > limit * 1.5) return null;
    return { used, limit, source: 'page' };
  }

  function matchSingleTokenCount(text, defaultLimit = 1_000_000) {
    if (!text) return null;
    const trimmed = String(text).replace(/\s+/g, ' ').trim();
    if (!trimmed || trimmed.length > 64) return null;
    if (trimmed.split(' ').length > 6) return null;
    if (/\b(?:beyond|up to|max|limit|output|length)\b/i.test(trimmed)) return null;
    const match = trimmed.match(/(?:^|[\s:])(\d+(?:,\d{3})*(?:\.\d+)?(?:\s*[km])?)\s+tokens?\b/i);
    if (!match) return null;
    const used = parseTokenNumber(match[1]);
    if (used === null || used < 0 || used > defaultLimit * 5) return null;
    return { used, limit: defaultLimit, source: 'page' };
  }

  function readTokenUsage(doc = document) {
    const elements = collectNonExcludedElements(doc);
    let singleCandidate = null;
    // Priority 1: explicit AI Studio & generic token counter elements (light + shadow DOM).
    for (const el of elements) {
      const testId = el.getAttribute?.('data-testid') || '';
      const aria = el.getAttribute?.('aria-label') || '';
      if (/\b(?:max|output|limit|length)\b/i.test(`${testId} ${aria}`)) continue;
      const isTokenEl = el.matches?.('ms-token-count, .v3-token-count-value') ||
        /token/i.test(testId) || /token/i.test(aria);
      if (!isTokenEl || !isElementVisible(el, true)) continue;
      for (const candidate of [el.innerText, el.textContent, aria, el.getAttribute?.('title')]) {
        const parsed = matchTokenPair(candidate, 1000);
        if (parsed) return parsed;
        if (!singleCandidate) singleCandidate = matchSingleTokenCount(candidate);
      }
    }
    if (singleCandidate) return singleCandidate;
    // Priority 2: visible toolbar/header/status elements outside chat turns & code blocks.
    const uiLandmark = el => {
      const tag = el.tagName || '';
      if (tag === 'HEADER' || tag === 'FOOTER') return true;
      const role = (el.getAttribute?.('role') || '').toLowerCase();
      if (role === 'toolbar' || role === 'status' || role === 'banner') return true;
      const meta = `${el.className ?? el.getAttribute?.('class') ?? ''} ${el.id ?? ''}`;
      if (/toolbar|header|status|token|quota|context/i.test(meta)) return true;
      return !!el.closest?.('header, footer, [role="toolbar"], [role="status"], [role="banner"]');
    };
    for (const el of elements) {
      if (!uiLandmark(el) || !isElementVisible(el, false)) continue;
      const text = (el.innerText || el.textContent || '').trim();
      if (!text || text.length > 160) continue;
      const parsed = matchTokenPair(text, 100_000);
      if (parsed) return parsed;
      if (!singleCandidate) singleCandidate = matchSingleTokenCount(text);
    }
    // Priority 3: visible short standalone ratio or "<num> tokens" badge outside excluded containers.
    for (const el of elements) {
      const elChildren = [...(el.children || [])].filter(c => c && c.nodeType === 1);
      if (elChildren.length > 4 || !isElementVisible(el, false)) continue;
      const text = (el.innerText || el.textContent || '').trim();
      if (!text || text.length > 64) continue;
      if (/^(?:tokens?\s*:?\s*)?\d[\d,.]*(?:\s*[km])?\s*(?:\/|of)\s*\d[\d,.]*(?:\s*[km])?(?:\s*tokens?)?$/i.test(text)) {
        const parsed = matchTokenPair(text, 100_000);
        if (parsed) return parsed;
      }
      if (!singleCandidate) singleCandidate = matchSingleTokenCount(text);
    }
    return singleCandidate;
  }

  function stripProjectBlocks(text) {
    const lines = String(text).replace(/\r\n/g, '\n').split('\n');
    const out = [];
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (/^\s*(?:PROJECT TREE|DIRECTORY LISTINGS):\s*$/i.test(line)) {
        while (i + 1 < lines.length && lines[i + 1].trim() && !/^\s*(?:PROJECT FILES|PROJECT TREE|DIRECTORY LISTINGS):\s*$/i.test(lines[i + 1])) i++;
        continue;
      }
      if (/^\s*PROJECT FILES:\s*$/i.test(line)) {
        while (i + 1 < lines.length) {
          const next = lines[i + 1];
          if (!next.trim()) { i++; continue; }
          const fence = next.match(/^\s*(`{3,}|~{3,})[^`~]*$/);
          if (!fence) break;
          const marker = fence[1];
          const closeRe = new RegExp('^\\s*' + marker[0] + '{' + marker.length + ',}\\s*$');
          i++;
          while (++i < lines.length && !closeRe.test(lines[i])) {}
        }
        continue;
      }
      out.push(line);
    }
    return out.join('\n').trim();
  }

  function extractOriginalTask(doc = document) {
    const studioTurns = [...(doc?.querySelectorAll?.('ms-chat-turn') || [])].filter(node => !excludedNode(node));
    let firstUser = null;
    if (studioTurns.length) {
      const turn = studioTurns.find(t =>
        t.querySelector('.chat-turn-container.user') ||
        t.matches('[data-role="user"], [data-message-role="user"]'));
      if (turn) firstUser = turn.querySelector('.chat-turn-container.user') || turn;
    } else {
      firstUser = [...(doc?.querySelectorAll?.(USER_SELECTOR) || [])].find(node => !excludedNode(node)) || null;
    }
    if (!firstUser) return '';
    const raw = String(firstUser.innerText || firstUser.textContent || '');
    const taskIndex = raw.lastIndexOf('MY TASK:');
    if (taskIndex !== -1) return raw.slice(taskIndex + 'MY TASK:'.length).trim().slice(0, 2000);
    return stripProjectBlocks(raw).slice(0, 2000);
  }

  const extractLatestReplyText = scope => String(scope?.innerText || scope?.textContent || '').trim();

  const THOUGHT_SELECTOR = 'ms-thought-chunk, .thought-container, .thinking-container, [data-testid="thought-chunk"]';
  const BLOCK_TAGS = new Set(['DIV', 'P', 'LI', 'BR', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'SECTION', 'ARTICLE', 'TR']);
  function extractRequestText(scope) {
    if (!scope) return '';
    if (!scope.querySelector?.(`${THOUGHT_SELECTOR}, pre, ms-code-block`)) {
      return extractLatestReplyText(scope);
    }
    const onlyReqs = promptFs.onlyRequests || (() => false);
    const parts = [];
    const walk = node => {
      if (!node) return;
      if (typeof node === 'string') { parts.push(node); return; }
      if (node.nodeType === 3) { parts.push(node.nodeValue ?? node.textContent ?? ''); return; }
      if (node.nodeType !== 1) return;
      if (excludedNode(node) || node.matches?.(THOUGHT_SELECTOR)) return;
      if (node.matches?.('pre, ms-code-block')) {
        const blockText = (node.innerText || node.textContent || '').trim();
        if (blockText && onlyReqs(blockText)) parts.push('\n', blockText, '\n');
        return;
      }
      const tag = node.tagName || '';
      if (tag === 'BR') { parts.push('\n'); return; }
      const isBlock = BLOCK_TAGS.has(tag);
      if (isBlock) parts.push('\n');
      const kids = node.childNodes?.length ? node.childNodes : node.children;
      if (kids?.length) {
        for (const child of kids) walk(child);
      } else if (node.textContent) {
        parts.push(node.textContent);
      }
      if (isBlock) parts.push('\n');
    };
    walk(scope);
    return parts.join('').replace(/\n{3,}/g, '\n\n').trim();
  }

  function detectReplyError(scope) {
    if (!scope) return '';
    const errEl = scope.querySelector?.('ms-error-chunk, .error-message, [role="alert"]');
    if (errEl && !excludedNode(errEl) && !errEl.closest?.('pre, code')) {
      const msg = (errEl.innerText || errEl.textContent || '').replace(/\s+/g, ' ').trim();
      if (msg) return msg.slice(0, 160);
    }
    const raw = extractLatestReplyText(scope);
    const body = raw.replace(/^model\s*(?:[·•]\s*\d{1,2}:\d{2}\s*(?:AM|PM)?)?\s*/i, '').trim();
    if (body && body.length <= 300 && /^(?:an internal error has occurred|something went wrong|rate limit exceeded|quota exceeded|resource exhausted|failed to generate|model overloaded|the model is overloaded|network error|request failed|content blocked|response blocked)/i.test(body)) {
      return body.replace(/\s+/g, ' ').slice(0, 160);
    }
    return '';
  }

  function estimateChatTokens(doc = document) {
    const studioTurns = [...(doc?.querySelectorAll?.('ms-chat-turn') || [])].filter(node => !excludedNode(node));
    let turns;
    if (studioTurns.length) {
      turns = studioTurns;
    } else {
      const all = [...(doc?.querySelectorAll?.(`${USER_SELECTOR},${ASSISTANT_SELECTOR}`) || [])].filter(node => !excludedNode(node));
      turns = all.filter(node => !all.some(parent => parent !== node && parent.contains(node)));
    }
    let totalChars = 0;
    for (const turn of turns) {
      if (turn.hidden || (turn.getClientRects && !turn.getClientRects().length)) continue;
      totalChars += (turn.innerText || turn.textContent || '').length;
    }
    return Math.ceil(totalChars / 4);
  }

  Object.assign(promptFs, {
    detectLatestReply, assertReplyFinished, filesFromReply,
    parseTokenNumber, readTokenUsage, extractOriginalTask,
    extractLatestReplyText, extractRequestText, detectReplyError,
    estimateChatTokens, isGenerating
  });
})();
