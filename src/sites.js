'use strict';
// Chat sites prompt-fs works with. Each host must match exactly; subdomains
// and look-alike domains are refused. Used by the service worker and panel.
globalThis.promptFsSites = Object.freeze({
  hosts: Object.freeze([
    'aistudio.google.com',   // Google AI Studio
    'gemini.google.com',     // Gemini
    'chatgpt.com',           // ChatGPT
    'chat.openai.com',       // ChatGPT (older address)
    'claude.ai',             // Claude
    'chat.deepseek.com',     // DeepSeek
    'copilot.microsoft.com', // Microsoft Copilot
    'chat.mistral.ai',       // Mistral Le Chat
    'grok.com',              // Grok
    'www.perplexity.ai'      // Perplexity
  ]),
  // Injected in this order into the chat tab's isolated extension world.
  agentFiles: Object.freeze(['src/shared.js', 'src/edits.js', 'src/replies.js', 'src/agent.js']),
  freshChatUrls: Object.freeze({
    'aistudio.google.com': 'https://aistudio.google.com/prompts/new_chat',
    'gemini.google.com': 'https://gemini.google.com/app',
    'chatgpt.com': 'https://chatgpt.com/',
    'chat.openai.com': 'https://chat.openai.com/',
    'claude.ai': 'https://claude.ai/new',
    'chat.deepseek.com': 'https://chat.deepseek.com/',
    'copilot.microsoft.com': 'https://copilot.microsoft.com/',
    'chat.mistral.ai': 'https://chat.mistral.ai/chat',
    'grok.com': 'https://grok.com/',
    'www.perplexity.ai': 'https://www.perplexity.ai/'
  }),
  freshChatUrl(urlOrHost) {
    try {
      const host = String(urlOrHost || '').includes('://') ? new URL(urlOrHost).hostname : String(urlOrHost || '').toLowerCase();
      return this.freshChatUrls[host] || null;
    } catch {
      return null;
    }
  },
  isSupported(url) {
    try { const u = new URL(url); return u.protocol === 'https:' && this.hosts.includes(u.hostname); } catch { return false; }
  },
  origins() { return this.hosts.map(host => `https://${host}/*`); }
});
