<<<<<<< SEARCH
  const extractLatestReplyText = scope => String(scope?.innerText || scope?.textContent || '').trim();

  const THOUGHT_SELECTOR = 'ms-thought-chunk, .thought-container, .thinking-container, [data-testid="thought-chunk"]';
  const BLOCK_TAGS = new Set(['DIV', 'P', 'LI', 'BR', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'SECTION', 'ARTICLE', 'TR']);
  function blockRawText(el) {
    if (!el) return '';
    const hasCmLines = Boolean(el.querySelectorAll?.('.cm-line')?.length);
    const codeEl = el.querySelector?.('code') || null;
    if (hasCmLines || codeEl) {
      return codeText(el, codeEl) || el.innerText || el.textContent || '';
    }
    return el.innerText || el.textContent || '';
  }
=======
  const THOUGHT_SELECTOR = 'ms-thought-chunk, .thought-container, .thinking-container, [data-testid="thought-chunk"]';
  const REPLY_SKIP_SELECTOR = `${THOUGHT_SELECTOR}, [class*="tho