'use strict';
// Reply formats beyond complete files: SEARCH/REPLACE edit blocks for small
// changes to large files, and DELETE: headers for removing files.
(() => {
  const promptFs = globalThis.promptFs = globalThis.promptFs || {};

  // "DELETE: path", optionally inside a line comment, names a file to remove.
  function deletePath(line) {
    const match = String(line).match(/^\s*(?:\/\/|#|--)?\s*DELETE:\s*(.+?)\s*$/i);
    return match ? match[1].replace(/^[`"']|[`"']$/g, '') : null;
  }

  const START = /^<{7} ?SEARCH\s*$/, MIDDLE = /^={7}\s*$/, END = /^>{7} ?REPLACE\s*$/;
  function isEditScript(text) {
    const lines = String(text || '').replace(/\r\n/g, '\n').split('\n');
    const first = lines.find(l => l.trim());
    return Boolean(first && START.test(first) && lines.some(l => END.test(l)));
  }

  function parseEdits(script) {
    const lines = script.replace(/\r\n/g, '\n').split('\n'), edits = [];
    for (let i = 0; i < lines.length; i++) {
      if (!START.test(lines[i])) {
        if (lines[i].trim()) throw Error('Text outside a SEARCH/REPLACE block: "' + lines[i].trim().slice(0, 60) + '"');
        continue;
      }
      const search = [], replace = []; let part = search, closed = false;
      while (++i < lines.length) {
        if (part === search && MIDDLE.test(lines[i])) { part = replace; continue; }
        if (part === replace && END.test(lines[i])) { closed = true; break; }
        part.push(lines[i]);
      }
      if (!closed) throw Error('An edit block is missing its ======= or >>>>>>> REPLACE line.');
      edits.push({ search: search.join('\n'), replace: replace.join('\n') });
    }
    if (!edits.length) throw Error('No SEARCH/REPLACE blocks found.');
    return edits;
  }

  // Apply edits in order. Each SEARCH must match exactly once; if it does not,
  // a match that ignores trailing spaces on each line is tried. An empty SEARCH
  // creates a new file or appends to an empty one.
  function applyEdits(before, script) {
    const crlf = before !== null && before.includes('\r\n');
    let text = before === null ? '' : before.replace(/\r\n/g, '\n');
    parseEdits(script).forEach(({ search, replace }, n) => {
      const label = `Edit ${n + 1}`;
      if (!search.trim()) {
        if (text.trim()) throw Error(`${label} has an empty SEARCH but the file is not empty.`);
        text = replace + (replace.endsWith('\n') ? '' : '\n'); return;
      }
      const at = uniqueIndex(text, search, label);
      if (at !== -1) { text = text.slice(0, at) + replace + text.slice(at + search.length); return; }
      // Fallback: compare lines with trailing whitespace removed.
      const fileLines = text.split('\n'), want = search.split('\n').map(l => l.trimEnd());
      const hits = [];
      for (let i = 0; i + want.length <= fileLines.length; i++) {
        if (want.every((l, k) => fileLines[i + k].trimEnd() === l)) hits.push(i);
      }
      if (hits.length !== 1) throw Error(`${label}: the SEARCH text ${hits.length ? 'matches more than one place' : 'was not found in the current file'}.`);
      fileLines.splice(hits[0], want.length, ...replace.split('\n'));
      text = fileLines.join('\n');
    });
    return crlf ? text.replace(/\n/g, '\r\n') : text;
  }
  function uniqueIndex(text, search, label) {
    const first = text.indexOf(search);
    if (first === -1) return -1;
    if (text.indexOf(search, first + 1) !== -1) throw Error(`${label}: the SEARCH text matches more than one place. Ask for more surrounding lines.`);
    return first;
  }

  Object.assign(promptFs, { deletePath, isEditScript, applyEdits });
})();
