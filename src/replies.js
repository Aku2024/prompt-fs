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
    con