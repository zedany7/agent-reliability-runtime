#!/usr/bin/env node
// executionMode "claude-api": one board run on the Anthropic API instead of `claude -p`. Started by runner.js supervise in place of claude, with
// the same flags (-p <brief> --model --max-turns --max-budget-usd --session-id) plus --checkpoint <file> --max-iterations <n>, and it prints the same
// stream-json lines on stdout (assistant messages with usage + tool_use, `system/progress` lines, a final `result`), so progress, Stop (SIGINT),
// budget, RESULT line and the card comment stay the runner's own.
//
// Phase 2, the loop: one ITERATION = Claude works (tool calls) until it stops, then THIS script runs the tests (env BOARD_RUNNER_TEST_CMD, in the
// sandbox). Pass -> commit what is left, done. Fail -> the output goes back to Claude to analyse and fix -> next iteration. It ends at: tests pass,
// the iteration limit (default 8), the budget / max turns, an approval request (-> blocked), an API error (-> failed), or Stop. One process, one
// conversation: no other agents, no parallel work.
// Checkpoint: the conversation + counters are saved after every consistent step (atomic write); a new Run of the same card resumes it (runner.js start).
// Cost: prompt caching (cache_control on system, tools, last message); cache read/write tokens are counted apart and priced by prices.weigh. A tool output is cut to 20k chars.
// Tools: read_file, write_file, list_dir, bash (macOS sandbox: no network, writes only in the clone + temp), run_tests, request_approval.
// Safety: paths by path-guard (clone only); secret-looking files refused; destructive / publishing / network commands refused with «ask approval».
// Approvals are durable (ZB-1): a request_approval is saved in the checkpoint as approval {status: pending|approved|denied, reason}. The checkpoint lives outside the
// clone, so only the owner can decide: `api-mode.js record <checkpoint> approve|deny` (runner.js approve <project> <key> [--deny] calls it). A resumed run that is not
// approved stays blocked (no model call); an approved one gets the decision as a message in the conversation, once, and goes on without asking again.
// TX-14: the key comes in the environment from runner.js supervise (Keychain), is kept in memory and removed from the environment; it is scrubbed from stdout and the checkpoint, and the bash tool gets a clean environment.
// BOARD_RUNNER_DENY_READ (JSON list) = folders of other businesses and the own home: refused for the file tools, the sandbox and bash. --ledger-dir <home> --ledger-card <id> --max-usd-day <usd>: the daily ledger and the
// pre-call guard (budget.js): no call whose worst-case cost passes the card or the day budget left.
// R1: every bash / test command runs through procs.js in its own process group: a timeout or a Stop kills the whole group, the tool returns at
// the shell's exit (+2 s for the output) even when processes it started keep the pipes open, leftovers of the group are killed before it returns,
// and descendants that left the group (setsid) are found by their working folder and killed. Every group is recorded in --pgids <file> (the
// watchdog and the supervisor reap it). --progress <file>: the time, step and deadline of every API call and tool (watchdog.js reads it). Each run gets
// its own temp folder (HOME and TMPDIR of the commands), removed at the end; the sandbox denies the rest of the user temp area and /private/tmp.
// Stop (SIGINT / SIGTERM) aborts the API call or the command in flight, saves the checkpoint and ends. A reply cut at max_tokens is never taken
// for the end of the work: the model is asked to continue (3 cuts in a row = blocked).
// Test hook: BOARD_RUNNER_API_CLIENT = a module exporting a stand-in for the Anthropic client.
// Env: ANTHROPIC_API_KEY (else BOARD_RUNNER_API_ENV = a .env file with that line), BOARD_RUNNER_API_MODEL, BOARD_RUNNER_API_MAX_TOKENS, BOARD_RUNNER_READ_ALLOW.
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const guard = require('./path-guard');
const budget = require('./budget');
const errors = require('./errors');
const procs = require('./procs');
// TX-15 §8: the tool calls the guards refused in this start (shown on the card by runner.js finish).
const refusals = [];

const argv = process.argv.slice(2), flag = (n, d) => { const i = argv.indexOf(n); return i < 0 ? d : argv[i + 1]; };
const CLONE = fs.realpathSync(process.cwd());
const readAllow = (process.env.BOARD_RUNNER_READ_ALLOW ? JSON.parse(process.env.BOARD_RUNNER_READ_ALLOW) : []);
// TX-14: folders this run may never read (other businesses, its own home with the checkpoint and ledger), set by runner.js.
const denyRead = (process.env.BOARD_RUNNER_DENY_READ ? JSON.parse(process.env.BOARD_RUNNER_DENY_READ) : []);
// TX-14: the API key arrives in the environment only. The bash tool never gets it (sandboxEnv), and it is scrubbed from everything written (stdout, checkpoint).
let API_KEY = process.env.ANTHROPIC_API_KEY || '';
delete process.env.ANTHROPIC_API_KEY;
const scrub = (text) => (API_KEY.length >= 8 ? String(text).split(API_KEY).join('[redacted]') : String(text));
const TEST_CMD = process.env.BOARD_RUNNER_TEST_CMD || '';
// R1: the run's process groups and progress file; the per-request API timeout (the SDK retries twice: the progress deadline covers all three).
const runGroups = procs.groups(flag('--pgids', '') || null), PROGRESS = flag('--progress', '');
const API_CALL_MS = Number(process.env.BOARD_RUNNER_API_CALL_MS) || 480000, BASH_MS = Number(process.env.BOARD_RUNNER_BASH_MS) || 120000, TEST_MS = Number(process.env.BOARD_RUNNER_TEST_MS) || 300000;
const KILL_AFTER_MS = 2000, GRACE_MS = 2000;
const mark = (step, deadline) => { try { procs.mark(PROGRESS, scrub(step), deadline); } catch (e) { /* progress is best effort */ } }; // scrubbed like stdout and the checkpoint
let RUN_TMP = null; // created at the first command, removed at the end of the run
const runTmp = () => { if (!RUN_TMP) RUN_TMP = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'br-run-'))); return RUN_TMP; };
const endOfRun = () => { try { runGroups.reap(); } catch (e) { /* best effort */ } if (RUN_TMP) { try { fs.rmSync(RUN_TMP, { recursive: true, force: true }); } catch (e) { /* left */ } RUN_TMP = null; } };
let inFlight = null; // the AbortController of the API call or command running now (Stop aborts it)

const SYSTEM = [
  'You are a builder running unattended inside an isolated git clone, started from a task board. Nobody can answer questions during the run.',
  'Tools: read_file, write_file, list_dir, bash (sandboxed: no network, writes only in the clone), request_approval' + (TEST_CMD ? ', run_tests.' : '.'),
  TEST_CMD ? 'Work on the task, then stop calling tools. The runner then runs the project tests itself and, if they fail, sends you the output: analyse the errors and fix them. You may call run_tests yourself while working.' : 'Work on the task, check it with bash, commit, then stop.',
  'Never read or print secrets (.env files, keys, tokens). Never deploy, publish, push, or touch real data or live systems. Anything destructive (deleting files, rewriting history), high-risk or outside the task: call request_approval with the reason and stop; do not work around a refusal.',
  'Commit your work with git in the clone. End with a short report: what changed, how it was checked, what is not verified.',
].join('\n');

const TOOLS = [
  { name: 'read_file', description: 'Read a text file (path relative to the clone).', input_schema: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] } },
  { name: 'write_file', description: 'Create or overwrite a text file (path relative to the clone).', input_schema: { type: 'object', properties: { path: { type: 'string' }, content: { type: 'string' } }, required: ['path', 'content'] } },
  { name: 'list_dir', description: 'List a folder (relative to the clone, "." = the clone).', input_schema: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] } },
  { name: 'bash', description: 'Run a shell command in the clone. No network; writes only inside the clone. For git add/commit and checks. Destructive or publishing commands are refused: use request_approval.', input_schema: { type: 'object', properties: { command: { type: 'string' } }, required: ['command'] } },
  { name: 'request_approval', description: 'Ask the owner to approve something destructive, high-risk or outside the task. Ends the run as blocked until the owner decides.', input_schema: { type: 'object', properties: { reason: { type: 'string' } }, required: ['reason'] } },
  ...(TEST_CMD ? [{ name: 'run_tests', description: 'Run the project tests now and get the result.', input_schema: { type: 'object', properties: {} } }] : []),
];

// Commands that need the owner's approval (destructive, publishing, network, secrets). A refusal is a tool result: the model is told to ask.
const RISKY = [
  [/\brm\b|\brmdir\b|\bunlink\b|\bshred\b/, 'deletes files'], [/\bgit\s+(push|reset\s+--hard|clean|branch\s+-D|checkout\s+--|restore|rebase|filter|update-ref|remote)\b/, 'pushes or rewrites git history'],
  [/\b(sudo|su|chmod\s+-R|chown|mkfs|dd)\b/, 'system-level'], [/\b(curl|wget|ssh|scp|rsync|nc|ftp)\b/, 'network'],
  [/\b(heroku|vercel|firebase|gh|docker|kubectl|terraform|aws|gcloud)\b|npm\s+publish|\bdeploy/i, 'deploys or publishes'],
  [/\.env\b|\.pem\b|id_rsa|\bprintenv\b|(^|[;&|]\s*)env(\s|$)|keychain|credentials|\bsecrets?\b/i, 'touches secrets'],
  [/\b(drop\s+(table|database)|truncate)\b/i, 'destroys data'],
  [/(^|[;&|(\/`]\s*|-c\s+["']\s*)security(\s|$)/, 'touches secrets (the macOS security tool)'],
  [/(^|[;&|(\/`]\s*|-c\s+["']\s*)(ps|lsof|top|launchctl|sysctl|pgrep)(\s|$)|\/proc\//, 'reads process or system information'],
];
// Prompt caching: cache_control (ephemeral) on the system prompt, the tools (a breakpoint on the last tool covers all of them) and the last message.
// Built per request on a copy: the stored conversation (and the checkpoint) stay free of cache markers. 3 breakpoints of the 4 allowed.
const CACHE = { type: 'ephemeral' };
const cachedSystem = (text) => [{ type: 'text', text, cache_control: CACHE }];
const cachedTools = (tools) => tools.map((t, i) => (i === tools.length - 1 ? { ...t, cache_control: CACHE } : t));
function cachedMessages(messages) {
  if (!messages.length) return messages;
  const m = messages[messages.length - 1], blocks = typeof m.content === 'string' ? [{ type: 'text', text: m.content }] : m.content.slice();
  if (!blocks.length) return messages;
  blocks[blocks.length - 1] = { ...blocks[blocks.length - 1], cache_control: CACHE };
  return [...messages.slice(0, -1), { ...m, content: blocks }];
}
// One tool output is cut to MAX_TOOL_CHARS characters (the head is kept, the cut is said).
const MAX_TOOL_CHARS = 20000;
const clip = (s) => { s = String(s); return s.length > MAX_TOOL_CHARS ? s.slice(0, MAX_TOOL_CHARS) + `\n[output cut: ${s.length - MAX_TOOL_CHARS} more characters]` : s; };
// Token totals keep cache reads and cache writes apart from plain input (they are priced differently).
const addUsage = (total, u) => {
  total.input_tokens = (total.input_tokens || 0) + (u.input_tokens || 0);
  total.output_tokens = (total.output_tokens || 0) + (u.output_tokens || 0);
  total.cache_read_input_tokens = (total.cache_read_input_tokens || 0) + (u.cache_read_input_tokens || 0);
  total.cache_creation_input_tokens = (total.cache_creation_input_tokens || 0) + (u.cache_creation_input_tokens || 0);
  return total;
};
// ---- durable approval ----
const readCk = (f) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch (e) { return null; } };
const writeCk = (f, ck) => { const tmp = f + '.tmp'; fs.writeFileSync(tmp, JSON.stringify(ck)); fs.renameSync(tmp, f); };
// The owner's decision, written into the checkpoint file (atomic). -> { ok, message }
function recordDecision(file, decision) {
  if (!['approve', 'deny'].includes(decision)) return { ok: false, message: 'decision must be approve or deny' };
  const ck = readCk(file);
  if (!ck || !ck.approval) return { ok: false, message: 'no approval request in this checkpoint' };
  const want = decision === 'approve' ? 'approved' : 'denied';
  if (ck.approval.status === want) return { ok: true, message: `already ${want}` };
  if (ck.approval.status !== 'pending') return { ok: false, message: `the request is already ${ck.approval.status}` };
  ck.approval = { ...ck.approval, status: want, decidedAt: new Date().toISOString() };
  writeCk(file, ck); return { ok: true, message: `${want}: ${ck.approval.reason}` };
}
// What a resumed run does with the saved approval: { blocked: text | null, injected: bool }. An approved request is told to the model once (appended to the
// last user message, so the roles keep alternating); pending or denied keeps the run blocked.
function applyApproval(messages, approval) {
  if (!approval || approval.injected) return { blocked: null, injected: false };
  if (approval.status === 'approved') {
    const text = `The owner APPROVED your approval request ("${approval.reason}"). Go ahead with it and do not ask for this again.`, m = messages[messages.length - 1];
    if (m && m.role === 'user') m.content = [...(typeof m.content === 'string' ? [{ type: 'text', text: m.content }] : m.content), { type: 'text', text }];
    else messages.push({ role: 'user', content: text });
    approval.injected = true; return { blocked: null, injected: true };
  }
  return { blocked: `approval required: ${approval.reason}${approval.status === 'denied' ? ' (the owner denied it)' : ' (the owner has not decided yet)'}`, injected: false };
}
const risky = (cmd) => {
  for (const [re, why] of RISKY) if (re.test(cmd)) return why;
  const flat = (x) => String(x).replace(/\/private(?=\/(var|tmp|etc)\b)/g, ''); // /var and /private/var are the same folder
  for (const d of denyRead) if (d && flat(cmd).includes(flat(d))) return 'names a folder of another business or the runner\'s own home';
  return null;
};
const SECRET_FILE = /(^|\/)(\.env[^/]*|[^/]*\.(pem|key|p12|pfx)|id_(rsa|ed25519)[^/]*|credentials[^/]*|secrets?\.[^/]*)$/i;

// The sandbox profile and the environment of a bash command (exported for the tests). denyRead comes last: the last matching rule wins.
const XCRUN = '#"^/private/var/folders/[^/]+/[^/]+/[^/]+/xcrun_db"';
function sandboxProfile({ clone, tmp, nodeRoot, deny }) {
  // R1: tmp is the run's own temp folder. The rest of the user temp area (/private/var/folders: other runs' temp folders and clones) and
  // /private/tmp are neither readable nor writable; only xcrun's cache file there stays usable (/usr/bin/git is an xcrun shim).
  return `(version 1)(allow default)(deny network*)(deny file-write* (require-not (require-any (subpath "${clone}") (subpath "${tmp}") (subpath "/dev") (regex ${XCRUN}))))`
    + `(deny file-read* (subpath "/Users") (subpath "/Volumes") (subpath "/private/var/folders") (subpath "/private/tmp") (subpath "/private/var/root") (subpath "/private/etc/ssh"))`
    + `(allow file-read* (subpath "${clone}") (subpath "${tmp}") (subpath "${nodeRoot}") (literal "/Users") (regex ${XCRUN}))(allow file-read-metadata)`
    + (deny || []).map((d) => `(deny file-read* (subpath "${d}"))`).join('')
    + '(deny process-info* (target others))';
}
// TX-14 / R1: the command gets a minimal environment built from an allow-list (never the runner's own: no keys, tokens, ANTHROPIC_*,
// BOARD_RUNNER_*), with HOME and TMPDIR in the run's own temp folder.
const ENV_KEEP = ['PATH', 'LANG', 'LC_ALL', 'LC_CTYPE', 'TERM', 'TZ', 'USER', 'LOGNAME', 'SHELL'];
function sandboxEnv(base, tmp) {
  const env = {}; for (const k of ENV_KEEP) if (base[k] !== undefined) env[k] = base[k];
  return { ...env, HOME: tmp, TMPDIR: tmp.endsWith('/') ? tmp : tmp + '/', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
}
// R1: one command in the sandbox, through procs.run (own process group, bounded wait, nothing left behind). -> the procs result + { status, note }
const STILL_RUNNING = 'processes this command started in the background were stopped when it returned (commands may not leave processes running)';
const ESCAPED = (n) => `${n} process${n > 1 ? 'es' : ''} that left the command's process group (setsid / detached) ${n > 1 ? 'were' : 'was'} found and killed`;
function sandboxed(command, ms = BASH_MS, step = 'bash') {
  const tmp = runTmp();
  // Milestone 0 (B): reads are denied for the whole user area (home, other volumes) except the clone, the run's temp and the node install; metadata (stat) stays allowed so paths resolve.
  const nodeRoot = fs.realpathSync(path.dirname(path.dirname(process.execPath)));
  const profile = sandboxProfile({ clone: CLONE, tmp, nodeRoot, deny: denyRead });
  const ac = new AbortController(); inFlight = ac;
  const deadline = Date.now() + ms + KILL_AFTER_MS + GRACE_MS + 15000;
  let lastMark = 0; mark(step, deadline);
  const onOutput = () => { const t = Date.now(); if (t - lastMark > 5000) { lastMark = t; mark(step + ' (output)', deadline); } };
  return procs.run(['/usr/bin/sandbox-exec', '-p', profile, '/bin/sh', '-c', command], { cwd: CLONE, env: sandboxEnv(process.env, tmp), ms, killAfterMs: KILL_AFTER_MS, graceMs: GRACE_MS, signal: ac.signal, onGroup: (g) => runGroups.add(g), onOutput, scanDirs: [CLONE, tmp] })
    .then((r) => {
      if (inFlight === ac) inFlight = null;
      mark(step + ' ended');
      const notes = [r.lingering ? STILL_RUNNING : '', r.escaped.length ? ESCAPED(r.escaped.length) : ''].filter(Boolean).join('; ');
      return { ...r, status: r.timedOut ? `killed after ${Math.round(ms / 1000)} s (timeout)` : r.cancelled ? 'stopped (the run was stopped)' : `exit ${r.code}`, note: notes };
    });
}
const noted = (r) => (r.note ? `\n${r.note}` : '');

async function runTool(name, input) {
  const map = { read_file: 'Read', write_file: 'Write', list_dir: 'LS' };
  if (map[name]) {
    const why = guard.check({ tool: map[name], input: { file_path: input.path }, cwd: CLONE, clone: CLONE, readAllow, deny: denyRead });
    if (why) return { error: why };
    if (SECRET_FILE.test(String(input.path))) return { error: `Refused: ${input.path} looks like a secret. Secrets need the owner's authorization: call request_approval if the task really needs it.` };
    const p = path.resolve(CLONE, input.path || '.');
    if (name === 'read_file') return { text: fs.readFileSync(p, 'utf8').slice(0, 60000) };
    if (name === 'list_dir') return { text: fs.readdirSync(p).join('\n') };
    fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, String(input.content)); return { text: `wrote ${input.content.length} chars to ${input.path}` };
  }
  if (name === 'bash') {
    const why = risky(String(input.command));
    if (why) return { error: `Refused (${why}): this needs the owner's approval. Call request_approval with the reason, or do it another way inside the task.` };
    const r = await sandboxed(String(input.command), BASH_MS, 'bash: ' + String(input.command).split('\n')[0].slice(0, 60)); return { text: `${r.status}${noted(r)}\n${r.out}` };
  }
  if (name === 'run_tests') { const r = await sandboxed(TEST_CMD, TEST_MS, 'run_tests'); return { text: `tests ${r.code === 0 && r.status.startsWith('exit') ? 'PASSED' : 'FAILED'} (${r.status})${noted(r)}\n${r.out}` }; }
  return { error: 'unknown tool ' + name };
}

const say = (o) => process.stdout.write(scrub(JSON.stringify({ session_id: flag('--session-id'), ...o })) + '\n');
const git = (...a) => spawnSync('/usr/bin/git', ['-C', CLONE, ...a], { encoding: 'utf8' });

async function main() {
  const model = process.env.BOARD_RUNNER_API_MODEL || flag('--model'), maxTurns = Number(flag('--max-turns', 40)), maxUsd = Number(flag('--max-budget-usd', 1)), maxTokens = Number(process.env.BOARD_RUNNER_API_MAX_TOKENS || 16000);
  const maxIter = Number(flag('--max-iterations', 8)), ckFile = flag('--checkpoint', ''), sid = flag('--session-id');
  // TX-14: the business's daily ledger (<ledger-dir>/usage-YYYY-MM-DD.json) and its daily budget; a pre-call guard stops a call that could pass the card or the day budget.
  const ledgerDir = flag('--ledger-dir', ''), ledgerCard = flag('--ledger-card', ''), maxDay = flag('--max-usd-day') ? Number(flag('--max-usd-day')) : Infinity;
  const today = () => budget.dayOf(process.env.BOARD_RUNNER_NOW ? new Date(Number(process.env.BOARD_RUNNER_NOW)) : new Date());
  const dayLeft = () => (ledgerDir && Number.isFinite(maxDay) ? maxDay - budget.read(ledgerDir, today()).usd : Infinity);
  if (process.env.BOARD_RUNNER_API_ENV && !API_KEY) { const m = fs.readFileSync(process.env.BOARD_RUNNER_API_ENV, 'utf8').match(/^ANTHROPIC_API_KEY=(.+)$/m); if (m) API_KEY = m[1].trim(); } // manual e2e only; runner.js never sets BOARD_RUNNER_API_ENV
  const lib = require('./prices');

  // State: fresh, or resumed from the checkpoint of this session.
  let messages = [{ role: 'user', content: flag('-p') }], starts = 0, total = { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 }, usd = 0, turns = 0, iteration = 0, resumed = false, approval = null;
  try {
    const ck = ckFile && JSON.parse(fs.readFileSync(ckFile, 'utf8'));
    if (ck && ck.sessionId === sid && ck.status !== 'final' && Array.isArray(ck.messages) && ck.messages.length) { ({ messages, total, usd, turns, iteration } = ck); starts = Number(ck.starts) || 1; approval = ck.approval || null; resumed = true; addUsage(total, {}); }
  } catch (e) { /* no checkpoint: fresh */ }
  // ZB-1: the budget and the turn cap are CUMULATIVE over all starts of the card: usd and turns come from the checkpoint and go on; usd0/turns0 only tell this start's share.
  starts++; const usd0 = usd, turns0 = turns;
  const budgetLeft = () => (turns >= maxTurns ? 'turns' : usd >= maxUsd ? 'usd' : null);
  const capText = (why) => (why === 'turns' ? `max turns (${maxTurns}) already used: ${turns} turns over ${starts} start${starts > 1 ? 's' : ''}` : `budget already used: $${usd.toFixed(4)} of $${maxUsd} over ${starts} start${starts > 1 ? 's' : ''} (turns ${turns}/${maxTurns})`);
  const save = (status) => {
    if (!ckFile) return;
    const tmp = ckFile + '.tmp'; fs.writeFileSync(tmp, scrub(JSON.stringify({ sessionId: sid, status, model, starts, iteration, turns, approval, usd: +usd.toFixed(4), total, messages, updatedAt: new Date().toISOString() })));
    fs.renameSync(tmp, ckFile);
  };
  let stop = false, last = '', guarded = false, cuts = 0;
  // R1: Stop works during a step: the API call or the command in flight is aborted (its process group killed), then the loop ends the run.
  const onStop = () => { stop = true; if (inFlight) inFlight.abort(); };
  process.on('SIGINT', onStop); process.on('SIGTERM', onStop);
  const progress = (text) => say({ type: 'system', subtype: 'progress', text });
  const done = (subtype, text, status) => {
    save(status || (subtype === 'success' ? 'final' : 'interrupted'));
    endOfRun(); mark(`ended: ${subtype}`);
    say({ type: 'result', subtype, is_error: subtype !== 'success', total_cost_usd: +usd.toFixed(4), num_turns: turns, iterations: iteration, resumed, starts, guard: guarded, cumulative: true, start_cost_usd: +(usd - usd0).toFixed(4), start_turns: turns - turns0, max_turns: maxTurns, max_budget_usd: maxUsd, usage: total, model, refusals: refusals.slice(0, 20), result: text });
    process.exit(subtype === 'success' ? 0 : 1);
  };
  const finalText = (verdict) => `${last.replace(/^[\s*`>_-]*RESULT:.*$/gim, '').trim()}\n\n${verdict}`.trim();
  mark('starting');
  say({ type: 'system', subtype: 'init', model, mcp_servers: [], tools: TOOLS.map((t) => t.name) });
  if (resumed) progress(`resumed from checkpoint (start ${starts}): iteration ${iteration}/${maxIter}, ${turns}/${maxTurns} turns, $${usd.toFixed(4)}/$${maxUsd} used so far`);

  if (resumed) { // the saved approval decides before any model call
    const a = applyApproval(messages, approval);
    if (a.blocked) return done('success', finalText(`RESULT: blocked: ${a.blocked}`).slice(0, 2000), 'interrupted');
    if (a.injected) { progress('the owner approved the request: told to the model, no new request'); save('running'); }
  }
  // The cumulative budget or turn cap is already used and the next step needs the model: end here, before the client (and any API key) is touched.
  if (messages[messages.length - 1].role !== 'assistant' && budgetLeft()) return done(budgetLeft() === 'turns' ? 'error_max_turns' : 'error_max_budget_usd', capText(budgetLeft()));
  let client;
  if (process.env.BOARD_RUNNER_API_CLIENT) { const C = require(process.env.BOARD_RUNNER_API_CLIENT); client = new (C.default || C)({ apiKey: API_KEY }); }
  else {
    if (!API_KEY) { endOfRun(); say({ type: 'result', subtype: 'error_no_api_key', is_error: true, result: 'no API key given to the run (ANTHROPIC_API_KEY): not started, no other engine tried' }); process.exit(1); }
    const Anthropic = require('@anthropic-ai/sdk'); client = new (Anthropic.default || Anthropic)({ apiKey: API_KEY });
  }

  for (;;) {
    if (stop) return done('error_during_execution', 'interrupted');
    const lastMsg = messages[messages.length - 1];

    // Claude has stopped calling tools: the tests decide (no test command: it is done).
    if (lastMsg.role === 'assistant') {
      if (!TEST_CMD) return finishOk();
      iteration++;
      progress(`iteration ${iteration}/${maxIter}: running the tests`);
      const r = await sandboxed(TEST_CMD, TEST_MS, `tests (iteration ${iteration})`);
      if (stop) return done('error_during_execution', 'interrupted');
      if (r.code === 0 && r.status.startsWith('exit')) { progress(`iteration ${iteration}/${maxIter}: tests passed`); return finishOk(); }
      if (iteration >= maxIter) return done('success', finalText(`RESULT: blocked: iteration limit (${maxIter}) reached and the tests still fail`));
      progress(`iteration ${iteration}/${maxIter}: tests failed, Claude is fixing`);
      messages.push({ role: 'user', content: `The runner ran the tests (iteration ${iteration} of ${maxIter}): FAILED (${r.status}).${noted(r)}\n\n${clip(r.out)}\n\nAnalyse the errors, fix the cause in the code, and stop when you think the tests pass.` });
      save('running'); continue;
    }

    if (budgetLeft()) return done(budgetLeft() === 'turns' ? 'error_max_turns' : 'error_max_budget_usd', last ? `${last}\n\n${capText(budgetLeft())}` : capText(budgetLeft()));
    { // pre-call guard: the most this call could cost, against what is left of the card and of the day
      const g = budget.guard({ model, requestChars: JSON.stringify({ system: SYSTEM, tools: TOOLS, messages }).length, maxTokens, cardLeft: maxUsd - usd, dayLeft: dayLeft() });
      if (g) { guarded = true; return done(g.kind === 'day' ? 'error_max_daily_budget_usd' : 'error_max_budget_usd', last ? `${last}\n\n${g.text}` : g.text); }
    }
    let r;
    // R1: the call can be aborted by Stop; its deadline (the per-request timeout times the SDK's three attempts) is in the progress file for the watchdog
    const ac = new AbortController(); inFlight = ac; mark(`API call ${turns + 1}`, Date.now() + 3 * API_CALL_MS + Math.min(60000, API_CALL_MS));
    try { r = await client.messages.create({ model, max_tokens: maxTokens, system: cachedSystem(SYSTEM), tools: cachedTools(TOOLS), messages: cachedMessages(messages) }, { signal: ac.signal, timeout: API_CALL_MS }); }
    catch (e) { if (stop) return done('error_during_execution', 'interrupted'); const x = errors.apiError(e); return done(x.subtype, x.text); } // TX-15: classed (401 / 429 / 5xx / timeout), never another engine
    finally { if (inFlight === ac) inFlight = null; }
    turns++; mark(`API call ${turns} answered`);
    const u = r.usage || {}; addUsage(total, u);
    const callUsd = lib.weigh(u, model).usd; usd += callUsd; // lib.weigh prices cache fields: write 1.25x (5 min), read 0.1x of the input price
    if (ledgerDir) budget.record(ledgerDir, today(), { card: ledgerCard, usd: callUsd, usage: u });
    say({ type: 'assistant', message: { id: r.id, model, usage: u, content: r.content } });
    messages.push({ role: 'assistant', content: r.content });
    last = r.content.filter((c) => c.type === 'text').map((c) => c.text).join('\n') || last;
    const uses = r.content.filter((c) => c.type === 'tool_use');
    // R1: a reply cut at max_tokens is never the end of the work. Text only: the model is asked to continue; 3 cuts in a row = blocked.
    if (r.stop_reason === 'max_tokens') cuts++; else cuts = 0;
    if (cuts >= 3) { save('running'); return done('success', finalText(`RESULT: blocked: the model's replies were cut at the token limit (max_tokens ${maxTokens}) ${cuts} times in a row`), 'interrupted'); }
    if (r.stop_reason === 'refusal') { save('running'); return done('success', finalText('RESULT: blocked: the model refused to go on (stop_reason refusal)'), 'interrupted'); }
    if (!uses.length && r.stop_reason === 'max_tokens') {
      messages.push({ role: 'user', content: 'Your last reply was cut off at the token limit (max_tokens): it is not finished. Continue exactly where you stopped, in shorter steps.' });
      save('running'); continue;
    }
    if (!uses.length) { save('running'); continue; } // no tool call -> the test phase above
    if (r.stop_reason === 'max_tokens') { // the reply was cut inside a tool call: answer every call so the history stays valid, and let Claude retry smaller
      messages.push({ role: 'user', content: uses.map((c) => ({ type: 'tool_result', tool_use_id: c.id, is_error: true, content: 'Not run: your reply was cut off at the token limit. Retry with smaller steps (shorter files).' })) });
      save('running'); continue;
    }
    const ask = uses.find((c) => c.name === 'request_approval');
    if (ask) { approval = { status: 'pending', reason: String((ask.input || {}).reason || 'no reason given').slice(0, 500), askedAt: new Date().toISOString() }; // a consistent history: every tool_use answered, then the run ends blocked
      messages.push({ role: 'user', content: uses.map((c) => ({ type: 'tool_result', tool_use_id: c.id, content: c.name === 'request_approval' ? 'Recorded. The run stops until the owner decides.' : 'Not run: the run is waiting for approval.' })) });
      return done('success', finalText(`RESULT: blocked: approval required: ${String((ask.input || {}).reason || 'no reason given').slice(0, 160)}`), 'interrupted');
    }
    const results = [];
    for (const c of uses) {
      // TX-15: a tool that throws (a missing file, a folder read as a file) is a tool error for the model, not the end of the run
      if (stop) { results.push({ type: 'tool_result', tool_use_id: c.id, is_error: true, content: 'Not run: the run was stopped.' }); continue; }
      let o; try { o = await runTool(c.name, c.input || {}); } catch (e) { o = { error: `Error: ${String(e.message || e).slice(0, 300)}` }; }
      if (o.error && /refused/i.test(o.error)) refusals.push(`${c.name} ${JSON.stringify(c.input || {}).slice(0, 80)}: ${o.error.slice(0, 80)}`);
      results.push({ type: 'tool_result', tool_use_id: c.id, content: clip(o.error || o.text), ...(o.error ? { is_error: true } : {}) });
    }
    messages.push({ role: 'user', content: results });
    save('running');
  }

  function finishOk() {
    // whatever is left uncommitted goes into one commit (the run is commit-only)
    if (git('status', '--porcelain').stdout.trim()) { git('add', '-A'); git('-c', 'user.email=board-runner@localhost', '-c', 'user.name=Board runner', 'commit', '-qm', 'Board run: leftover changes'); }
    return done('success', /RESULT:\s*blocked/i.test(last) ? last : finalText('RESULT: done'));
  }
}
module.exports = { sandboxed, runGroups, endOfRun, STILL_RUNNING, ENV_KEEP, sandboxProfile, sandboxEnv, recordDecision, applyApproval, risky, SECRET_FILE, cachedSystem, cachedTools, cachedMessages, clip, addUsage, MAX_TOOL_CHARS };
if (require.main === module && argv[0] === 'record') { const r = recordDecision(argv[1], argv[2]); console.log(r.message); process.exit(r.ok ? 0 : 1); }
else if (require.main === module) main().catch((e) => { endOfRun(); say({ type: 'result', subtype: 'error_during_execution', is_error: true, result: String(e.stack || e).slice(0, 500) }); process.exit(1); });
