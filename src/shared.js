'use strict';
// Limits, path safety rules and reply parsing shared by the side panel and the
// helper that runs in the chat tab.
(() => {
  const promptFs = globalThis.promptFs = globalThis.promptFs || {};
  const LIMIT = 2_000_000, FILE_LIMIT = 500_000, SCAN_LIMIT = 25_000_000;
  const excluded = /^(node_modules|\.git|dist|build|\.next|\.vscode|coverage|vendor|\.prompt-fs-backups|\.venv|venv|__pycache__|target)$/i;
  const sensitive = /(^|\/)(\.env(?:\..*)?|.*\.(pem|key|p12|pfx)|credentials(?:\..*)?|secrets?(?:\..*)?|id_(?:rsa|ed25519)|package-lock\.json|yarn\.lock)$/i;
  const SECRET_SCRUB_RES = [
    /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/g,
    /((?<!\b(?:has|is))(?:api[_-]?key|secret|password|access[_-]?token|authorization)["']?\s*[:=]\s*["']?(?:(?:bearer|basic)\s+)?|\bbearer\s+)(?!\[REDACTED\])([^\s"',;}{]{8,})/gi,
    /\b(?:ghp_|gho_|ghu_|ghs_|sk_live_|sk_test_|sk-|AKIA|AIza)[A-Za-z0-9_-]{10,}/g
  ];
  // Boolean secret detector aligned with SECRET_SCRUB_RES without flagging [REDACTED], code expressions, hasSecret/isSecret flags, or bare prose.
  const secret = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----|(?<!\b(?:has|is))(?:api[_-]?key|secret|password|access[_-]?token|authorization)["']?\s*[=:]\s*["']?(?:(?:bearer|basic)\s+)?(?!\[REDACTED\]|os\.environ\.get\(|Optional\[)[^\s"',;}{]{8,}|\bbearer\s+(?!\[REDACTED\])[A-Za-z0-9._~+/-]{12,}|\b(?:ghp_|gho_|ghu_|ghs_|sk_live_|sk_test_|sk-|AKIA|AIza)[A-Za-z0-9_-]{10,}/i;
  const extension = /\.(html|css|scss|js|mjs|cjs|jsx|ts|tsx|json|py|md|txt|yaml|yml|toml|rs|go|java|vue|svelte|sql)$/i;
  const bytes = text => new TextEncoder().encode(text).length;
  const pathKey = path => path.normalize('NFC').toLowerCase();
  function pathCheck(path) {
    if (typeof path !== 'string' || !path || path.length > 240 || path !== path.trim() || /[\\:\x00-\x1f<>"|?*]/.test(path)) throw Error('Invalid file path: ' + path);
    if (path.split('/').some(p => !p || p === '.' || p === '..' || /[. ]$/.test(p) || /^(con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\.|$)/i.test(p) || excluded.test(p))) throw Error('Unsafe file path: ' + path);
    if (sensitive.test(path)) throw Error('Sensitive destination blocked: ' + path);
    return path;
  }
  function headerPath(line) {
    const plain = line.match(/^\s*FILE:\s*(.*?)\s*$/i);
    if (plain) return plain[1];
    const match = line.match(/^\s*(\/\/|#|<!--|\/\*)\s*FILE:\s*(.*?)\s*$/i);
    if (!match) return null;
    let path = match[2];
    if (match[1] === '<!--') { if (!path.endsWith('-->')) throw Error('Close the FILE header HTML comment.'); path = path.slice(0, -3).trim(); }
    if (match[1] === '/*') { if (!path.endsWith('*/')) throw Error('Close the FILE header block comment.'); path = path.slice(0, -2).trim(); }
    return path;
  }
  function validateFiles(files) {
    if (!Array.isArray(files) || !files.length || files.length > 100) throw Error('Provide 1–100 files with FILE headers or a JSON manifest.');
    const seen = new Set(); let total = 0;
    for (const f of files) {
      if (!f || typeof f !== 'object') throw Error('Every file needs a path and content.');
      pathCheck(f.path);
      if (f.delete === true) { f.content = ''; }
      if (typeof f.content !== 'string' || f.content.includes('\0') || new TextDecoder('utf-8', { ignoreBOM: true }).decode(new TextEncoder().encode(f.content)) !== f.content || bytes(f.content) > FILE_LIMIT) throw Error('Invalid UTF-8 text content or file over 500 KB: ' + f.path);
      total += bytes(f.content); const key = pathKey(f.path);
      if (seen.has(key)) throw Error('Duplicate destination: ' + f.path); seen.add(key);
    }
    if (total > LIMIT) throw Error('Combined file content exceeds 2 MB.');
    for (const key of seen) {
      const parts = key.split('/');
      for (let i = 1; i < parts.length; i++) if (seen.has(parts.slice(0, i).join('/'))) throw Error('A destination is also a parent directory.');
    }
    return files.map(({ path, content, delete: remove }) => remove === true ? { path, content: '', delete: true } : { path, content });
  }
  function parse(text) {
    if (bytes(text) > LIMIT) throw Error('Response exceeds 2 MB.');
    const trimmed = text.trim();
    if (trimmed.startsWith('{')) {
      const obj = JSON.parse(trimmed);
      if (!obj || obj.version !== 1) throw Error('Manifest needs version: 1 and files: [].');
      return validateFiles(obj.files);
    }
    const lines = text.replace(/\r\n/g, '\n').split('\n'), files = [];
    for (let i = 0; i < lines.length; i++) {
      const fence = lines[i].match(/^\s*(`{3,}|~{3,})[^`~]*$/); if (!fence) continue;
      const marker = fence[1], body = []; let closed = false;
      while (++i < lines.length) {
        if (new RegExp('^\\s*' + marker[0] + '{' + marker.length + ',}\\s*$').test(lines[i])) { closed = true; break; }
        body.push(lines[i]);
      }
      if (!closed) throw Error('Unclosed code fence.');
      const path = headerPath(body[0] || ''), removed = promptFs.deletePath(body[0] || '');
      if (removed !== null && !body.slice(1).join('').trim()) files.push({ path: removed, content: '', delete: true });
      else if (path !== null) files.push({ path, content: body.slice(1).join('\n') + '\n' });
      else if (body.join('\n').trim().startsWith('{')) {
        let obj; try { obj = JSON.parse(body.join('\n')); } catch { continue; }
        if (obj?.version === 1 && Array.isArray(obj.files)) files.push(...obj.files);
      }
    }
    return validateFiles(files);
  }
  // "READ_FILE: path" lines are the AI asking to see files it wasn't sent.
  // Bullets, backticks and quotes around the line or path are tolerated.
  const REQUEST = /^\s*(?:[-*•]\s*)?[`"']?READ_FILE:\s*[`"']?(.+?)[`"']?\s*$/i;
  function fileRequests(text, max = 20) {
    const paths = [];
    for (const line of String(text).replace(/\r\n/g, '\n').split('\n')) {
      const match = line.match(REQUEST);
      let path = match?.[1]?.trim();
      if (!path) continue;
      // Strip trailing LLM annotations after a file extension or line range (e.g. "src/app.py:10-40 (auth)" or "src/app.py — auth").
      const annotated = path.match(/^(.+?(?:\.[a-z0-9]{1,8})?(?:[:#]L?\d+(?:-L?\d+)?)?)\s+(?:\([^)]*\)|[—–].*|#.*)$/i);
      if (annotated && annotated[1].trim()) path = annotated[1].trim();
      // Normalize Windows backslashes and strip leading "./" or "/".
      path = path.replace(/\\/g, '/').replace(/^(?:\.\/|\/)+/, '').replace(/^[`"']|[`"']$/g, '').trim();
      if (path && !paths.includes(path) && paths.length < max) paths.push(path);
    }
    return paths;
  }
  function parseRequestSpec(spec) {
    const raw = String(spec || '').trim();
    const match = raw.match(/^(.+?)[:#]L?(\d+)(?:-L?(\d+))?$/i);
    if (match) {
      const startLine = Number(match[2]);
      const endLine = match[3] ? Number(match[3]) : startLine;
      if (Number.isInteger(startLine) && Number.isInteger(endLine) && startLine >= 1 && endLine >= startLine) {
        return { spec: raw, path: match[1].trim(), startLine, endLine };
      }
    }
    return { spec: raw, path: raw, startLine: null, endLine: null };
  }
  function sliceLines(content, startLine, endLine) {
    const lines = String(content).replace(/\r\n/g, '\n').split('\n');
    const total = lines.length;
    const start = Math.max(1, Math.min(startLine, Math.max(1, total)));
    const end = Math.max(start, Math.min(endLine, total));
    const out = [];
    for (let i = start; i <= end; i++) out.push(`${i}: ${lines[i - 1] ?? ''}`);
    if (startLine > total || endLine > total) {
      out.push(`(note: file has ${total} lines; requested ${startLine}-${endLine})`);
    }
    return { text: out.join('\n'), start, end, total };
  }
  function dirPathCheck(path) {
    if (path === '.') return '.';
    return pathCheck(path);
  }
  const DIR_REQUEST = /^\s*(?:[-*•]\s*)?[`"']?LIST_DIR:\s*[`"']?(.+?)[`"']?\s*$/i;
  function dirRequests(text, max = 20) {
    const dirs = [];
    for (const line of String(text).replace(/\r\n/g, '\n').split('\n')) {
      const match = line.match(DIR_REQUEST);
      let p = match?.[1]?.trim();
      if (!p) continue;
      const annotated = p.match(/^(.+?)\s+(?:\([^)]*\)|[—–].*|#.*)$/i);
      if (annotated && annotated[1].trim()) p = annotated[1].trim();
      p = p.replace(/\\/g, '/').replace(/^[`"']|[`"']$/g, '').trim();
      if (/^(?:\.\/?|\.?\/+|\/+)$/.test(p)) p = '.';
      else p = p.replace(/^(?:\.\/|\/)+/, '').replace(/\/+$/, '').trim();
      if (p && !dirs.includes(p) && dirs.length < max) dirs.push(p);
    }
    return dirs;
  }
  const EXEC_CMD_REQUEST = /^\s*(?:[-*•]\s*)?[`"']?RUN_CMD:\s*(.+?)\s*$/i;
  const COLAB_CMD_REQUEST = /^\s*(?:[-*•]\s*)?[`"']?RUN_CMD@colab:\s*(.+?)\s*$/i;
  const COLAB_START_REQUEST = /^\s*(?:[-*•]\s*)?[`"']?COLAB_START:\s*([a-z0-9-]+)[`"']?\s*$/i;
  const COLAB_SYNC_REQUEST = /^\s*(?:[-*•]\s*)?[`"']?COLAB_SYNC[`"']?\s*$/i;
  const COLAB_STOP_REQUEST = /^\s*(?:[-*•]\s*)?[`"']?COLAB_STOP[`"']?\s*$/i;
  const RAG_REQUEST = /^\s*(?:[-*•]\s*)?[`"']?RAG_SEARCH:\s*(.+?)\s*$/i;
  function ragRequests(text, max = 10) {
    const out = [], seen = new Set();
    for (const line of String(text || '').replace(/\r\n/g, '\n').split('\n')) {
      const m = line.match(RAG_REQUEST);
      let query = m?.[1]?.trim();
      if (!query) continue;
      if (query.length >= 2 && ((query[0] === '`' && query.at(-1) === '`') || (query[0] === '"' && query.at(-1) === '"') || (query[0] === "'" && query.at(-1) === "'"))) {
        query = query.slice(1, -1).trim();
      }
      if (!query) continue;
      const key = query.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(query);
      if (out.length >= max) break;
    }
    return out;
  }
  const EXEC_SAFE_RE = /^\s*(?:git\s+(?:status|diff|log|show|blame|rev-parse|grep|ls-files)\b|git\s+branch(?:\s+(?:-[arlRvV]{1,3}|--(?:list|all|remotes|show-current|verbose|no-color|color|merged|no-merged|contains|no-contains|points-at|format=[^\s;|&]+|sort=[^\s;|&]+)))*\s*$|rg\b|findstr\b|dir\b|ls\b|cat\b|type\b|head\b|tail\b|wc\b|node\s+(?:-v|--version)\b|python(?:3)?\s+--version\b|(?:(?:"[^"&|;<>`]*python(?:3)?(?:\.exe)?"|python(?:3)?(?:\.exe)?)\s+)?(?:"[^"&|;<>`]*reporag\.py"|(?:[a-zA-Z]:[\\/]|\/)?[^\s"&|;<>`#]*reporag\.py)\s+(?:search|status)\b)/i;
  const EXEC_SAFE_UNSAFE_FLAG_RE = /\bgit\s+(?:(?:diff|log|show)\b.*?(?:--output(?:=|\s|$)|--ext-diff\b)|grep\b.*?(?:-O\b|--open-files-in-pager\b))/i;
  const EXEC_GUARD_RULES = [
    { label: 'Recursive or forced delete', shellOnly: true, re: /(?:^|[\s;&|`("'])(?:rm|rmdir|rd|del|erase|Remove-Item|Clear-Content)(?:\.(?:exe|cmd|bat))?\b|\bfind\b[^\n]*\s-delete\b|(?:^|[;&|]\s*)ri\b/i },
    { label: 'File move or overwrite', shellOnly: true, re: /(?:^|[\s;&|`("'])(?:Move-Item|mv|move|Set-Content|Out-File)(?:\.(?:exe|cmd|bat))?\b|(?:^|[;&|]\s*)mi(?:\s|$)/i },
    { label: 'Inline script file deletion', re: /\b(?:shutil\.rmtree|os\.remove|os\.unlink|os\.rmdir|os\.removedirs|rimraf|fse\.remove)\b|\bfrom\s+shutil\s+import\s+[^;\n]*\brmtree\b|\bfs\.promises\.rm\b|\bimport\s*\{[^}]*\b(?:rm|rmSync|unlink|unlinkSync|rmdir|rmdirSync)\b|\.(?:unlink|rmSync|unlinkSync|rmdirSync|rmdir)\s*\(|\bfs\.rm\s*\(/i },
    { label: 'Destructive or remote Git command', shellOnly: true, re: /\bgit\s+(?:reset\s+--hard|clean\b(?![^\n]*\s(?:-n|--dry-run)(?:\s|$))|push\b|checkout\s+(?:--|\.(?:\s|$))|restore\b|rebase\b|stash\s+(?:drop|clear)\b)/i },
    { label: 'Force branch delete (git branch -D)', shellOnly: true, re: /\bgit\s+branch\s+(?:[^\n]*\s)?-D\b/ },
    { label: 'Remote download or eval-execute', shellOnly: true, re: /(?:^|[\s;&|`("'])(?:curl|wget|Invoke-WebRequest|Invoke-RestMethod|Invoke-Expression|certutil\b.*-urlcache|bitsadmin|Start-Process)(?:\.(?:exe|cmd|bat))?\b|(?:^|[;\n&|]\s*|\$\(\s*|-(?:command|c)["']?\s*,?\s*["']\s*|\[\s*["'])(?:iwr|irm|iex)(?:\.(?:exe|cmd|bat))?\b|\bpowershell(?:\.exe)?\s+[^\n]*-(?:enc|encodedcommand)\b/i },
    { label: 'Package install or uninstall', shellOnly: true, re: /\b(?:npm|pnpm|yarn)\s+(?:install|i|add|uninstall|remove)\b|\bpip3?\s+(?:install|uninstall)\b|\b(?:winget|choco|scoop)\s+(?:install|uninstall|upgrade)\b/i },
    { label: 'System, registry, or process control', shellOnly: true, re: /(?:^|[\s;&|`("'])(?:reg\s+(?:add|delete|import)|format(?:\.com)?\s+[a-z]:|diskpart|bcdedit|shutdown|Restart-Computer|Stop-Process|taskkill|sc\s+(?:delete|stop)|schtasks\s+\/create|chmod|chown|sudo|icacls|takeown)(?:\.(?:exe|cmd|bat))?\b/i },
    { label: 'Container, infra, or DB destruction', re: /\bdocker\s+(?:rm|rmi|system\s+prune|volume\s+(?:rm|prune))|\bkubectl\s+delete\b|\bterraform\s+destroy\b|\b(?:DROP\s+(?:TABLE|DATABASE|SCHEMA)|TRUNCATE\s+TABLE|DELETE\s+FROM)\b/i }
  ];
  const EXEC_SHELL_CHAIN_RE = /[;&|`\r\n]|\$\(|>\s*[^&]|\|\|?/;
  const EXEC_SHELL_LANG_RE = /^(?:sh|bash|zsh|cmd|bat|powershell|ps1|pwsh)$/i;
  const PYTHON_GUARD_LANG_RE = /^(?:py|python3?)$/i;
  const PYTHON_BARE_DEL_RE = /^[ \t\f]*del[ \t\f]+[\p{L}_][\p{L}\p{N}_]*(?:[ \t\f]*,[ \t\f]*[\p{L}_][\p{L}\p{N}_]*)*[ \t\f]*(?:#.*)?$/u;
  const EXEC_SUBPROCESS_RE = /\b(?:os\.system|os\.popen|subprocess\.|from\s+subprocess\s+import|import\s+subprocess\s+as|child_process|execSync|execFileSync|spawnSync)\b|\.spawn\s*\(/i;
  function stripCommentsForGuard(lang, text) {
    const l = String(lang || '').toLowerCase();
    if (l === 'python' || l === 'py') {
      return text.split('\n').filter(line => !/^\s*#/.test(line)).join('\n');
    }
    return text.replace(/\/\*[\s\S]*?\*\//g, '').split('\n').filter(line => !/^\s*\/\//.test(line)).join('\n');
  }
  // Exempt only `del name[, name ...]`: a bare-name list at the start of a logical line, outside
  // strings/comments/brackets/continuations. Everything else stays visible to the shell delete rule.
  function maskPythonBareDelStatements(text) {
    const src = String(text || '');
    if (!src) return src;
    const len = src.length;
    const PREFIXES = new Set(['r', 'u', 'b', 'f', 'br', 'rb', 'fr', 'rf']);
    const isQuote = c => c === '"' || c === "'";
    const isIdent = c => /[\p{L}\p{N}_]/u.test(c);
    const nlLen = pos => src[pos] === '\n' ? 1 : src[pos] === '\r' ? (src[pos + 1] === '\n' ? 2 : 1) : 0;
    function parseString(pos, depth) {
      if (depth > 24) return { fail: true };
      let p = pos;
      let prefix = '';
      if (!isQuote(src[p])) {
        for (let n = 1; n <= 2; n++) {
          const candidate = src.slice(pos, pos + n);
          if (!/^[A-Za-z]+$/.test(candidate)) break;
          if (PREFIXES.has(candidate.toLowerCase()) && isQuote(src[pos + n])) {
            prefix = candidate;
            p = pos + n;
            break;
          }
        }
      }
      if (!isQuote(src[p])) return null;
      const quote = src[p];
      const triple = src[p + 1] === quote && src[p + 2] === quote;
      const close = triple ? quote.repeat(3) : quote;
      const isF = /f/i.test(prefix);
      let i = p + close.length;
      if (scanNested) { /* placeholder to keep helper order clear */ }
      function skipEscape(at) {
        const n = nlLen(at + 1);
        return at + 1 + (n || 1);
      }
      function scanFExpr(at, d) {
        const stack = [];
        while (at < len) {
          if (nlLen(at)) {
            if (!triple) return -1;
            at += nlLen(at);
            continue;
          }
          const c = src[at];
          if (c === '#') return -1;
          if (c === '\\') return -1;
          const nested = parseString(at, d + 1);
          if (nested) {
            if (nested.fail) return -1;
            at = nested.end;
            continue;
          }
          if (c === '(' || c === '[' || c === '{') {
            stack.push(c);
            at++;
            continue;
          }
          if (c === ')' || c === ']' || c === '}') {
            if (c === '}' && !stack.length) return at + 1;
            const open = stack.pop();
            if ((c === ')' && open !== '(') || (c === ']' && open !== '[') || (c === '}' && open !== '{')) return -1;
            at++;
            continue;
          }
          if (c === ':' && !stack.length) {
            at++;
            while (at < len) {
              if (nlLen(at)) {
                if (!triple) return -1;
                at += nlLen(at);
                continue;
              }
              if (src[at] === '}') return at + 1;
              if (src[at] === '{') {
                at = scanFExpr(at + 1, d + 1);
                if (at < 0) return -1;
                continue;
              }
              at++;
            }
            return -1;
          }
          at++;
        }
        return -1;
      }
      while (i < len) {
        if (src.startsWith(close, i)) return { end: i + close.length };
        const n = nlLen(i);
        if (n) {
          if (!triple) return { fail: true };
          i += n;
          continue;
        }
        if (src[i] === '\\') {
          i = skipEscape(i);
          if (i > len) return { fail: true };
          continue;
        }
        if (!isF) {
          i++;
          continue;
        }
        if (src[i] === '{') {
          if (src[i + 1] === '{') { i += 2; continue; }
          i = scanFExpr(i + 1, depth + 1);
          if (i < 0) return { fail: true };
          continue;
        }
        if (src[i] === '}') {
          if (src[i + 1] === '}') { i += 2; continue; }
          return { fail: true };
        }
        i++;
      }
      return { fail: true };
      // istanbul ignore next
      function scanNested() {}
    }
    const safeStarts = [0];
    const stack = [];
    let i = 0;
    while (i < len) {
      const n = nlLen(i);
      if (n) {
        i += n;
        if (!stack.length) safeStarts.push(i);
        continue;
      }
      const c = src[i];
      if (c === '#') {
        while (i < len && !nlLen(i)) i++;
        continue;
      }
      if (c === '\\') {
        const after = i + 1;
        const nn = nlLen(after);
        if (!nn) return src;
        i = after + nn;
        continue;
      }
      const str = parseString(i, 0);
      if (str) {
        if (str.fail) return src;
        i = str.end;
        continue;
      }
      if (c === '(' || c === '[' || c === '{') {
        stack.push(c);
        i++;
        continue;
      }
      if (c === ')' || c === ']' || c === '}') {
        const open = stack.pop();
        if ((c === ')' && open !== '(') || (c === ']' && open !== '[') || (c === '}' && open !== '{')) return src;
        i++;
        continue;
      }
      if (isIdent(c)) {
        i++;
        while (i < len && isIdent(src[i])) i++;
        continue;
      }
      i++;
    }
    if (stack.length) return src;
    const out = src.split('');
    let changed = false;
    for (const start of safeStarts) {
      let end = start;
      while (end < len && !nlLen(end)) end++;
      const raw = src.slice(start, end).replace(/\r$/, '');
      const m = PYTHON_BARE_DEL_RE.exec(raw);
      if (!m) continue;
      const kw = start + raw.indexOf('del');
      out[kw] = out[kw + 1] = out[kw + 2] = ' ';
      changed = true;
    }
    return changed ? out.join('') : src;
  }
  // Shell-only rules used to scan the WHOLE text of any script that touches subprocess, so a harmless
  // `shutil.which("curl")` string literal was flagged as a remote download. Relaxed scanning is fail-closed:
  // it applies only when every exec call is statically analyzable; otherwise the strict whole-text scan runs.
  const EXEC_CALL_RE_SRC = '\\b(?:subprocess\\.\\w+|os\\.(?:system|popen|exec\\w*|spawn\\w*|startfile)|(?:execSync|execFileSync|spawnSync|spawn|execFile|exec))\\s*\\(';
  const EXEC_OPAQUE_RE = /\bfrom\s+(?:subprocess|os)\s+import\b|\bimport\s+(?:subprocess|os|child_process)\s+as\b|=\s*(?:subprocess|os)\s*(?:$|[;\n,)])|__import__|importlib|\bgetattr\s*\(|\beval\s*\(|\bcompile\s*\(|\bglobals\s*\(|\blocals\s*\(|\{[^}]*\}\s*=\s*require\(|import\s*\{[^}]*\}\s*from\s*['"](?:node:)?child_process|import\s+\*\s+as\b/;
  const EXEC_LITERAL_FIRST_ARG_RE = /^\s*(?:[\[(]\s*)?[rRbBfFuU]{0,2}["']/;
  function splitExecCallSpans(text) {
    if (EXEC_OPAQUE_RE.test(text)) return null;
    const re = new RegExp(EXEC_CALL_RE_SRC, 'g');
    const spans = [];
    let m;
    while ((m = re.exec(text))) {
      const open = m.index + m[0].length - 1;
      if (!EXEC_LITERAL_FIRST_ARG_RE.test(text.slice(open + 1, open + 64))) return null;
      let depth = 0;
      let quote = '';
      let i = open;
      for (; i < text.length; i++) {
        const c = text[i];
        if (quote) {
          if (c === '\\') i++;
          else if (c === quote) quote = '';
          continue;
        }
        if (c === '"' || c === "'" || c === '`') quote = c;
        else if (c === '(') depth++;
        else if (c === ')' && --depth === 0) break;
      }
      if (i >= text.length) return null;
      spans.push(text.slice(m.index, i + 1));
      text = text.slice(0, m.index) + '\n'.repeat(i + 1 - m.index) + text.slice(i + 1);
      re.lastIndex = m.index + 1;
    }
    if (!spans.length) return null;
    // Outside the exec calls, a bare quoted word (e.g. "curl" in shutil.which / a name list) is data, not a command.
    const outside = text.replace(/(["'])[A-Za-z][\w.-]*\1/g, '"_"');
    return { spans: spans.join('\n'), outside };
  }
  function evaluateExecGuard(kind, lang, code, target = 'local') {
    const text = String(code || '').trim();
    if (!text) return { risk: 'normal', reasons: [] };
    if (kind === 'colab_start' || kind === 'colab_sync' || kind === 'colab_stop') {
      return { risk: 'safe', reasons: [] };
    }
    const isColab = target === 'colab';
    const reasons = [];
    if (isColab) {
      for (const rule of COLAB_ALWAYS_BLOCK_RULES) {
        if (rule.re.test(text)) reasons.push(rule.label);
      }
    }
    const isShell = kind === 'cmd' || EXEC_SHELL_LANG_RE.test(String(lang || ''));
    const scanText = isShell ? text : stripCommentsForGuard(lang, text);
    const hasSubprocess = !isShell && EXEC_SUBPROCESS_RE.test(scanText);
    const relaxed = hasSubprocess ? splitExecCallSpans(scanText) : null;
    for (const rule of EXEC_GUARD_RULES) {
      if (rule.shellOnly && !isShell && !hasSubprocess) continue;
      if (isColab && (rule.label === 'Recursive or forced delete' || rule.label === 'Inline script file deletion') && isColabSafeDeletePath(scanText)) {
        continue;
      }
      const hit = (rule.shellOnly && relaxed && !isShell)
        ? (rule.re.test(relaxed.spans) || rule.re.test(relaxed.outside))
        : rule.re.test(scanText);
      if (hit) reasons.push(rule.label);
    }
    if (reasons.length) return { risk: 'risky', reasons };
    if (kind === 'cmd' && !EXEC_SHELL_CHAIN_RE.test(text) && !EXEC_SAFE_UNSAFE_FLAG_RE.test(text) && EXEC_SAFE_RE.test(text)) {
      return { risk: 'safe', reasons: [] };
    }
    return { risk: 'normal', reasons: [] };
  }
  function classifyExecRisk(kind, code, lang = 'cmd', target = 'local') {
    return evaluateExecGuard(kind, lang, code, target).risk;
  }
  const EXEC_CODE_HEADER = /^\s*(?:\/\/|#|<!--|\/\*)\s*RUN_CODE(@colab)?:\s*([a-z0-9_+-]+)\s*(?:-->|\*\/)?\s*$|^\s*RUN_CODE(@colab)?:\s*([a-z0-9_+-]+)\s*$/i;
  const UNPARSED_EXEC_CODE_LINE = /^\s*(?:\/\/|#|<!--|\/\*|```[a-z0-9_+-]*\s*)?\s*RUN_CODE(?:@colab)?:\s*([a-z0-9_+-]+)\s*(?:-->|\*\/)?\s*$/i;
  const EXEC_LANG_MAP = {
    js: 'js', javascript: 'js', node: 'js', mjs: 'mjs', cjs: 'cjs',
    py: 'python', python: 'python', python3: 'python',
    ps: 'powershell', ps1: 'powershell', powershell: 'powershell',
    sh: 'sh', bash: 'bash'
  };
  function normalizeExecLang(raw) {
    const key = String(raw || '').trim().toLowerCase();
    return EXEC_LANG_MAP[key] || null;
  }
  function execFingerprint(kind, lang, code, target = 'local') {
    const key = `${target}\0${kind}\0${lang}\0${String(code || '').trim()}`;
    let hash = 2166136261;
    for (let i = 0; i < key.length; i++) {
      hash ^= key.charCodeAt(i);
      hash = Math.imul(hash, 16777619);
    }
    return `${target === 'colab' ? 'colab:' : ''}${kind}:${lang}:${(hash >>> 0).toString(36)}`;
  }
  const COLAB_ALWAYS_BLOCK_RULES = [
    { label: 'Google Drive mount/access blocked on Colab', re: /\bdrivemount\b|\/content\/drive\b/i },
    { label: 'git push blocked on Colab', re: /\bgit\s+push\b/i },
    { label: 'Reading ~/.config blocked on Colab', re: /(?:~|\$HOME|%USERPROFILE%)\/\.config\b|\/root\/\.config\b|\.config\/colab-cli\b/i },
    { label: 'Printing env tokens/secrets blocked on Colab', re: /\b(?:printenv|env\s*$|os\.environ\b.*(?:print|json|dump)|echo\s+["']?\$\w*(?:TOKEN|SECRET|KEY|PASS|AUTH))/im }
  ];
  function isColabSafeDeletePath(text) {
    return /(?:\/content\/work(?:\/|\b)|\/tmp(?:\/|\b))/.test(String(text || ''));
  }
  function colabRequests(text, max = 10) {
    const out = [], seen = new Set();
    const push = item => {
      if (!item || seen.has(item.fp) || out.length >= max) return;
      seen.add(item.fp);
      out.push(item);
    };
    for (const line of String(text || '').replace(/\r\n/g, '\n').split('\n')) {
      const ms = line.match(COLAB_START_REQUEST);
      if (ms) {
        const profile = ms[1].trim().toLowerCase();
        push({ kind: 'colab_start', lang: 'colab', code: profile, target: 'colab', fp: execFingerprint('colab_start', 'colab', profile, 'colab') });
        continue;
      }
      if (COLAB_SYNC_REQUEST.test(line)) {
        push({ kind: 'colab_sync', lang: 'colab', code: 'COLAB_SYNC', target: 'colab', fp: execFingerprint('colab_sync', 'colab', 'COLAB_SYNC', 'colab') });
        continue;
      }
      if (COLAB_STOP_REQUEST.test(line)) {
        push({ kind: 'colab_stop', lang: 'colab', code: 'COLAB_STOP', target: 'colab', fp: execFingerprint('colab_stop', 'colab', 'COLAB_STOP', 'colab') });
        continue;
      }
      const mc = line.match(COLAB_CMD_REQUEST);
      if (mc) {
        let cmd = mc[1].trim();
        const lead = line.match(/^\s*(?:[-*•]\s*)?([`"'])RUN_CMD@colab:/i);
        if (lead && cmd.endsWith(lead[1]) && !cmd.slice(0, -1).includes(lead[1])) {
          cmd = cmd.slice(0, -1).trim();
        }
        if (cmd.length >= 2 && ((cmd[0] === '`' && cmd.at(-1) === '`') || (cmd[0] === '"' && cmd.at(-1) === '"') || (cmd[0] === "'" && cmd.at(-1) === "'")) && !cmd.slice(1, -1).includes(cmd[0])) {
          cmd = cmd.slice(1, -1).trim();
        }
        if (cmd) push({ kind: 'cmd', lang: 'cmd', code: cmd, target: 'colab', fp: execFingerprint('cmd', 'cmd', cmd, 'colab') });
      }
    }
    return out;
  }
  function cmdRequests(text, max = 10) {
    const out = [], seen = new Set();
    for (const line of String(text || '').replace(/\r\n/g, '\n').split('\n')) {
      const m = line.match(EXEC_CMD_REQUEST);
      let cmd = m?.[1]?.trim();
      if (!cmd) continue;
      // Handle leading wrapper consumed by EXEC_CMD_REQUEST (e.g. `RUN_CMD: git status`).
      const lead = line.match(/^\s*(?:[-*•]\s*)?([`"'])RUN_CMD:/i);
      if (lead && cmd.endsWith(lead[1]) && !cmd.slice(0, -1).includes(lead[1])) {
        cmd = cmd.slice(0, -1).trim();
      }
      // Strip matching outer backticks or quotes only when wrapping the whole command.
      if (cmd.length >= 2 && ((cmd[0] === '`' && cmd.at(-1) === '`') || (cmd[0] === '"' && cmd.at(-1) === '"') || (cmd[0] === "'" && cmd.at(-1) === "'")) && !cmd.slice(1, -1).includes(cmd[0])) {
        cmd = cmd.slice(1, -1).trim();
      }
      if (!cmd) continue;
      const fp = execFingerprint('cmd', 'cmd', cmd, 'local');
      if (seen.has(fp)) continue;
      seen.add(fp);
      out.push({ kind: 'cmd', lang: 'cmd', code: cmd, target: 'local', fp });
      if (out.length >= max) break;
    }
    return out;
  }
  function execCodeBlock(text) {
    const lines = String(text || '').replace(/\r\n/g, '\n').split('\n');
    let start = 0;
    while (start < lines.length && !lines[start].trim()) start++;
    const first = lines[start] || '';
    const m = first.match(EXEC_CODE_HEADER);
    if (!m) return null;
    const isColab = Boolean(m[1] || m[3]);
    const rawLang = m[2] || m[4];
    const lang = normalizeExecLang(rawLang);
    if (!lang) return null;
    const code = lines.slice(start + 1).join('\n').trim();
    if (!code || bytes(code) > FILE_LIMIT) return null;
    const target = isColab ? 'colab' : 'local';
    return { kind: 'code', lang, code, target, fp: execFingerprint('code', lang, code, target) };
  }
  function hasExecCodeHeader(text) {
    const lines = String(text || '').replace(/\r\n/g, '\n').split('\n');
    let start = 0;
    while (start < lines.length && !lines[start].trim()) start++;
    const m = (lines[start] || '').match(EXEC_CODE_HEADER);
    return Boolean(m && normalizeExecLang(m[2] || m[4]));
  }
  function isOversizedExecCode(text) {
    const lines = String(text || '').replace(/\r\n/g, '\n').split('\n');
    let start = 0;
    while (start < lines.length && !lines[start].trim()) start++;
    const m = (lines[start] || '').match(EXEC_CODE_HEADER);
    if (!m || !normalizeExecLang(m[2] || m[4])) return false;
    const code = lines.slice(start + 1).join('\n').trim();
    return bytes(code) > FILE_LIMIT;
  }
  function hasUnparsedExecCode(text) {
    for (const line of String(text || '').replace(/\r\n/g, '\n').split('\n')) {
      const m = line.match(UNPARSED_EXEC_CODE_LINE);
      if (m && normalizeExecLang(m[1])) return true;
    }
    return false;
  }
  const onlyRequests = text => { const lines = String(text).split('\n').filter(l => l.trim()); return lines.length > 0 && lines.every(l => REQUEST.test(l) || DIR_REQUEST.test(l) || RAG_REQUEST.test(l) || EXEC_CMD_REQUEST.test(l) || COLAB_CMD_REQUEST.test(l) || COLAB_START_REQUEST.test(l) || COLAB_SYNC_REQUEST.test(l) || COLAB_STOP_REQUEST.test(l)); };
  Object.assign(promptFs, { fileRequests, dirRequests, ragRequests, cmdRequests, colabRequests, execCodeBlock, hasExecCodeHeader, isOversizedExecCode, hasUnparsedExecCode, evaluateExecGuard, classifyExecRisk, normalizeExecLang, execFingerprint, dirPathCheck, parseRequestSpec, sliceLines, onlyRequests, LIMIT, FILE_LIMIT, SCAN_LIMIT, excluded, sensitive, secret, SECRET_SCRUB_RES, extension, bytes, pathKey, pathCheck, headerPath, validateFiles, parse });
})();
