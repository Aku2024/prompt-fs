'use strict';
// Runs inside the chat tab, in the extension's isolated world. It has no access
// to your folder: it only fills the chat box and reads replies when the side
// panel asks. Loaded after shared.js, edits.js and replies.js.
(() => {
  if (globalThis.promptFsAgent) return; // Already listening in this tab.
  globalThis.promptFsAgent = true;
  const {
    LIMIT, bytes, headerPath, validateFiles, parse, deletePath,
    detectLatestReply, filesFromReply, fileRequests, dirRequests, ragRequests, execRequestsFromScope, hasFencedExecHeader, hasOversizedExecBlock, hasUnparsedExecCode,
    readTokenUsage, extractOriginalTask, extractLatestReplyText, extractRequestText, detectReplyError, detectReplyErrorInfo,
    estimateChatTokens, isGenerating
  } = globalThis.promptFs;

  // Main prompt editors on supported chat sites (ChatGPT, Claude, Gemini, DeepSeek, AI Studio and others).
  const PROMPT_BOXES = '#prompt-textarea, div.ProseMirror[contenteditable="true"], rich-textarea .ql-editor, textarea#chat-input, ms-prompt-input-wrapper textarea, ms-autosize-textarea textarea, textarea[aria-label*="prompt" i], textarea[placeholder*="Ask" i], textarea[placeholder*="Message" i]';
  const EDITABLE = 'textarea, [contenteditable="true"], [contenteditable="plaintext-only"]';
  let chatTarget = null, hint = null, choosing = null;

  function isBackgroundVisible(el) {
    if (!el || el.hidden || el.getAttribute?.('aria-hidden') === 'true') return false;
    if (typeof getComputedStyle === 'function') {
      const style = getComputedStyle(el);
      if (style && (style.visibility === 'hidden' || style.display === 'none' || style.opacity === '0')) return false;
    }
    const hasRect = (!el.getClientRects || el.getClientRects().length > 0);
    if (hasRect) {
      if (!el.getBoundingClientRect) return true;
      const rect = el.getBoundingClientRect();
      if (rect.width > 0 && rect.height > 0) return true;
    }
    if (document?.hidden === true) {
      let cur = el.parentElement || el.getRootNode?.()?.host || null;
      while (cur && cur.nodeType === 1) {
        if (cur.hidden || cur.getAttribute?.('aria-hidden') === 'true') return false;
        if (typeof getComputedStyle === 'function') {
          const st = getComputedStyle(cur);
          if (st && (st.display === 'none' || st.visibility === 'hidden' || st.opacity === '0')) return false;
        }
        cur = cur.parentElement || cur.getRootNode?.()?.host || null;
      }
      return true;
    }
    return false;
  }

  function usableChatBox(node) {
    if (!node || !node.isConnected || node.ownerDocument !== document || hint?.contains(node)) return false;
    if (!node.matches(EDITABLE)) return false;
    if (node.disabled || node.readOnly || node.closest('[inert], [aria-hidden="true"], [aria-disabled="true"], [aria-readonly="true"]')) return false;
    return isBackgroundVisible(node);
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

  const COMPOSER_ROOT = 'form, ms-prompt-input-wrapper, ms-chunk-editor, [data-testid*="composer"]';
  const AI_STUDIO_SEND = ['ms-run-button button', 'button.run-button', 'button[aria-label="Run"]', 'button[aria-label="Run prompt"]'];
  const GENERIC_SEND = ['button[data-testid="send-button"]', 'button[aria-label="Send prompt"]', 'button[aria-label="Send message"]', 'button[aria-label="Send Message"]', 'button[type="submit"]'];

  function readBoxText(box) {
    if (!box) return '';
    return box.matches?.('textarea') ? (box.value || '') : (box.innerText ?? box.textContent ?? '');
  }

  function findComposerRoots(target) {
    const roots = [];
    let node = target;
    while (node) {
      const found = node.closest?.(COMPOSER_ROOT);
      if (found) {
        if (!roots.includes(found)) roots.push(found);
        if (found.parentElement) { node = found.parentElement; continue; }
      }
      const root = node.getRootNode?.();
      if (root && root.host) { node = root.host; continue; }
      break;
    }
    return roots;
  }

  function collectScopes(root, { skipSelector = null } = {}) {
    const scopes = [root];
    const seen = new Set(scopes);
    const walk = node => {
      if (!node) return;
      if (skipSelector && node !== root && node.nodeType === 1 && node.matches?.(skipSelector)) return;
      if (node.shadowRoot && !seen.has(node.shadowRoot)) {
        seen.add(node.shadowRoot);
        scopes.push(node.shadowRoot);
        walk(node.shadowRoot);
      }
      for (const child of node.children || []) walk(child);
    };
    walk(root?.nodeType ? root : (root?.body || root));
    return scopes;
  }

  function isSendButtonCandidate(btn) {
    if (!btn || btn.closest?.('#prompt-fs, [hidden], [aria-hidden="true"]')) return false;
    const label = `${btn.getAttribute?.('aria-label') || ''} ${btn.textContent || ''}`;
    return !/feedback|\bstop\b/i.test(label);
  }

  function isSendButtonReady(btn) {
    if (!isSendButtonCandidate(btn) || btn.disabled || btn.hidden) return false;
    if (btn.getAttribute?.('aria-disabled') === 'true' || closestAcrossShadow(btn, '[aria-disabled="true"]')) return false;
    return isBackgroundVisible(btn);
  }

  function closestAcrossShadow(node, selector) {
    let cur = node;
    while (cur) {
      if (cur.nodeType === 1 && cur.matches?.(selector)) return cur;
      const found = cur.closest?.(selector);
      if (found) return found;
      const root = cur.getRootNode?.();
      if (root && root.host) { cur = root.host; continue; }
      if (typeof cur.closest === 'function') break;
      cur = cur.parentElement || null;
    }
    return null;
  }

  function collectSendCandidates(scopes, { aiStudioOnly = false, genericOnly = false, skipChatTurns = false } = {}) {
    const candidates = [];
    if (!genericOnly) {
      for (const sel of AI_STUDIO_SEND) {
        for (const scope of scopes) candidates.push(...scope.querySelectorAll(sel));
      }
      for (const scope of scopes) {
        for (const runBtn of scope.querySelectorAll('ms-run-button')) {
          if (runBtn.shadowRoot) candidates.push(...runBtn.shadowRoot.querySelectorAll('button'));
        }
      }
    }
    if (!aiStudioOnly) {
      for (const sel of GENERIC_SEND) {
        for (const scope of scopes) candidates.push(...scope.querySelectorAll(sel));
      }
    }
    return skipChatTurns ? candidates.filter(btn => !closestAcrossShadow(btn, 'ms-chat-turn')) : candidates;
  }

  function findSendButton(target) {
    const composerRoots = findComposerRoots(target);
    let sawComposerCandidate = false;
    let inComposer = false;
    const pickReady = candidates => {
      for (const btn of candidates) {
        if (!isSendButtonCandidate(btn)) continue;
        if (inComposer) sawComposerCandidate = true;
        if (isSendButtonReady(btn)) return btn;
      }
      return null;
    };
    const queryInRoot = (root, opts = {}) => {
      inComposer = root !== document;
      // Fast path: check AI Studio buttons in light DOM of root (plus ms-run-button shadow roots) first.
      const aiLightHit = pickReady(collectSendCandidates([root], { ...opts, aiStudioOnly: true }));
      if (aiLightHit) return aiLightHit;
      const scopes = collectScopes(root, { skipSelector: opts.skipChatTurns ? 'ms-chat-turn' : null });
      const extraScopes = scopes.length > 1 ? scopes.slice(1) : [];
      if (extraScopes.length) {
        const aiShadowHit = pickReady(collectSendCandidates(extraScopes, { ...opts, aiStudioOnly: true }));
        if (aiShadowHit) return aiShadowHit;
      }
      if (opts.aiStudioOnly) return null;
      return pickReady(collectSendCandidates(scopes, { ...opts, genericOnly: true }));
    };
    for (const root of composerRoots) {
      const hit = queryInRoot(root);
      if (hit) return hit;
    }
    if (!sawComposerCandidate) return queryInRoot(document);
    return queryInRoot(document, { aiStudioOnly: true, skipChatTurns: true });
  }

  function inspectSendButtons(target) {
    const composerRoots = findComposerRoots(target);
    const seen = new Set();
    const all = [];
    const addFrom = (root, opts = {}) => {
      const scopes = collectScopes(root, { skipSelector: opts.skipChatTurns ? 'ms-chat-turn' : null });
      for (const btn of collectSendCandidates(scopes, opts)) {
        if (seen.has(btn)) continue;
        seen.add(btn);
        all.push(btn);
      }
    };
    for (const root of composerRoots) addFrom(root);
    addFrom(document, { aiStudioOnly: true, skipChatTurns: true });
    const candidates = all.slice(0, 8).map(btn => {
      const tag = String(btn.tagName || 'btn').toLowerCase();
      const inRun = Boolean(closestAcrossShadow(btn, 'ms-run-button'));
      const name = inRun ? `ms-run-button>${tag}` : tag;
      const aria = String(btn.getAttribute?.('aria-label') || '').replace(/\s+/g, ' ').trim().slice(0, 40);
      const dis = btn.disabled ? 1 : 0;
      const ariaDis = (btn.getAttribute?.('aria-disabled') === 'true' || Boolean(closestAcrossShadow(btn, '[aria-disabled="true"]'))) ? 1 : 0;
      const hid = btn.hidden ? 1 : 0;
      const vis = isBackgroundVisible(btn) ? 1 : 0;
      const cand = isSendButtonCandidate(btn) ? 1 : 0;
      let rect = 'na';
      try {
        if (btn.getBoundingClientRect) {
          const r = btn.getBoundingClientRect();
          rect = `${Math.round(r.width)}x${Math.round(r.height)}`;
        }
      } catch {}
      return `${name}[${aria}] dis=${dis} ariaDis=${ariaDis} hid=${hid} vis=${vis} cand=${cand} ${rect}`;
    });
    return {
      tabHidden: Boolean(document?.hidden === true),
      composerRoots: composerRoots.length,
      candCount: all.length,
      candidates
    };
  }

  function createThrottledCheck(fn, intervalMs = 100) {
    let lastAt = 0;
    let pending = null;
    let stopped = false;
    const force = () => {
      if (stopped) return;
      if (pending != null) { clearTimeout(pending); pending = null; }
      lastAt = Date.now();
      fn();
    };
    const trigger = () => {
      if (stopped) return;
      const elapsed = Date.now() - lastAt;
      if (elapsed >= intervalMs) force();
      else if (pending == null) pending = setTimeout(force, intervalMs - elapsed);
    };
    const stop = () => {
      stopped = true;
      if (pending != null) { clearTimeout(pending); pending = null; }
    };
    return { trigger, force, stop };
  }

  async function waitForSendButton(target, timeoutMs = 2000) {
    let btn = findSendButton(target);
    if (btn) return btn;
    if (typeof MutationObserver === 'function') {
      return await new Promise(resolve => {
        const composerRoots = findComposerRoots(target);
        const root = composerRoots.at(-1) || document.body || document.documentElement;
        let done = false;
        const finish = hit => {
          if (done) return;
          done = true;
          clearTimeout(timer);
          clearInterval(iv);
          throttled.stop();
          try { document.removeEventListener?.('visibilitychange', onVis); } catch {}
          try { observer.disconnect(); } catch {}
          resolve(hit);
        };
        const check = () => {
          try {
            const hit = findSendButton(target);
            if (hit) finish(hit);
          } catch {
            finish(null);
          }
        };
        const throttled = createThrottledCheck(check, 100);
        const onVis = () => { if (!document?.hidden) throttled.force(); };
        const observer = new MutationObserver(throttled.trigger);
        try { document.addEventListener?.('visibilitychange', onVis); } catch {}
        try { observer.observe(root, { subtree: true, childList: true, attributes: true }); } catch {}
        // Coarse fallback poll covers shadow-DOM or external ms-run-button updates missed by the scoped observer.
        const iv = setInterval(throttled.force, 250);
        const timer = setTimeout(() => {
          try { finish(findSendButton(target)); }
          catch { finish(null); }
        }, timeoutMs);
      });
    }
    const deadline = Date.now() + timeoutMs;
    for (let i = 0; i < 40 && !btn && Date.now() < deadline; i++) {
      await new Promise(resolve => setTimeout(resolve, 50));
      btn = findSendButton(target);
    }
    return btn;
  }

  async function submitChatBox(target) {
    const prevTurns = document.querySelectorAll?.('ms-chat-turn')?.length || 0;
    const btnWaitStart = Date.now();
    const btn = await waitForSendButton(target, document?.hidden === true ? 4000 : 2000);
    const waitMs = Date.now() - btnWaitStart;
    const sendCtrlEnter = () => {
      const isAiStudio = /aistudio\.google\.com$/i.test(location?.hostname || '') ||
        !!document.querySelector('ms-prompt-input-wrapper, ms-run-button, ms-chat-turn');
      target.focus?.();
      const eventOpts = {
        key: 'Enter', code: 'Enter', keyCode: 13, which: 13,
        ctrlKey: isAiStudio, bubbles: true, composed: true, cancelable: true
      };
      let notCancelled = true, down = null;
      if (typeof KeyboardEvent === 'function') {
        down = new KeyboardEvent('keydown', eventOpts);
        notCancelled = target.dispatchEvent(down);
        target.dispatchEvent(new KeyboardEvent('keypress', eventOpts));
        target.dispatchEvent(new KeyboardEvent('keyup', eventOpts));
      }
      return !notCancelled || down?.defaultPrevented;
    };
    if (btn) {
      const clickStart = Date.now();
      btn.click();
      if (typeof MutationObserver !== 'function') return { ok: true, sent: true };
      const started = () => isGenerating(document) || !readBoxText(target).trim() ||
        (document.querySelectorAll?.('ms-chat-turn')?.length || 0) > prevTurns;
      if (started()) return { ok: true, sent: true };
      let triedFallback = false;
      let fallbackAt = 0;
      const maxWaitMs = document?.hidden === true ? 5000 : 1200;
      const verified = await new Promise(resolve => {
        const start = Date.now();
        let done = false;
        const finish = ok => {
          if (done) return;
          done = true;
          clearInterval(iv);
          throttled.stop();
          try { document.removeEventListener?.('visibilitychange', onVis); } catch {}
          try { observer.disconnect(); } catch {}
          resolve(ok);
        };
        const check = () => {
          try {
            if (started()) return finish(true);
            const elapsed = Date.now() - start;
            if (!triedFallback && elapsed >= 600) {
              triedFallback = true;
              fallbackAt = Date.now();
              sendCtrlEnter();
              if (started()) return finish(true);
              return;
            }
            if (triedFallback && elapsed >= maxWaitMs && (Date.now() - fallbackAt) >= 600) finish(false);
            else if (!triedFallback && elapsed >= maxWaitMs) finish(false);
          } catch {
            finish(false);
          }
        };
        const throttled = createThrottledCheck(check, 100);
        const onVis = () => { if (!document?.hidden) throttled.force(); };
        const observer = new MutationObserver(throttled.trigger);
        try { document.addEventListener?.('visibilitychange', onVis); } catch {}
        try { observer.observe(document.body || document.documentElement, { subtree: true, childList: true, attributes: true }); } catch {}
        const iv = setInterval(throttled.force, 120);
      });
      return verified
        ? { ok: true, sent: true }
        : {
            ok: false,
            sendFailed: true,
            error: 'Submit did not start generation — check Run button.',
            sendDiag: { ...inspectSendButtons(target), waitMs, btnClickMs: Date.now() - clickStart, lateClicked: false }
          };
    }
    const ctrlStart = Date.now();
    const beforeDraft = readBoxText(target);
    sendCtrlEnter();
    const startedCtrl = () => isGenerating(document) || !readBoxText(target).trim() ||
      readBoxText(target) !== beforeDraft ||
      (document.querySelectorAll?.('ms-chat-turn')?.length || 0) > prevTurns;
    if (startedCtrl()) return { ok: true, sent: true };
    let lateClicked = false;
    let lateClickAt = 0;
    const isHidden = document?.hidden === true;
    const lateClickDelayMs = isHidden ? 1500 : 400;
    const maxCtrlWaitMs = isHidden ? 5000 : 1200;
    const ctrlVerified = typeof MutationObserver === 'function'
      ? await new Promise(resolve => {
          const start = Date.now();
          let done = false;
          const finish = ok => {
            if (done) return;
            done = true;
            clearInterval(iv);
            throttled.stop();
            try { document.removeEventListener?.('visibilitychange', onVis); } catch {}
            try { observer.disconnect(); } catch {}
            resolve(ok);
          };
          const check = () => {
            try {
              if (startedCtrl()) return finish(true);
              const elapsed = Date.now() - start;
              if (!lateClicked && elapsed >= lateClickDelayMs) {
                const lateBtn = findSendButton(target);
                if (lateBtn) {
                  if (startedCtrl()) return finish(true);
                  lateClicked = true;
                  lateClickAt = Date.now();
                  lateBtn.click();
                  if (startedCtrl()) return finish(true);
                  return;
                }
              }
              if (lateClicked && elapsed >= maxCtrlWaitMs && (Date.now() - lateClickAt) >= 600) finish(false);
              else if (!lateClicked && elapsed >= maxCtrlWaitMs) finish(false);
            } catch {
              finish(false);
            }
          };
          const throttled = createThrottledCheck(check, 100);
          const onVis = () => { if (!document?.hidden) throttled.force(); };
          const observer = new MutationObserver(throttled.trigger);
          try { document.addEventListener?.('visibilitychange', onVis); } catch {}
          try { observer.observe(document.body || document.documentElement, { subtree: true, childList: true, attributes: true }); } catch {}
          const iv = setInterval(throttled.force, 120);
        })
      : (await new Promise(resolve => setTimeout(resolve, maxCtrlWaitMs)), startedCtrl());
    if (ctrlVerified) return { ok: true, sent: true };
    return {
      ok: false,
      sendFailed: true,
      error: 'Could not find an enabled Send/Run button or submit the chat box.',
      sendDiag: { ...inspectSendButtons(target), waitMs, ctrlMs: Date.now() - ctrlStart, lateClicked }
    };
  }

  function clearStaleDraft(expected) {
    if (typeof expected !== 'string' || !normalizeDraft(expected)) return { ok: true, cleared: false };
    const target = (chatTarget && usableChatBox(chatTarget)) ? chatTarget : availableChatBoxes()[0];
    if (!target) return { ok: true, cleared: false };
    const current = readBoxText(target);
    if (!current.trim() || normalizeDraft(current) !== normalizeDraft(expected)) {
      return { ok: true, cleared: false };
    }
    const textarea = target.matches?.('textarea');
    if (textarea) {
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set;
      if (setter) setter.call(target, '');
      else target.value = '';
      const wrap = target.closest?.('ms-autosize-textarea');
      if (wrap) wrap.setAttribute('data-value', '');
      try { target.dispatchEvent(new InputEvent('input', { bubbles: true, composed: true, inputType: 'deleteContentBackward' })); } catch {}
      try { target.dispatchEvent(new Event('change', { bubbles: true, composed: true })); } catch {}
    } else {
      try {
        target.focus?.();
        const selection = window.getSelection?.(), range = document.createRange?.();
        if (selection && range) {
          range.selectNodeContents(target);
          selection.removeAllRanges();
          selection.addRange(range);
          document.execCommand?.('delete', false, null);
        }
      } catch {}
    }
    return { ok: true, cleared: !readBoxText(target).trim() };
  }

  function decodeBase64Bytes(b64) {
    const bin = atob(String(b64 || ''));
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return bytes;
  }

  async function attachImages(target, images) {
    if (!Array.isArray(images) || !images.length) return { attached: 0 };
    if (typeof DataTransfer !== 'function' || typeof File !== 'function') {
      throw Error('This browser context does not support attaching PNG images.');
    }
    const dt = new DataTransfer();
    for (const img of images) {
      const file = new File([decodeBase64Bytes(img.base64)], img.name || 'page.png', { type: img.mimeType || 'image/png' });
      dt.items.add(file);
    }
    target.focus?.();
    let handled = false;
    if (typeof ClipboardEvent === 'function') {
      const pasteEvent = new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData: dt });
      if (!pasteEvent.clipboardData) {
        try { Object.defineProperty(pasteEvent, 'clipboardData', { value: dt }); } catch {}
      }
      handled = !target.dispatchEvent(pasteEvent) || pasteEvent.defaultPrevented;
    }
    if (!handled) {
      const dropRoot = findComposerRoots(target)[0] || target.parentElement || target;
      if (typeof DragEvent === 'function') {
        for (const type of ['dragenter', 'dragover', 'drop']) {
          const ev = new DragEvent(type, { bubbles: true, cancelable: true, dataTransfer: dt });
          if (!ev.dataTransfer) {
            try { Object.defineProperty(ev, 'dataTransfer', { value: dt }); } catch {}
          }
          if (type === 'drop') handled = !dropRoot.dispatchEvent(ev) || ev.defaultPrevented;
          else dropRoot.dispatchEvent(ev);
        }
      }
    }
    if (!handled) {
      const composerRoot = findComposerRoots(target)[0] || document;
      const scopes = collectScopes(composerRoot);
      let fileInput = null;
      for (const s of scopes) {
        const candidates = [...(s.querySelectorAll?.('input[type="file"]') || [])];
        fileInput = candidates.find(inp => images.length <= 1 || inp.multiple) || null;
        if (fileInput) break;
      }
      if (fileInput) {
        try {
          fileInput.files = dt.files;
          fileInput.dispatchEvent(new Event('input', { bubbles: true }));
          fileInput.dispatchEvent(new Event('change', { bubbles: true }));
          handled = true;
        } catch {}
      }
    }
    if (!handled) {
      throw Error('This chat box did not accept pasted or dropped PNG attachments. Try dragging the exported PNGs into the chat manually.');
    }
    await new Promise(resolve => setTimeout(resolve, 250));
    return { ok: true, attached: dt.files.length, handled };
  }

  async function resolveChatTarget() {
    if (chatTarget && !usableChatBox(chatTarget)) chatTarget = null;
    if (!chatTarget) {
      const candidates = availableChatBoxes();
      if (candidates.length !== 1) throw Error(candidates.length ? 'This page has several text boxes. Open More tools, click Choose chat box, then click your message box.' : 'No chat box found on this page. Open More tools and use Choose chat box or Copy files to clipboard.');
      chatTarget = candidates[0];
    }
    return chatTarget;
  }

  const normalizeDraft = text => String(text).replace(/\s+/g, ' ').trim();
  async function fill(prompt, { autoSend = false, rejectNonEmptyDraft = false, appendTaskMarker = !autoSend, images = null, rawPromptLength = 0 } = {}) {
    const target = await resolveChatTarget(), textarea = target.matches('textarea');
    const draft = readBoxText(target);
    if (rejectNonEmptyDraft && draft.trim()) {
      // A stale copy of our own prompt (pasted earlier but never sent) should just be submitted, not block.
      if (autoSend && normalizeDraft(draft) === normalizeDraft(prompt)) return await submitChatBox(target);
      return { ok: false, draftBlocked: true };
    }
    // Rich editors (ProseMirror, Quill) turn newlines into paragraphs, so compare text with whitespace collapsed.
    // HTML <textarea> normalizes CRLF/CR line endings to LF on assignment, so normalize line endings when comparing.
    const same = textarea ? text => String(text).replace(/\r\n?/g, '\n') : normalizeDraft;
    const rawPrompt = Number.isInteger(rawPromptLength) && rawPromptLength > 0 && rawPromptLength < prompt.length
      ? prompt.slice(0, rawPromptLength) : prompt;
    if (same(draft).includes(same(rawPrompt)) && !(Array.isArray(images) && images.length)) return { already: true };
    const addition = (draft.trim() ? '\n\n' : '') + prompt + (appendTaskMarker && !draft.trim() ? '\n\nMY TASK: ' : '');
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
      const wrap = target.closest?.('ms-autosize-textarea');
      if (wrap) wrap.setAttribute('data-value', target.value);
      target.dispatchEvent(new InputEvent('input', { bubbles: true, composed: true, inputType: 'insertText', data: addition }));
      target.dispatchEvent(new Event('change', { bubbles: true, composed: true }));
      target.setSelectionRange?.(target.value.length, target.value.length);
    } else {
      const selection = window.getSelection(), range = document.createRange();
      range.selectNodeContents(target); range.collapse(false); selection.removeAllRanges(); selection.addRange(range);
      if (!document.execCommand('insertText', false, addition)) {
        throw Error(document?.hidden
          ? 'Background tab blocked rich-editor fill — focus this chat tab and retry.'
          : 'This rich editor refused auto-fill. Use Copy files to clipboard in More tools.');
      }
    }
    // Give framework-controlled editors a chance to accept or reject the input.
    await new Promise(resolve => setTimeout(resolve, 50));
    const result = readBoxText(target);
    if (!target.isConnected || !same(result).startsWith(same(draft)) || !same(result).includes(same(prompt))) throw Error('The chat editor changed or rejected the inserted text. Check the draft, then use Copy files to clipboard in More tools if needed.');
    if (Array.isArray(images) && images.length) await attachImages(target, images);
    if (autoSend) return await submitChatBox(target);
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
    // The AI may ask to see files (READ_FILE: path) as well as, or instead of, changing some.
    const reqText = extractRequestText(scope);
    const requests = fileRequests(reqText);
    const dirs = dirRequests ? dirRequests(reqText) : [];
    const rags = ragRequests ? ragRequests(reqText) : [];
    const execRequests = execRequestsFromScope ? execRequestsFromScope(scope, reqText) : [];
    let files = [];
    try { files = filesFromReply(scope, { parse, headerPath, validateFiles, inventoryPaths }); }
    catch (error) { if (!requests.length && !dirs.length && !rags.length && !execRequests.length) throw error; }
    return { files, requests, dirRequests: dirs, ragRequests: rags, execRequests, replyId: replyIds.get(scope) };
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

  function fingerprintReply(requests, text) {
    const key = `${requests.join('\n')}\0${text.length}\0${text.slice(0, 200)}\0${text.slice(-200)}`;
    let hash = 2166136261;
    for (let i = 0; i < key.length; i++) {
      hash ^= key.charCodeAt(i);
      hash = Math.imul(hash, 16777619);
    }
    return `${text.length}:${requests.length}:${(hash >>> 0).toString(36)}`;
  }

  function getDraftNonEmpty() {
    try {
      if (chatTarget && !usableChatBox(chatTarget)) chatTarget = null;
      let box = chatTarget;
      if (!box) {
        const candidates = availableChatBoxes();
        if (candidates.length === 1) box = candidates[0];
      }
      return Boolean(readBoxText(box).trim());
    } catch {
      return false;
    }
  }

  function siteDefaultTokenLimit() {
    const host = (location?.hostname || '').toLowerCase();
    if (host === 'claude.ai') return 200_000;
    if (host === 'chatgpt.com' || host === 'chat.openai.com' || host === 'chat.deepseek.com' || host === 'chat.mistral.ai') return 128_000;
    return 1_000_000;
  }

  function detectCurrentModel() {
    try {
      const selectors = [
        'ms-model-selector button',
        'ms-model-selector-v3 button',
        'button[data-testid*="model-selector" i]',
        'button[aria-label*="model" i]',
        '.model-selector-card'
      ];
      for (const sel of selectors) {
        for (const el of document.querySelectorAll(sel) || []) {
          if (!isBackgroundVisible(el)) continue;
          const txt = (el.innerText || el.textContent || '').replace(/\s+/g, ' ').trim();
          if (txt && txt.length <= 120) return txt.slice(0, 80);
        }
      }
    } catch {}
    return '';
  }

  function computeGenProgressKey(tokenUsage) {
    try {
      const turns = document.querySelectorAll?.('ms-chat-turn')?.length || 0;
      const lastTurn = turns ? document.querySelectorAll('ms-chat-turn')[turns - 1] : null;
      const turnLen = lastTurn ? (lastTurn.innerText || lastTurn.textContent || '').length : 0;
      const thoughtLen = lastTurn
        ? [...(lastTurn.querySelectorAll?.('ms-thought-chunk, .thought-container, .thinking-container') || [])]
            .reduce((sum, n) => sum + (n.innerText || n.textContent || '').length, 0)
        : 0;
      return `${turns}:${turnLen}:${thoughtLen}:${tokenUsage?.used || 0}`;
    } catch {
      return `0:0:0:${tokenUsage?.used || 0}`;
    }
  }

  function stopGeneration() {
    const stopSel = [
      'button[aria-label="Stop generating"]', 'button[aria-label="Stop response"]',
      'button[aria-label="Stop generating response"]', 'button[aria-label="Stop streaming"]',
      'button[aria-label="Stop answering"]', 'button[aria-label="Stop"]',
      'button[data-testid="stop-button"]'
    ].join(',');
    for (const btn of document.querySelectorAll?.(stopSel) || []) {
      if (isBackgroundVisible(btn) && !btn.disabled) {
        btn.click();
        return { ok: true, clicked: 'stop-selector' };
      }
    }
    for (const runBtn of document.querySelectorAll?.('ms-run-button') || []) {
      const btns = [runBtn, ...(runBtn.shadowRoot ? runBtn.shadowRoot.querySelectorAll('button') : runBtn.querySelectorAll('button'))];
      for (const btn of btns) {
        const cls = String(btn.className ?? btn.getAttribute?.('class') ?? '');
        const txt = (btn.innerText || btn.textContent || '').trim();
        if (isBackgroundVisible(btn) && !btn.disabled && (/\b(?:stoppable|running)\b/i.test(cls) || /\bstop\b/i.test(txt))) {
          btn.click();
          return { ok: true, clicked: 'ms-run-button' };
        }
      }
    }
    return { ok: false, error: 'No active Stop button found.' };
  }

  const PAID_MODEL_RE = /\b(?:paid|api\s*key|upgrade|billing|add\s+key|credit\s+card|enterprise|carbon)\b/i;

  async function switchModel({ candidates = [], triedModels = [] } = {}) {
    const list = (Array.isArray(candidates) ? candidates : []).map(s => String(s || '').trim()).filter(Boolean);
    if (!list.length) return { ok: false, reason: 'No fallback models configured.' };
    const triedSet = new Set((Array.isArray(triedModels) ? triedModels : []).map(s => String(s || '').toLowerCase().trim()).filter(Boolean));
    const current = detectCurrentModel();
    const curLower = current.toLowerCase();
    const triggerSelectors = [
      'ms-model-selector button',
      'ms-model-selector-v3 button',
      'button[data-testid*="model-selector" i]',
      'button[aria-label*="model" i]',
      '.model-selector-card'
    ];
    let trigger = null;
    for (const sel of triggerSelectors) {
      for (const el of document.querySelectorAll(sel) || []) {
        if (isBackgroundVisible(el) && !el.disabled) { trigger = el; break; }
      }
      if (trigger) break;
    }
    if (!trigger) return { ok: false, reason: 'Model selector button not found on page.' };
    trigger.click();
    await new Promise(r => setTimeout(r, 350));
    const optionSel = '[role="option"], [role="menuitem"], mat-option, ms-model-carousel-row, .model-option, button[data-model-id]';
    const options = [...(document.querySelectorAll?.(optionSel) || [])].filter(el => isBackgroundVisible(el) && !el.disabled && el.getAttribute?.('aria-disabled') !== 'true');
    for (const want of list) {
      const wantLower = want.toLowerCase();
      if (triedSet.has(wantLower) || (curLower && curLower.includes(wantLower))) continue;
      const match = options.find(opt => {
        const label = (opt.innerText || opt.textContent || opt.getAttribute?.('aria-label') || '').replace(/\s+/g, ' ').trim();
        if (!label || PAID_MODEL_RE.test(label)) return false;
        const low = label.toLowerCase();
        if ([...triedSet].some(t => t && low.includes(t))) return false;
        return low.includes(wantLower);
      });
      if (match) {
        const chosenLabel = (match.innerText || match.textContent || want).replace(/\s+/g, ' ').trim().slice(0, 80);
        match.click();
        await new Promise(r => setTimeout(r, 400));
        return { ok: true, model: chosenLabel, previousModel: current };
      }
    }
    try { document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); } catch {}
    return { ok: false, reason: 'No untried non-paid fallback model found in model picker.', previousModel: current };
  }

  let cachedAccountRaw = null;
  let cachedAccountKey = '';
  let accountHashInFlight = null;

  function detectAccountRaw() {
    if (!/aistudio\.google\.com$/i.test(location?.hostname || '')) return '';
    const selectors = [
      'button[aria-label*="Google Account" i]',
      'a[aria-label*="Google Account" i]',
      '[data-testid*="account" i][aria-label]',
      'ms-account-menu button[aria-label]',
      '.account-button[aria-label]',
      'button.user-profile-button[aria-label]',
      'nav button[aria-label*="@"]',
      'aside button[aria-label*="@"]',
      'header button[aria-label*="@"]'
    ];
    const checkScopes = scopes => {
      for (const sel of selectors) {
        for (const sc of scopes) {
          let nodes = [];
          try { nodes = [...(sc.querySelectorAll?.(sel) || [])]; } catch {}
          for (const el of nodes) {
            if (el.closest?.('pre, code, ms-chat-turn, [data-message-author-role]')) continue;
            const label = String(el.getAttribute?.('aria-label') || '').trim();
            if (!label) continue;
            const emailMatch = label.match(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/);
            if (emailMatch) return emailMatch[0].toLowerCase();
            if (/google account/i.test(label) && label.length > 14) return label.toLowerCase().slice(0, 120);
          }
        }
      }
      return '';
    };
    const lightHit = checkScopes([document]);
    if (lightHit) return lightHit;
    if (typeof collectScopes === 'function') {
      const all = collectScopes(document).filter(s => s !== document);
      if (all.length) return checkScopes(all);
    }
    return '';
  }

  async function hashAccountLabel(raw) {
    const text = String(raw || '').trim().toLowerCase();
    if (!text) return '';
    try {
      const subtle = globalThis.crypto?.subtle;
      if (subtle && typeof TextEncoder === 'function') {
        const digest = await subtle.digest('SHA-256', new TextEncoder().encode(text));
        const bytesArr = new Uint8Array(digest);
        let hex = '';
        for (let i = 0; i < 4 && i < bytesArr.length; i++) hex += bytesArr[i].toString(16).padStart(2, '0');
        return hex;
      }
    } catch {}
    return '';
  }

  function refreshAccountKeyAsync() {
    const raw = detectAccountRaw();
    if (!raw) {
      cachedAccountRaw = '';
      cachedAccountKey = '';
      return Promise.resolve('');
    }
    if (raw === cachedAccountRaw && cachedAccountKey) return Promise.resolve(cachedAccountKey);
    if (accountHashInFlight && raw === cachedAccountRaw) return accountHashInFlight;
    cachedAccountRaw = raw;
    cachedAccountKey = '';
    const p = hashAccountLabel(raw).then(hex => {
      if (cachedAccountRaw === raw) cachedAccountKey = hex || '';
      if (accountHashInFlight === p) accountHashInFlight = null;
      return cachedAccountKey;
    }).catch(() => {
      if (accountHashInFlight === p) accountHashInFlight = null;
      return '';
    });
    accountHashInFlight = p;
    return p;
  }

  function detectUsageMeta(scope = null) {
    // Keep status() synchronous: trigger background SHA-256 hash refresh and read cached 8-hex key.
    const rawAcc = detectAccountRaw();
    if (rawAcc !== cachedAccountRaw) {
      void refreshAccountKeyAsync();
    }
    const accountKey = (rawAcc && rawAcc === cachedAccountRaw && cachedAccountKey) ? cachedAccountKey : '';
    const accountSource = accountKey ? 'dom_hash' : 'none';
    const pathName = String(location?.pathname || '');
    const search = String(location?.search || '');
    const promptMatch = pathName.match(/\/prompts\/([A-Za-z0-9_-]+)/);
    const promptId = promptMatch ? promptMatch[1].slice(0, 80) : '';
    const slotMatch = pathName.match(/\/u\/(\d+)\//) || search.match(/[?&]authuser=(\d+)/);
    const urlSlot = slotMatch ? Number(slotMatch[1]) : null;
    let turnSeqInChat = null;
    try {
      // Check selectors in priority order so parent + child matches are never double-counted.
      const userTurnSelectors = [
        'ms-chat-turn[data-turn-role="User"]',
        '[data-message-author-role="user"]',
        'ms-chat-turn .user-prompt-container'
      ];
      for (const sel of userTurnSelectors) {
        const count = document.querySelectorAll?.(sel)?.length || 0;
        if (count > 0) { turnSeqInChat = count; break; }
      }
      if (turnSeqInChat === null) {
        const allTurns = document.querySelectorAll?.('ms-chat-turn')?.length || 0;
        if (allTurns > 0) turnSeqInChat = Math.max(1, Math.ceil(allTurns / 2));
      }
    } catch {}
    let thinkingLevel = '';
    try {
      const levelEl = document.querySelector?.('ms-thinking-level-selector mat-select, [aria-label*="Thinking level" i], mat-select[aria-label*="thinking" i]');
      if (levelEl) {
        const txt = String(levelEl.value || levelEl.innerText || levelEl.textContent || '').replace(/\s+/g, ' ').trim();
        const m = txt.match(/\b(minimal|low|medium|high|off|auto)\b/i);
        if (m) thinkingLevel = m[1][0].toUpperCase() + m[1].slice(1).toLowerCase();
      }
    } catch {}
    let groundingOn = null;
    try {
      const gEl = document.querySelector?.('[aria-label*="Grounding with Google Search" i] button[role="switch"], [aria-label*="Grounding with Google Search" i][role="switch"], button[role="switch"][aria-label*="Grounding" i]');
      if (gEl) {
        const checked = gEl.getAttribute?.('aria-checked');
        if (checked === 'true' || checked === 'false') groundingOn = checked === 'true';
      }
    } catch {}
    let billingMode = 'unknown';
    try {
      const paidBadge = document.querySelector?.('[data-testid*="paid" i], [aria-label*="API key billing" i], .paid-tier-badge');
      if (paidBadge && isBackgroundVisible(paidBadge)) billingMode = 'paid_key';
      else {
        const bodyBadge = [...(document.querySelectorAll?.('ms-run-settings button, header button, .tier-badge') || [])]
          .find(el => /\bpaid\s+tier\b|\bapi\s+key\s+active\b/i.test(String(el.innerText || el.textContent || '')));
        if (bodyBadge && isBackgroundVisible(bodyBadge)) billingMode = 'paid_key';
      }
    } catch {}
    let thinkingDurationMs = null;
    if (scope) {
      try {
        // Check header elements before full chunk bodies so quoted prose doesn't override real duration.
        const headerNodes = scope.querySelectorAll?.('mat-expansion-panel-header, .thought-header, .thinking-header') || [];
        const fallbackNodes = scope.querySelectorAll?.('ms-thought-chunk, .thought-container, .thinking-container') || [];
        for (const n of [...headerNodes, ...fallbackNodes]) {
          const t = String(n.innerText || n.textContent || '').replace(/\s+/g, ' ').trim();
          const hm = t.match(/\bthought(?:\s+for)?\s+(\d+(?:\.\d+)?)\s*(?:m|min|minutes?)\s+(\d+(?:\.\d+)?)\s*(?:s|sec|seconds?)\b/i);
          if (hm) {
            thinkingDurationMs = Math.round(Number(hm[1]) * 60_000 + Number(hm[2]) * 1000);
            break;
          }
          const m = t.match(/\bthought(?:\s+for)?\s+(\d+(?:\.\d+)?)\s*(ms|s|sec|seconds?|m|min|minutes?)\b/i);
          if (m) {
            const v = Number(m[1]);
            const u = m[2].toLowerCase();
            if (Number.isFinite(v) && v >= 0) {
              thinkingDurationMs = Math.round(u === 'ms' ? v : (u.startsWith('m')) ? v * 60_000 : v * 1000);
              break;
            }
          }
        }
      } catch {}
    }
    return {
      accountKey,
      accountSource,
      urlSlot,
      promptId,
      turnSeqInChat,
      thinkingLevel,
      groundingOn,
      billingMode,
      thinkingDurationMs
    };
  }

  function status(inventoryPaths = [], { sawGeneration = false, draftCandidate = null, lastSentCandidate = null } = {}) {
    const tokenUsage = readTokenUsage(document) || { used: estimateChatTokens(document), limit: siteDefaultTokenLimit(), source: 'estimated' };
    const originalTask = extractOriginalTask(document);
    const currentModel = detectCurrentModel();
    const genProgressKey = computeGenProgressKey(tokenUsage);
    const draftNonEmpty = getDraftNonEmpty();
    let draftText = '';
    let draftMatches = false;
    let draftMatchesLastSent = false;
    try {
      if (draftNonEmpty) {
        const draft = readBoxText(chatTarget || availableChatBoxes()[0]);
        const normDraft = normalizeDraft(draft);
        draftText = draft.slice(0, 300);
        draftMatches = typeof draftCandidate === 'string' && normDraft === normalizeDraft(draftCandidate);
        draftMatchesLastSent = typeof lastSentCandidate === 'string' && Boolean(normalizeDraft(lastSentCandidate)) && normDraft === normalizeDraft(lastSentCandidate);
      }
    } catch {}
    let scope = null;
    let generating = false;
    let hasReply = false;
    try {
      scope = detectLatestReply(document);
      hasReply = true;
      generating = isGenerating(document, scope);
    } catch (error) {
      const message = error?.message || String(error);
      if (/still generating|newest turn is your prompt|newest message is your prompt/i.test(message)) {
        generating = true;
      } else {
        generating = isGenerating(document);
      }
    }
    if (!hasReply || !scope) {
      const globalErr = !generating ? detectReplyErrorInfo(null, document) : null;
      const errMsg = globalErr?.msg || (!generating && sawGeneration ? 'Model reply missing after run stopped' : '');
      const errType = globalErr?.type || (!generating && sawGeneration ? 'retryable' : '');
      const errSource = globalErr?.source || (!generating && sawGeneration ? 'missing_reply' : '');
      const usageMeta = detectUsageMeta(null);
      return {
        generating,
        hasReply: false,
        replyId: null,
        replyFingerprint: '',
        requests: [],
        dirRequests: [],
        ragRequests: [],
        execRequests: [],
        files: [],
        replyText: '',
        replyError: errMsg,
        replyErrorType: errType,
        replyErrorSource: errSource,
        replyErrorResetMs: globalErr?.resetMs || null,
        currentModel,
        genProgressKey,
        originalTask,
        tokenUsage,
        draftNonEmpty,
        draftText,
        draftMatches,
        draftMatchesLastSent,
        usageMeta,
        tabHidden: Boolean(typeof document !== 'undefined' && document?.hidden === true)
      };
    }
    if (!replyIds.has(scope)) replyIds.set(scope, nextReplyId++);
    const fullText = extractLatestReplyText(scope);
    const reqText = extractRequestText(scope);
    const requests = fileRequests(reqText);
    const dirs = dirRequests ? dirRequests(reqText) : [];
    const rags = ragRequests ? ragRequests(reqText) : [];
    const execRequests = execRequestsFromScope ? execRequestsFromScope(scope, reqText) : [];
    const oversizedExec = Boolean(hasOversizedExecBlock?.(scope));
    const hasUnparsedExec = !execRequests.length && !hasFencedExecHeader?.(scope) && !!hasUnparsedExecCode?.(reqText);
    const errInfo = (requests.length || dirs.length || rags.length || execRequests.length) ? null : detectReplyErrorInfo(scope, document, { sawGeneration });
    let files = [];
    try { files = filesFromReply(scope, { parse, headerPath, validateFiles, inventoryPaths }); } catch {}
    const replyText = fullText.length <= 12000
      ? fullText
      : `${fullText.slice(0, 4000)}\n...\n${fullText.slice(-8000)}`;
    const fpKeys = [...requests, ...dirs.map(d => 'DIR:' + d), ...rags.map(q => 'RAG:' + q), ...execRequests.map(x => 'EXEC:' + x.fp)];
    const usageMeta = detectUsageMeta(scope);
    return {
      generating,
      hasReply: true,
      replyId: replyIds.get(scope),
      replyFingerprint: fingerprintReply(fpKeys, fullText),
      requests,
      dirRequests: dirs,
      ragRequests: rags,
      execRequests,
      oversizedExec,
      hasUnparsedExec,
      files,
      replyText,
      replyError: errInfo?.msg || '',
      replyErrorType: errInfo?.type || '',
      replyErrorSource: errInfo?.source || '',
      replyErrorResetMs: errInfo?.resetMs || null,
      currentModel,
      genProgressKey,
      originalTask,
      tokenUsage,
      draftNonEmpty,
      draftText,
      draftMatches,
      draftMatchesLastSent,
      usageMeta,
      tabHidden: Boolean(typeof document !== 'undefined' && document?.hidden === true)
    };
  }

  const handlers = {
    ping: () => ({ ok: true, host: location.hostname }),
    fill: msg => fill(msg.prompt, {
      autoSend: !!msg.autoSend,
      rejectNonEmptyDraft: !!msg.rejectNonEmptyDraft,
      appendTaskMarker: msg.appendTaskMarker !== undefined ? !!msg.appendTaskMarker : !msg.autoSend,
      images: Array.isArray(msg.images) ? msg.images : null,
      rawPromptLength: msg.rawPromptLength
    }),
    attach: async msg => attachImages(await resolveChatTarget(), msg.images || []),
    choose: () => chooseChatBox(),
    latest: msg => latestReply(msg.inventoryPaths || []),
    status: msg => status(msg.inventoryPaths || [], { sawGeneration: !!msg.sawGeneration, draftCandidate: msg.draftCandidate, lastSentCandidate: msg.lastSentCandidate }),
    clearDraft: msg => clearStaleDraft(msg.expected),
    getAccountKey: async () => {
      const accountKey = await refreshAccountKeyAsync();
      return { ok: true, accountKey, accountSource: accountKey ? 'dom_hash' : 'none' };
    },
    stopGeneration: () => stopGeneration(),
    switchModel: msg => switchModel({ candidates: msg.candidates, triedModels: msg.triedModels }),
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
