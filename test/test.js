#!/usr/bin/env node
// Public test suite. No network, no API key, no model call: the engine runs against test/fixtures/fake-anthropic.js.
//   node test/test.js            (macOS: the sandbox tests use /usr/bin/sandbox-exec)
// Every test has a time limit (TEST_LIMIT_MS, default 120 s) so one hanging test cannot hang the suite. TEST_ONLY=<regex> runs a subset.
// The R1 tests (process groups, watchdog, Stop, max_tokens, per-run sandbox) are in test/r1.test.js.
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('assert');
const { spawnSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const ENGINE = path.join(ROOT, 'src', 'api-mode.js');
const FAKE = path.join(__dirname, 'fixtures', 'fake-anthropic.js');
const LIMIT = Number(process.env.TEST_LIMIT_MS) || 120000;
const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'arr-test-')));

// A throwaway git repository the engine works in.
function repo(name) {
  const d = path.join(tmp, name); fs.mkdirSync(d);
  spawnSync('/usr/bin/git', ['init', '-q', d]);
  fs.writeFileSync(path.join(d, 'README.md'), 'test repo\n');
  spawnSync('/usr/bin/git', ['-C', d, 'add', '-A']);
  spawnSync('/usr/bin/git', ['-C', d, '-c', 'user.email=t@example.test', '-c', 'user.name=t', 'commit', '-qm', 'init'], { encoding: 'utf8' });
  return d;
}

// Run the engine once; returns its stream-json lines.
function engine(cwd, env, extra = []) {
  const log = path.join(tmp, `api-${Date.now()}-${Math.random()}.log`);
  const ck = path.join(tmp, `ck-${Date.now()}-${Math.random()}.json`);
  const r = spawnSync(process.execPath, [ENGINE, '-p', 'Say done.', '--model', 'claude-sonnet-5-5', '--max-turns', '10', '--max-budget-usd', '1', '--session-id', 'test-session', '--checkpoint', ck, ...extra], {
    cwd, encoding: 'utf8', timeout: LIMIT,
    env: { PATH: process.env.PATH, HOME: process.env.HOME, BOARD_RUNNER_API_CLIENT: FAKE, FAKE_API_LOG: log, ANTHROPIC_API_KEY: 'sk-test-not-a-real-key-000000', ...env },
  });
  const lines = String(r.stdout || '').split('\n').filter(Boolean).map((l) => { try { return JSON.parse(l); } catch (e) { return { raw: l }; } });
  return { status: r.status, lines, result: lines.filter((l) => l.type === 'result').pop(), stdout: String(r.stdout || ''), ck };
}

const tests = {
  'prices: one million input tokens of Sonnet 5.5 cost $2': () => {
    const { weigh } = require('../src/prices');
    assert.strictEqual(weigh({ input_tokens: 1e6, output_tokens: 0 }, 'claude-sonnet-5-5').usd, 2);
  },
  'prices: cache reads cost the published cache-read price (Sonnet 5.5: $0.10 per million)': () => {
    const { weigh } = require('../src/prices');
    assert.strictEqual(+weigh({ cache_read_input_tokens: 1e6 }, 'claude-sonnet-5-5').usd.toFixed(6), 0.1);
  },
  'errors: API errors are sorted by class (auth, rate, server, timeout)': () => {
    const { apiError } = require('../src/errors');
    assert.strictEqual(apiError(Object.assign(new Error('401'), { status: 401 })).kind, 'auth');
    assert.strictEqual(apiError(Object.assign(new Error('429'), { status: 429 })).kind, 'rate');
    assert.strictEqual(apiError(Object.assign(new Error('503'), { status: 503 })).kind, 'server');
  },
  'keys: redact replaces every secret, never short strings': () => {
    const { redact } = require('../src/keys');
    assert.strictEqual(redact('a sk-12345678 b sk-12345678', ['sk-12345678']), 'a [redacted] b [redacted]');
    assert.strictEqual(redact('abc', ['ab']), 'abc');
  },
  'path-guard: a write outside the working folder is refused': () => {
    const d = repo('guard');
    const r = spawnSync(process.execPath, [path.join(ROOT, 'src', 'path-guard.js'), d], { input: JSON.stringify({ tool_name: 'Write', tool_input: { file_path: '/etc/x' } }), encoding: 'utf8' });
    assert.strictEqual(r.status, 2, 'refused with exit 2');
    const ok = spawnSync(process.execPath, [path.join(ROOT, 'src', 'path-guard.js'), d], { input: JSON.stringify({ tool_name: 'Write', tool_input: { file_path: path.join(d, 'a.txt') } }), encoding: 'utf8' });
    assert.strictEqual(ok.status, 0, 'inside is allowed');
  },
  'engine: a run that the model finishes ends with result success': () => {
    const r = engine(repo('done'), { FAKE_API_MODE: 'done' });
    assert.ok(r.result && r.result.subtype === 'success', JSON.stringify(r.result));
  },
  'engine: an API error ends the run as an error with a plain reason, and the checkpoint is written': () => {
    const r = engine(repo('err'), { FAKE_API_MODE: 'err500' });
    assert.ok(r.result && r.result.subtype === 'error_api_server', JSON.stringify(r.result));
    assert.ok(fs.existsSync(r.ck), 'checkpoint kept');
  },
  'engine: the API key never reaches stdout or the checkpoint': () => {
    const r = engine(repo('leak'), { FAKE_API_MODE: 'leak' });
    assert.ok(!r.stdout.includes('sk-test-not-a-real-key-000000'), 'stdout scrubbed');
    assert.ok(!fs.readFileSync(r.ck, 'utf8').includes('sk-test-not-a-real-key-000000'), 'checkpoint scrubbed');
  },
  'engine: a key that appears in a command never reaches the progress file': () => {
    const KEY = 'sk-test-not-a-real-key-000000', d = repo('leak-progress'), prog = path.join(tmp, 'leak.progress');
    const code = `const A = require(${JSON.stringify(ENGINE)});
      A.sandboxed('true', 5000, 'bash: echo ${KEY}').then(() => { A.endOfRun(); console.log(require('fs').readFileSync(${JSON.stringify(prog)}, 'utf8')); });`;
    const r = spawnSync(process.execPath, ['-e', code, 'engine', '--progress', prog], { cwd: d, encoding: 'utf8', timeout: 30000, env: { PATH: process.env.PATH, HOME: process.env.HOME, ANTHROPIC_API_KEY: KEY } });
    assert.ok(/bash: echo/.test(r.stdout), 'the step was recorded: ' + r.stdout + r.stderr);
    assert.ok(!r.stdout.includes(KEY), 'progress file scrubbed: ' + r.stdout);
  },
  'engine: an approval request blocks the run (no silent go-ahead)': () => {
    const r = engine(repo('approval'), {});
    assert.ok(r.result && /blocked/i.test(String(r.result.result)), JSON.stringify(r.result));
  },
  'engine: the budget guard stops a run that would pass its budget': () => {
    const r = engine(repo('budget'), { FAKE_API_MODE: 'loop', FAKE_API_USAGE: '{"input_tokens":200000,"output_tokens":20000}' }, ['--max-budget-usd', '0.5']);
    assert.ok(r.result && r.result.subtype === 'error_max_budget_usd', JSON.stringify(r.result));
  },
  'sandbox (macOS): a command cannot read outside its folder or reach the network': () => {
    if (process.platform !== 'darwin') return 'skipped: not macOS';
    const { sandboxProfile } = require('../src/api-mode');
    const d = repo('sbx'), t = fs.mkdtempSync(path.join(tmp, 'sbx-tmp-'));
    const prof = sandboxProfile({ clone: d, tmp: t, nodeRoot: path.dirname(path.dirname(process.execPath)), deny: [os.homedir()] });
    const run = (cmd) => spawnSync('/usr/bin/sandbox-exec', ['-p', prof, '/bin/sh', '-c', cmd], { cwd: d, encoding: 'utf8', timeout: 20000 });
    assert.strictEqual(run('cat README.md').status, 0, 'own folder readable');
    assert.notStrictEqual(run(`ls ${JSON.stringify(os.homedir())}/Documents`).status, 0, 'home closed');
    assert.notStrictEqual(run('/usr/bin/curl -s -m 5 https://example.com').status, 0, 'no network');
  },
};

const ctx = {
  T: tmp,
  ok: (v, msg) => assert.ok(v, msg),
  eq: (a, b, msg) => assert.deepStrictEqual(a, b, msg),
  sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
};
Object.assign(tests, require('./r1.test.js')(ctx));

(async () => {
  let pass = 0, fail = 0;
  const only = process.env.TEST_ONLY ? new RegExp(process.env.TEST_ONLY) : null;
  for (const [name, fn] of Object.entries(tests)) {
    if (only && !only.test(name)) continue;
    const t0 = Date.now();
    try {
      const note = await Promise.race([Promise.resolve().then(fn), new Promise((_, no) => setTimeout(() => no(new Error(`time limit ${LIMIT} ms`)), LIMIT).unref())]);
      pass++; console.log(`PASS  ${name}  (${((Date.now() - t0) / 1000).toFixed(1)} s)${typeof note === 'string' ? '  ' + note : ''}`);
    } catch (e) { fail++; console.log(`FAIL  ${name}  (${((Date.now() - t0) / 1000).toFixed(1)} s)\n      ${String(e.message).slice(0, 400)}`); }
  }
  fs.rmSync(tmp, { recursive: true, force: true });
  console.log(`${pass} passed, ${fail} failed.`);
  setTimeout(() => process.exit(fail ? 1 : 0), 100).unref(); process.exitCode = fail ? 1 : 0;
})();
