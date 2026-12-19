'use strict';
// Limits, path safety rules and reply parsing shared by the side panel and the
// helper that runs in the chat tab.
(() => {
  const promptFs = globalThis.promptFs = globalThis.promptFs || {};
  const LIMIT = 2_000_000, FILE_LIMIT = 500_000, SCAN_LIMIT = 25_000_000;
  const excluded = /^(node_modules|\.git|dist|build|\.next|\.vscode|coverage|vendor|\.prompt-fs-backups|\.venv|venv|__pycache__|target)$/i;
  const sensitive = /(^|\/)(\.env(?:\..*)?|.*\.(pem|key|p12|pfx)|credentials(?:\..*)?|secrets?(?:\..*)?|id_(?:rsa|ed25519)|package-lock\.json|yarn\.lock)$/i;
  const secret = /-----BEGIN .*PRIVATE KEY-----|(?:api[_-]?key|secret|password|access[_-]?token)["']?\s*[=:]\s*["']?[^\s"']{12,}|\b(?:ghp_|sk_live_|sk-|AKIA)[A-Za-z0-9_-]{12,}/i;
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
  const EXEC_CODE_HEADER = /^\s*(?:\/\/|#|<!--|\/\*)\s*RUN_CODE:\s*([a-z0-9_+-]+)\s*(?:-->|\*\/)?\s*$|^\s*RUN_CODE:\s*([a-z0-9_+-]+)\s*$/i;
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
  function execFingerprint(kind, lang, code) {
    const key = `${kind}\0${lang}\0${String(code || '').trim()}`;
    let hash = 2166136261;
    for (let i = 0; i < key.length; i++) {
      hash ^= key.charCodeAt(i);
      hash = Math.imul(hash, 16777619);
    }
    return `${kind}:${lang}:${(hash >>> 0).toString(36)}`;
  }
  function cmdRequests(text, max = 10) {
    const out = [], seen = new Set();
    for (const line of String(text || '').replace(/\r\n/g, '\n').split('\n')) {
      const m = line.match(EXEC_CMD_REQUEST);
      let cmd = m?.[1]?.trim();
      if (!cmd) continue;
      // Strip matching outer backticks or quotes only when wrapping the whole command.
      if (cmd.length >= 2 && ((cmd[0] === '`' && cmd.at(-1) === '`') || (cmd[0] === '"' && cmd.at(-1) === '"') || (cmd[0] === "'" && cmd.at(-1) === "'"))) {
        cmd = cmd.slice(1, -1).trim();
      }
      if (!cmd) continue;
      const fp = execFingerprint('cmd', 'cmd', cmd);
      if (seen.has(fp)) continue;
      seen.add(fp);
      out.push({ kind: 'cmd', lang: 'cmd', code: cmd, fp });
      if (out.length >= max) break;
    }
    return out;
  }
  function execCodeBlock(text) {
    const lines = String(text || '').replace(/\r\n/g, '\n').split('\n');
    const first = lines[0] || '';
    const m = first.match(EXEC_CODE_HEADER);
    if (!m) return null;
    const lang = normalizeExecLang(m[1] || m[2]);
    if (!lang) return null;
    const code = lines.slice(1).join('\n').trim();
    if (!code || bytes(code) > FILE_LIMIT) return null;
    return { kind: 'code', lang, code, fp: execFingerprint('code', lang, code) };
  }
  const onlyRequests = text => { const lines = String(text).split('\n').filter(l => l.trim()); return lines.length > 0 && lines.every(l => REQUEST.test(l) || DIR_REQUEST.test(l) || EXEC_CMD_REQUEST.test(l)); };
  Object.assign(promptFs, { fileRequests, dirRequests, cmdRequests, execCodeBlock, normalizeExecLang, execFingerprint, dirPathCheck, parseRequestSpec, sliceLines, onlyRequests, LIMIT, FILE_LIMIT, SCAN_LIMIT, excluded, sensitive, secret, extension, bytes, pathKey, pathCheck, headerPath, validateFiles, parse });
})();
