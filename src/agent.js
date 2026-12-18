'use strict';
// Runs inside the chat tab, in the extension's isolated world. It has no access
// to your folder: it only fills the chat box and reads replies when the side
// panel asks. Loaded after shared.js, edits.js and replies.js.
(() => {
  if (globalThis.promptFsAgent) return; // Already listening in this tab.
  globalThis.promptFsAgent = true;
  const { LIMIT, bytes, headerPath, validateFiles, parse, deletePath, detectLatestReply, filesFromReply, fileRequests, dirRequests, extractRequestText } = globalThis.promptFs;

  // Main prompt editors on supported chat sites (ChatGPT, Claude, Gemini, DeepSeek, AI Studio and others).
  const PROMPT_BOXES = '#prompt-textarea, div.ProseMirror[contenteditable="true"], rich-textarea .ql-editor, textarea#chat-input, ms-prompt-input-wrapper textarea, ms-autosize-textarea textarea, textarea[aria-label*="prompt" i], textarea[placeholder*="Ask" i], textarea[placeholder*="Message" i]';
  const EDITABLE = 'textarea, [contenteditable="true"], [contenteditable="plaintext-only"]';
  let chatTarget = null, hint = null, choosing = null;

  function usableChatBox(node) {
    if (!node || !node.isConnected || node.ownerDocument !== document || hint?.contains(node)) return false;
    if (!node.matches(EDITABLE)) return false;
    if (node.disabled || node.readOnly || node.closest('[inert], [aria-hidden="true"], [aria-disabled="true"], [aria-readonly="true"]')) return false;
    const style = getComputedStyle(node), rect = node.getBoundingClientRect();
    return style.visibility !== 'hidden' && style.display !== 'none' && style.opacity !== '0' && rect.width > 0 && rect.height > 0;
  }
  function availableChatBoxes() {
    const candidates = new Set();
    (function find(scope) {
      for (const node of scope.querySelectorAll(EDITABLE)) if (usableChatBox(node) && !node.parentElement?.isContentEditable) candidates.add(node);
      for (const node of scope.querySelectorAll('*')) if (node.shadowRoot) find(node.shadowRoot);
    })(document);
    const all = [...candidates];
    if (all.length > 1) { const preferred = all.filter(node => node.matches(PROMPT_BOXES)); if (preferred.length === 1) return preferred; }
    return all;
  }

  async function fill(prompt) {
    if (chatTarget && !usableChatBox(chatTarget)) chatTarget = null;
    if (!chatTarget) {
      const candidates = availableChatBoxes();
      if (candidates.length !== 1) throw Error(candidates.length ? 'This page has several text boxes. Open More tools, click Choose chat box, then click your message box.' : 'No chat box found on this page. Open More tools and use Choose chat box or Copy files to clipboard.');
      chatTarget = candidates[0];
    }
    const target = chatTarget, textarea = target.matches('textarea');
    const draft = textarea ? target.value : target.innerText;
    // Rich editors (ProseMirror, Quill) turn newlines into paragraphs, so compare text with whitespace collapsed.
    const same = textarea ? text => text : text => text.replace(/\s+/g, ' ').trim();
    if (same(draft).includes(same(prompt))) return { already: true };
    const addition = (draft.trim() ? '\n\n' : '') + prompt + (draft.trim() ? '' : '\n\nMY TASK: ');
    if (bytes(draft + addition) > LIMIT) throw Error('Draft plus context exceeds 2 MB. Select fewer files.');
    if (textarea && target.maxLength >= 0 && (draft + addition).length > target.maxLength) throw Error('The chat box length limit would be exceeded. Select fewer files.');
    target.focus();
    if (textarea) {
      const before = new InputEvent('beforeinput', { bubbles: true, composed: true, cancelable: true, inputType: 'insertText', data: addition });
      if (!target.dispatchEvent(before)) throw Error('The editor declined auto-fill. Use Copy files to clipboard in More tools.');
      if (target.value !== draft) throw Error('The draft changed while preparing auto-fill. Try again.');
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set;
      if (!setter) throw Error('This editor needs manual paste. Use Copy files to clipboard in More tools.');
      setter.call(target, draft + addition);
      target.dispatchEvent(new InputEvent('input', { bubbles: true, composed: true, inputType: 'insertText', data: addition }));
      target.setSelectionRange(target.value.length, target.value.length);
    } else {
      const selection = window.getSelection(), range = document.createRange();
      range.selectNodeContents(target); range.collapse(false); selection.removeAllRanges(); selection.addRange(range);
      if (!document.execCommand('insertText', false, addition)) throw Error('This rich editor refused auto-fill. Use Copy files to clipboard in More tools.');
    }
    // Give framework-controlled editors a chance to accept or reject the input.
    await new Promise(resolve => setTimeout(resolve, 50));
    const result = textarea ? target.value : target.innerText;
    if (!target.isConnected || !same(result).startsWith(same(draft)) || !same(result).includes(same(prompt))) throw Error('The chat editor changed or rejected the inserted text. Check the draft, then use Copy files to clipboard in More tools if needed.');
    return { ok: true };
  }

  // Let the person click the message box when a page has several.
  function chooseChatBox() {
    stopChoosing();
    hint = document.createElement('div');
    const shadow = hint.attachShadow({ mode: 'closed' });
    // Built with DOM calls, not innerHTML, so sites that enforce Trusted Types accept it.
    const style = document.createElement('style'), box = document.createElement('div');
    style.textContent = 'div{position:fixed;bottom:16px;left:50%;transform:translateX(-50%);z-index:2147483647;max-width:calc(100vw - 32px);padding:10px 14px;background:#161a22;color:#f6f7f9;border:2px solid #f0c54a;border-radius:10px;font:13px/1.4 system-ui,sans-serif;box-shadow:0 8px 24px #0004}';
    box.textContent = 'prompt-fs: click your chat message box. Press Escape to cancel.';
    shadow.append(style, box);
    document.documentElement.append(hint);
    return new Promise(resolve => {
      const pointer = event => {
        const path = event.composedPath();
        if (path.includes(hint)) return;
        event.preventDefault(); event.stopPropagation();
        const box = path.find(node => node?.matches && usableChatBox(node)) || path.find(node => node?.closest)?.closest(EDITABLE);
        if (!usableChatBox(box)) { shadow.querySelector('div').textContent = 'prompt-fs: that is not an editable chat box. Click your message box, or press Escape.'; return; }
        chatTarget = box; stopChoosing(); box.focus(); resolve({ ok: true });
      };
      const click = event => { if (!event.composedPath().includes(hint)) { event.preventDefault(); event.stopImmediatePropagation(); } };
      const key = event => { if (event.key === 'Escape') { event.preventDefault(); stopChoosing(); resolve({ cancelled: true }); } };
      document.addEventListener('pointerdown', pointer, true);
      document.addEventListener('click', click, true);
      document.addEventListener('keydown', key, true);
      choosing = { pointer, click, key, resolve };
    });
  }
  function stopChoosing() {
    if (choosing) {
      document.removeEventListener('pointerdown', choosing.pointer, true);
      document.removeEventListener('click', choosing.click, true);
      document.removeEventListener('keydown', choosing.key, true);
      const { resolve } = choosing; choosing = null; resolve({ cancelled: true });
    }
    hint?.remove(); hint = null;
  }

  // Each reply element gets a stable id so the panel can tell if the reply changed after preview.
  const replyIds = new WeakMap(); let nextReplyId = 1;
  function latestReply(inventoryPaths) {
    const scope = detectLatestReply(document);
    if (!replyIds.has(scope)) replyIds.set(scope, nextReplyId++);
    // The AI may ask to see files (READ_FILE: path) or folders (LIST_DIR: path) as well as, or instead of, changing some.
    const reqText = extractRequestText(scope);
    const requests = fileRequests(reqText);
    const dirs = dirRequests ? dirRequests(reqText) : [];
    let files = [];
    try { files = filesFromReply(scope, { parse, headerPath, validateFiles, inventoryPaths }); }
    catch (error) { if (!requests.length && !dirs.length) throw error; }
    return { files, requests, dirRequests: dirs, replyId: replyIds.get(scope) };
  }

  // Complete code blocks inside the current page selection, or the selected text.
  function selectedFiles() {
    const selection = window.getSelection();
    if (!selection || selection.isCollapsed || !selection.toString().trim()) throw Error('Select one complete reply on the chat page first.');
    const range = selection.getRangeAt(0), ancestor = range.commonAncestorContainer;
    const scope = ancestor.nodeType === 1 ? ancestor : ancestor.parentElement;
    const fullySelected = pre => {
      const contents = document.createRange(); contents.selectNodeContents(pre);
      return range.compareBoundaryPoints(0, contents) <= 0 && range.compareBoundaryPoints(2, contents) >= 0;
    };
    const blocks = [];
    if (scope?.matches('pre') && fullySelected(scope)) blocks.push(scope);
    for (const pre of scope?.querySelectorAll('pre') || []) if (fullySelected(pre)) blocks.push(pre);
    if (!blocks.length) return parse(selection.toString());
    const files = [];
    for (const pre of blocks) {
      const text = (pre.querySelector('code') || pre).textContent || '';
      if (bytes(text) > LIMIT) throw Error('Selected code block exceeds 2 MB.');
      const newline = text.indexOf('\n'), first = newline === -1 ? text : text.slice(0, newline).replace(/\r$/, ''), path = headerPath(first);
      if (deletePath(first) !== null && !text.slice(first.length).trim()) files.push({ path: deletePath(first), content: '', delete: true });
      else if (path !== null) files.push({ path, content: newline === -1 ? '' : text.slice(newline + 1) });
      else { let obj; try { obj = JSON.parse(text.trim()); } catch { continue; } if (obj?.version === 1 && Array.isArray(obj.files)) files.push(...obj.files); }
    }
    return validateFiles(files);
  }

  const handlers = {
    ping: () => ({ ok: true, host: location.hostname }),
    fill: msg => fill(msg.prompt),
    choose: () => chooseChatBox(),
    latest: msg => latestReply(msg.inventoryPaths || []),
    selectedFiles: () => ({ files: selectedFiles() }),
    selectedText: () => {
      const text = window.getSelection()?.toString();
      if (!text?.trim()) throw Error('Select the reply on the chat page first, or paste it.');
      return { text };
    }
  };
  chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
    if (sender.id !== chrome.runtime.id || msg?.to !== 'prompt-fs-agent' || !handlers[msg.type]) return false;
    Promise.resolve().then(() => handlers[msg.type](msg))
      .then(result => sendResponse(result ?? { ok: true }), error => sendResponse({ error: error.message || String(error) }));
    return true;
  });
})();
