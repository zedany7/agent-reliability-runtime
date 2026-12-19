#!/usr/bin/env node
// PreToolUse hook of a board run (runner.js writes it into the run's settings file): the file tools stay in the clone.
//   path-guard.js <clone dir> [<read-allow pattern> ...] [--deny <folder> ...]
// Writes (Edit, Write, MultiEdit, NotebookEdit): only inside the clone. Reads (Read, Glob, Grep, LS, NotebookRead): the clone plus the
// read-allow patterns of config.json (`//abs/dir/**` = the folder and all below it, `//abs/file` = that file; permission-rule spelling).
// Paths are resolved with realpath (the deepest part that exists), so `../` or a symlink cannot leave the clone. No path = the cwd = fine.
// Exit 0 = allowed; exit 2 + a line on stderr = refused (Claude Code shows the line to the model). Any error inside refuses too (fail closed).
'use strict';
const fs = require('fs');
const path = require('path');

const WRITE = ['Edit', 'Write', 'MultiEdit', 'NotebookEdit'];
const READ = ['Read', 'Glob', 'Grep', 'LS', 'NotebookRead'];

// realpath of the deepest existing part, plus the rest (a new file in a new folder still resolves through symlinks above it).
function real(p) {
  let cur = path.resolve(p); const rest = [];
  for (;;) {
    try { return path.join(fs.realpathSync(cur), ...rest); } catch (e) { /* not there yet */ }
    const up = path.dirname(cur); if (up === cur) return path.resolve(p);
    rest.unshift(path.basename(cur)); cur = up;
  }
}
const inside = (p, dir) => p === dir || p.startsWith(dir.endsWith(path.sep) ? dir : dir + path.sep);

// A read-allow pattern -> { dir } or { file }. `//x` is an absolute path in permission rules; `~/` is home.
function rule(pat) {
  let p = String(pat).replace(/^\/\//, '/').replace(/^~(?=\/|$)/, require('os').homedir());
  if (/\/\*\*$/.test(p)) return { dir: real(p.slice(0, -3)) };
  if (/[*?[]/.test(p)) return { dir: real(path.dirname(p.slice(0, p.search(/[*?[]/)) + 'x')) }; // other globs: their fixed folder
  return { file: real(p) };
}

// The paths a tool call names (relative to the session's cwd). Glob's pattern counts when it is absolute (`/etc/**`).
function pathsOf(tool, input, cwd) {
  const i = input || {}, out = [];
  for (const k of ['file_path', 'notebook_path', 'path']) if (typeof i[k] === 'string' && i[k]) out.push(i[k]);
  if (tool === 'Glob' && typeof i.pattern === 'string' && i.pattern) {
    // the fixed part of the pattern before its first wildcard: `/etc/**` -> /etc, `../../**` -> ../.., `src/*.js` -> src
    const g = i.pattern.replace(/^~(?=\/|$)/, require('os').homedir()), k = g.search(/[*?[{]/);
    const fixed = k < 0 ? g : path.dirname(g.slice(0, k) + 'x');
    out.push(path.isAbsolute(fixed) ? fixed : path.join(i.path || '.', fixed));
  }
  if (!out.length) out.push(cwd);
  return out.map((p) => real(path.resolve(cwd, String(p).replace(/^~(?=\/|$)/, require('os').homedir()))));
}

// -> null (allowed) or the reason it is refused.
// TX-14: `deny` = folders that are refused for every tool (another business's folders, this business's runner home), even when readAllow or the clone would allow them.
function check({ tool, input, cwd, clone, readAllow = [], deny = [] }) {
  const dir = real(clone), write = WRITE.includes(tool), denied = deny.filter(Boolean).map((d) => real(d));
  if (!write && !READ.includes(tool)) return null;
  const rules = write ? [] : readAllow.map(rule);
  for (const p of pathsOf(tool, input, cwd || dir)) {
    if (denied.some((d) => inside(p, d))) return `Board run: ${tool} refused, ${p} belongs to another business or to the runner itself. Not available to this run.`;
    if (inside(p, dir)) continue;
    if (rules.some((r) => (r.dir ? inside(p, r.dir) : p === r.file))) continue;
    return write ? `Board run: ${tool} refused, ${p} is outside this run's clone (${dir}). Write only inside the clone.`
      : `Board run: ${tool} refused, ${p} is outside this run's clone and the allowed read folders. Work only in the clone.`;
  }
  return null;
}

module.exports = { check, real, rule };
if (require.main === module) {
  const [clone, ...rest] = process.argv.slice(2), cut = rest.indexOf('--deny'), readAllow = cut < 0 ? rest : rest.slice(0, cut), deny = cut < 0 ? [] : rest.slice(cut + 1);
  let data = '';
  process.stdin.on('data', (d) => { data += d; });
  process.stdin.on('end', () => {
    try {
      if (!clone) throw new Error('no clone folder given');
      const j = JSON.parse(data || '{}'), why = check({ tool: j.tool_name, input: j.tool_input, cwd: j.cwd, clone, readAllow, deny });
      if (why) { process.stderr.write(why + '\n'); process.exit(2); }
      process.exit(0);
    } catch (e) { process.stderr.write('Board run: path guard refused the call (' + e.message + ').\n'); process.exit(2); }
  });
}
