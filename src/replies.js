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
  const THOUGHT_SELECTOR = 'ms-thought-chunk, .thought-container, .thinking-container, [data-testid="thought-chunk"]';
  const BLOCK_TAGS = new Set(['DIV', 'P', 'LI', 'BR', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'SECTION', 'ARTICLE', 'TR']);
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
    const selector = [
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
    const userSelector = [
      '[data-content-search-unit-key$=":user"]', '[data-chatgpt-search-unit-key$=":user"]', '[data-user-message-bubble="true"]',
      '[data-message-author-role="user"]', '[data-message-role="user"]', '[data-role="user"]',
      '[data-testid="user-message"]', 'user-query', '[data-content="user-message"]'
    ].join(',');
    let candidates = [...doc.querySelectorAll(selector)].filter(node => !excluded(node) && !node.closest(userSelector));
    // A provider may nest assistant markers inside one message; use that message once.
    candidates = candidates.filter(node => !candidates.some(parent => parent !== node && parent.contains(node)));
    if (!candidates.length) throw Error('Cannot identify the AI reply on this page. Select the reply on the page and use Read selection in More tools, or paste it there.');
    const latest = candidates.at(-1);
    // If you have sent a newer message, its reply has not arrived yet; never apply the older one.
    const newerPrompt = [...doc.querySelectorAll(userSelector)].some(node =>
      !excluded(node) && !latest.contains(node) && !node.contains(latest) &&
      (latest.compareDocumentPosition(node) & 4));
    if (newerPrompt) throw Error('The newest message is your prompt. Wait for the new AI reply before applying.');
    assertReplyFinished(latest, doc);
    return latest;
  }

  function assertReplyFinished(scope, doc = scope.ownerDocument) {
    const streaming = '[data-is-streaming="true"], [data-streaming="true"], [aria-busy="true"]';
    if (scope.matches(streaming) || scope.querySelector(streaming)) {
      throw Error('The AI reply is still generating. Wait until it finishes, then apply again.');
    }
    const stop = [...doc.querySelectorAll('button[aria-label="Stop generating"], button[aria-label="Stop response"], button[aria-label="Stop generating response"], button[aria-label="Stop streaming"], button[aria-label="Stop answering"], button[data-testid="stop-button"]')]
      .find(button => !button.hidden && button.getClientRects().length);
    if (stop) throw Error('The AI reply is still generating. Wait until it finishes, then apply again.');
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
  // Read reply text for READ_FILE / LIST_DIR parsing while skipping AI Studio
  // Thought blocks and code blocks that don't consist solely of request lines.
  function extractRequestText(scope) {
    if (!scope) return '';
    if (!scope.querySelector?.(`${THOUGHT_SELECTOR}, pre, ms-code-block`)) {
      return String(scope.innerText || scope.textContent || '').trim();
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
        const cmLines = node.querySelectorAll?.('.cm-line');
        const blockText = (cmLines?.length ? [...cmLines].map(line => line.textContent).join('\n') : (node.innerText || node.textContent || '')).trim();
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
  Object.assign(promptFs, { detectLatestReply, assertReplyFinished, filesFromReply, extractRequestText });
})();
