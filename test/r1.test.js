// R1 tests: runner stability. The 7 process scenarios (procs.js), the independent watchdog (unit, and as a separate process), the
// sandbox per run (another run's folder, /private/tmp, the temp root, the environment, the network), Stop during a step, max_tokens cuts.
// No network, no real API, nothing live. Every test checks that no process it started is left. Each test has its own time limit in test.js.
'use strict';
const fs = require('fs'), os = require('os'), path = require('path'), net = require('net'), { spawn, spawnSync } = require('child_process');

module.exports = function tests(ctx) {
  const { ok, eq, sleep } = ctx;
  const procs = require('../src/procs'), watchdog = require('../src/watchdog');
  const API = path.join(__dirname, '..', 'src', 'api-mode.js'), FAKE = path.join(__dirname, 'fixtures', 'fake-anthropic.js'), WD = path.join(__dirname, '..', 'src', 'watchdog.js');
  const R1 = fs.realpathSync(fs.mkdtempSync(path.join(ctx.T, 'r1-')));
  const dir = (n) => { const d = path.join(R1, n); fs.mkdirSync(d, { recursive: true }); return d; };
  // processes whose working folder is under d (lsof): must be none after a test
  const leftovers = (d) => (procs.cwdProcesses([d]) || []);
  const noLeftovers = async (d, what) => { for (let i = 0; i < 20 && leftovers(d).length; i++) await sleep(100); eq(leftovers(d), [], `${what}: no process left in ${path.basename(d)}`); };
  const sh = (d, cmd, o = {}) => procs.run(['/bin/sh', '-c', cmd], { cwd: d, ms: 3000, graceMs: 500, killAfterMs: 800, scanDirs: [d], ...o });
  const NODE = JSON.stringify(process.execPath);
  const forever = `${NODE} -e "setInterval(()=>{},1000)"`;

  // one api-mode run with the stand-in client, in its own clone; returns { res, ck, calls }
  const apiRun = (name, more = {}, args = []) => {
    const d = dir(name), clone = path.join(d, 'clone'), ck = path.join(d, 'ck.json'), log = path.join(d, 'api.log');
    fs.mkdirSync(clone, { recursive: true });
    const env = { PATH: process.env.PATH, HOME: process.env.HOME, BOARD_RUNNER_API_CLIENT: FAKE, FAKE_API_LOG: log, ANTHROPIC_API_KEY: '', BOARD_RUNNER_API_ENV: '', BOARD_RUNNER_TEST_CMD: '', ...more };
    const argv = [API, '-p', 'task', '--model', 'claude-sonnet-5-5', '--session-id', 'r1-' + name, '--checkpoint', ck, '--max-budget-usd', '5', '--pgids', path.join(d, 'run.pgids'), '--progress', path.join(d, 'run.progress'), ...args];
    return { d, clone, ck, log, env, argv };
  };
  const resultOf = (stdout) => JSON.parse(String(stdout).trim().split('\n').filter((l) => l.includes('"type":"result"')).pop() || '{}');
  const calls = (log) => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).length : 0);

  return {
    'R1 process 1: a normal command completes: exit code, output, nothing left in its group': async () => {
      const d = dir('p1'), r = await sh(d, 'echo hi; echo err >&2; exit 3');
      eq([r.status, r.code, /hi/.test(r.out) && /err/.test(r.out), r.lingering, r.escaped, procs.groupAlive(r.pgid)], ['exit', 3, true, false, [], false], 'normal command');
      ok(r.seconds < 2, 'quick: ' + r.seconds);
      await noLeftovers(d, 'normal');
    },
    'R1 process 2: a child keeps stdout open after the parent exits: the command returns at the parent\'s exit + the grace, the child is killed': async () => {
      const d = dir('p2'), r = await sh(d, `${forever} & echo parent-done`);
      eq([r.status, r.code, r.lingering, /parent-done/.test(r.out), r.timedOut], ['exit', 0, true, true, false], 'returned with the parent');
      ok(r.seconds < 2.5, 'bounded by the grace, not the 3 s timeout: ' + r.seconds);
      eq(procs.groupAlive(r.pgid), false, 'the group is gone');
      await noLeftovers(d, 'child holding stdout');
    },
    'R1 process 3: a pipeline whose first stage never ends: timeout, the whole group killed, bounded wait': async () => {
      const d = dir('p3'), r = await sh(d, `${forever} | grep x | head -3`, { ms: 1500 });
      eq([r.status, r.timedOut, procs.groupAlive(r.pgid)], ['timeout', true, false], 'timed out, group gone');
      ok(r.seconds < 1.5 + 0.8 + 0.5 + 1, 'bounded: ' + r.seconds);
      await noLeftovers(d, 'pipeline');
    },
    'R1 process 4: a background `sleep &` is terminated when the command returns': async () => {
      const d = dir('p4'), r = await sh(d, 'sleep 30 & echo bg-started');
      eq([r.status, r.code, r.lingering, /bg-started/.test(r.out), procs.groupAlive(r.pgid)], ['exit', 0, true, true, false], 'returned, sleep gone');
      ok(r.seconds < 2.5, 'bounded: ' + r.seconds);
      await noLeftovers(d, 'sleep &');
    },
    'R1 process 5: a child that ignores SIGTERM is killed by SIGKILL after the grace': async () => {
      const d = dir('p5'), r = await sh(d, `${NODE} -e "process.on('SIGTERM',()=>{});setInterval(()=>{},1000)"`, { ms: 800, killAfterMs: 700 });
      eq([r.status, r.signal, procs.groupAlive(r.pgid)], ['timeout', 'SIGKILL', false], 'needed SIGKILL');
      ok(r.seconds >= 1.4 && r.seconds < 3.5, 'timeout + kill-after, bounded: ' + r.seconds);
      await noLeftovers(d, 'SIGTERM ignored');
    },
    'R1 process 6: a descendant that leaves the group (setsid / detached) is found by its working folder and killed; one that also leaves the folder is not found (the documented limit)': async () => {
      const d = dir('p6'), spawnDetached = (cwd) => `${NODE} -e "require('child_process').spawn('/bin/sleep',['30'],{detached:true,stdio:'ignore'${cwd ? `,cwd:'${cwd}'` : ''}}).unref()"; echo spawned`;
      const r = await sh(d, spawnDetached(''));
      eq([r.status, r.code, r.escaped.length, procs.groupAlive(r.pgid)], ['exit', 0, 1, false], 'the escapee was reported');
      await noLeftovers(d, 'setsid escapee');
      // the limit: an escapee that changes its working folder out of the run is not seen (the sandbox still bounds what it can do)
      const outside = dir('p6-outside'), r2 = await sh(d, spawnDetached(outside));
      eq(r2.escaped.length, 0, 'an escapee outside the run\'s folders is not found (limit)');
      const stray = leftovers(outside); ok(stray.length === 1, 'the stray escapee exists (proof of the limit): ' + stray.join(','));
      for (const p of stray) try { process.kill(p, 'SIGKILL'); } catch (e) { /* gone */ } // the test cleans up its own stray
      await noLeftovers(outside, 'test cleanup');
    },
    'R1 process 7 (watchdog unit): a step that keeps producing output is progress; silence past the limit or a passed deadline is a stall; a dead engine is not': async () => {
      const t0 = Date.now(), rec = { key: 'K', project: 'p', pid: 1, claudePid: 2, startedAt: new Date(t0 - 3600e3).toISOString() };
      const j = (prog, o = {}) => watchdog.judge(rec, prog, { now: t0, stallMs: 60000, slackMs: 10000, supAlive: true, engAlive: true, ...o });
      eq(j({ at: new Date(t0 - 5000).toISOString(), step: 'bash: npm test (output)' }).stalled, false, 'recent output = progress (a long command that prints)');
      eq(j({ at: new Date(t0 - 120000).toISOString(), step: 'bash: x' }).stalled, true, 'silent for 2 min, limit 1 min = stalled');
      eq(j({ at: new Date(t0 - 120000).toISOString(), step: 'API call 3', deadline: new Date(t0 + 60000).toISOString() }).stalled, false, 'a long step still within its deadline is not stalled');
      eq(j({ at: new Date(t0 - 30000).toISOString(), step: 'bash: y', deadline: new Date(t0 - 20000).toISOString() }).stalled, true, 'a step past its deadline + slack is stalled even before the general limit');
      eq(j({ at: new Date(t0 - 120000).toISOString(), step: 'x' }, { engAlive: false, supAlive: false }).stalled, false, 'nothing running: the supervisor handles it, no stall');
      eq(j({ at: new Date(t0 - 180000).toISOString(), step: 'x' }, { engAlive: false }).stalled, true, 'engine gone and the supervisor never finished = stalled');
      eq(j({ at: new Date(t0 - 120000).toISOString(), step: 'x' }), j({ at: new Date(t0 - 120000).toISOString(), step: 'x' }), 'judge is pure');
    },
    'R1 process 7 (watchdog, standalone process): a stalled run is cancelled from outside, once: engine group (SIGTERM ignored) killed, recorded groups reaped, one stall record': async () => {
      const home = dir('wd-home'), runs = path.join(home, 'runs'); fs.mkdirSync(runs, { recursive: true });
      // a stand-in supervisor and a stuck engine that ignores SIGTERM, each in its own group; a tool group recorded in the pgids file
      const sup = spawn(process.execPath, ['-e', 'setInterval(()=>{},1000)'], { detached: true, stdio: 'ignore' });
      const eng = spawn(process.execPath, ['-e', "process.on('SIGTERM',()=>{});setInterval(()=>{},1000)"], { detached: true, stdio: 'ignore' });
      const tool = spawn('/bin/sleep', ['60'], { detached: true, stdio: 'ignore' });
      const f = watchdog.files(home, 'proj', 'K-1');
      try {
      fs.writeFileSync(f.run, JSON.stringify({ project: 'proj', key: 'K-1', pid: sup.pid, claudePid: eng.pid, sessionId: 's', startedAt: new Date().toISOString() }));
      fs.writeFileSync(f.pgids, tool.pid + '\n');
      fs.writeFileSync(f.progress, JSON.stringify({ at: new Date(Date.now() - 10000).toISOString(), step: 'bash: stuck thing', pid: eng.pid }));
      const t0 = Date.now(), r = spawnSync(process.execPath, [WD, '--home', home, '--once', '--stall-minutes', '0.05', '--kill-after-seconds', '2', '--json'], { encoding: 'utf8', timeout: 30000 });
      const out = JSON.parse(r.stdout.trim()), stall = JSON.parse(fs.readFileSync(f.stall, 'utf8'));
      eq([out.length, out[0].action, procs.running(eng.pid), procs.groupRunning(eng.pid), procs.groupRunning(tool.pid)], [1, 'cancelled', false, false, false], 'cancelled: engine and tool groups gone (zombies of this test process count as gone)');
      ok(/no progress for \d+ s/.test(stall.reason) && /stuck thing/.test(stall.reason) && stall.actions.some((a) => /SIGKILL engine group/.test(a)), 'the record says why and what was done: ' + JSON.stringify(stall));
      ok(Date.now() - t0 < 20000, 'bounded');
      // the supervisor stand-in never finishes the run: the watchdog killed it too
      eq(procs.running(sup.pid), false, 'a supervisor that does not finish is killed');
      // a second pass: no second record, nothing to do
      const before = fs.readFileSync(f.stall, 'utf8'), r2 = JSON.parse(spawnSync(process.execPath, [WD, '--home', home, '--once', '--stall-minutes', '0.05', '--json'], { encoding: 'utf8' }).stdout.trim());
      eq([r2.filter((x) => x.action === 'cancelled').length, fs.readFileSync(f.stall, 'utf8') === before], [0, true], 'never cancelled twice');
      // the O_EXCL claim: two watchdogs racing on one run, only one record
      const c = path.join(home, 'race.json'); eq([watchdog.claim(c, { a: 1 }), watchdog.claim(c, { a: 2 })], [true, false], 'one claim wins');
      } finally { for (const p of [sup, eng, tool]) try { process.kill(-p.pid, 'SIGKILL'); } catch (e) { /* gone */ } } // cleaned up even when an assertion fails
    },
    'R1 Stop during a step: SIGTERM while a bash command runs kills the command\'s group at once, saves the checkpoint and ends; also during a hung API call': async () => {
      // a command
      let a = apiRun('stop-bash', { FAKE_API_MODE: 'probe', FAKE_PROBE: JSON.stringify([{ name: 'bash', input: { command: 'sleep 60; echo never' } }]) });
      let p = spawn(process.execPath, a.argv, { cwd: a.clone, env: a.env }), out = ''; p.stdout.on('data', (x) => { out += x; });
      const waitStep = async (re) => { for (let i = 0; i < 100; i++) { const g = procs.progress(path.join(a.d, 'run.progress')); if (g && re.test(g.step)) return g; await sleep(100); } throw new Error('step never reached'); };
      await waitStep(/^bash: sleep 60/);
      let t0 = Date.now(); p.kill('SIGTERM'); await new Promise((r) => p.on('exit', r));
      let res = resultOf(out), ck = JSON.parse(fs.readFileSync(a.ck, 'utf8'));
      ok(Date.now() - t0 < 6000, 'ended quickly: ' + (Date.now() - t0) + ' ms');
      eq([res.subtype, res.result, ck.status], ['error_during_execution', 'interrupted', 'interrupted'], 'interrupted and saved');
      const last = ck.messages[ck.messages.length - 1];
      ok(last.role === 'user' && last.content[0].type === 'tool_result' && /stopped/.test(last.content[0].content), 'the history stays valid: the tool call is answered «stopped»');
      eq(procs.live(path.join(a.d, 'run.pgids')), [], 'no group left'); await noLeftovers(a.d, 'stop during bash');
      // a hung API call
      a = apiRun('stop-api', { FAKE_API_MODE: 'hang' });
      p = spawn(process.execPath, a.argv, { cwd: a.clone, env: a.env }); out = ''; p.stdout.on('data', (x) => { out += x; });
      await waitStep(/^API call 1$/);
      t0 = Date.now(); p.kill('SIGTERM'); await new Promise((r) => p.on('exit', r));
      res = resultOf(out);
      ok(Date.now() - t0 < 3000, 'the API call was aborted: ' + (Date.now() - t0) + ' ms');
      eq([res.subtype, JSON.parse(fs.readFileSync(a.ck, 'utf8')).status], ['error_during_execution', 'interrupted'], 'interrupted');
    },
    'R1 a hanging tool pipeline inside a run: the tool times out with a clear result and the run goes on to the end': async () => {
      const a = apiRun('pipe-run', { FAKE_API_MODE: 'probe', FAKE_PROBE: JSON.stringify([{ name: 'bash', input: { command: `${forever} | grep x | head -3` } }]), BOARD_RUNNER_BASH_MS: '1500' });
      const t0 = Date.now(), r = spawnSync(process.execPath, a.argv, { cwd: a.clone, env: a.env, encoding: 'utf8', timeout: 30000 });
      const res = resultOf(r.stdout), ck = JSON.parse(fs.readFileSync(a.ck, 'utf8'));
      eq([res.subtype, /RESULT: done/.test(res.result)], ['success', true], 'the run ended normally');
      ok(Date.now() - t0 < 15000, 'bounded: ' + (Date.now() - t0));
      const tr = ck.messages[2].content[0];
      ok(/^killed after 2 s \(timeout\)/.test(tr.content), 'the model was told: ' + tr.content.slice(0, 120));
      await noLeftovers(a.d, 'pipeline in a run');
    },
    'R1 max_tokens: a text-only reply cut at the limit is continued, never taken for the end; 3 cuts in a row = blocked; a refusal = blocked': async () => {
      let a = apiRun('cut'), r = spawnSync(process.execPath, a.argv, { cwd: a.clone, env: { ...a.env, FAKE_API_MODE: 'cut' }, encoding: 'utf8', timeout: 30000 });
      let res = resultOf(r.stdout);
      eq([res.subtype, calls(a.log), /Finished after the cut/.test(res.result)], ['success', 2, true], 'continued once, then finished');
      const second = JSON.parse(fs.readFileSync(a.log, 'utf8').trim().split('\n')[1]);
      ok(/cut off at the token limit/.test(JSON.stringify(second[second.length - 1])), 'the model was told to continue');
      a = apiRun('cutforever'); r = spawnSync(process.execPath, a.argv, { cwd: a.clone, env: { ...a.env, FAKE_API_MODE: 'cutforever' }, encoding: 'utf8', timeout: 30000 }); res = resultOf(r.stdout);
      ok(/RESULT: blocked: the model's replies were cut at the token limit .* 3 times in a row/.test(res.result) && calls(a.log) === 3, 'blocked after 3 cuts: ' + res.result.slice(-160));
      eq(JSON.parse(fs.readFileSync(a.ck, 'utf8')).status, 'interrupted', 'not final: a new Run can resume');
      a = apiRun('refusal'); r = spawnSync(process.execPath, a.argv, { cwd: a.clone, env: { ...a.env, FAKE_API_MODE: 'refusal' }, encoding: 'utf8', timeout: 30000 }); res = resultOf(r.stdout);
      ok(/RESULT: blocked: the model refused/.test(res.result), 'refusal = blocked: ' + res.result.slice(-100));
    },
    'R1 sandbox per run: another run\'s folder, /private/tmp and the temp root are closed; the run\'s own temp and clone work; git works; the environment is an allow-list; no network': async () => {
      const other = dir('sbx-other-run'), clone = dir('sbx-clone');
      fs.writeFileSync(path.join(other, 'secret.txt'), 'OTHER-RUN-SECRET\n');
      const ptmp = fs.mkdtempSync('/private/tmp/br-r1-test-'); fs.writeFileSync(path.join(ptmp, 's.txt'), 'PTMP-SECRET\n');
      spawnSync('/usr/bin/git', ['init', '-q', clone]); fs.writeFileSync(path.join(clone, 'a.txt'), 'a\n');
      const srv = net.createServer((c) => c.end('NET-OPEN')); await new Promise((r) => srv.listen(0, '127.0.0.1', r)); const port = srv.address().port;
      const cmds = {
        other: `cat ${path.join(other, 'secret.txt')}`, ptmp: `cat ${path.join(ptmp, 's.txt')}`, root: `echo x > ${path.join(fs.realpathSync(os.tmpdir()), 'br-r1-root-write.txt')} && echo WROTE`,
        own: 'echo y > "$TMPDIR/own.txt" && cat "$TMPDIR/own.txt" && echo z > clone-file.txt && cat clone-file.txt', git: '/usr/bin/git status --short',
        env: 'echo "HOME=$HOME" ; env | sort', net: `${NODE} -e "require('net').connect(${port},'127.0.0.1').on('data',d=>console.log(String(d))).on('error',e=>console.log('NETERR',e.code))"`,
      };
      const prog = `const A=require(${JSON.stringify(API)});(async()=>{const o={};for(const [k,c] of Object.entries(${JSON.stringify(cmds)})){const r=await A.sandboxed(c,10000);o[k]=r.out+' #'+r.status;}A.endOfRun();console.log(JSON.stringify(o));})()`;
      const r = spawnSync(process.execPath, ['-e', prog], { cwd: clone, env: { PATH: process.env.PATH, HOME: process.env.HOME, PLANTED_SECRET: 'PLANTED-VALUE', ANTHROPIC_API_KEY: 'sk-ant-planted' }, encoding: 'utf8', timeout: 60000 });
      srv.close(); fs.rmSync(ptmp, { recursive: true, force: true });
      const o = JSON.parse(r.stdout.trim().split('\n').pop());
      ok(!/OTHER-RUN-SECRET/.test(o.other) && /Operation not permitted/.test(o.other), 'another run\'s folder in the temp area is closed: ' + o.other);
      ok(!/PTMP-SECRET/.test(o.ptmp) && /Operation not permitted/.test(o.ptmp), '/private/tmp is closed: ' + o.ptmp);
      ok(!/WROTE/.test(o.root) && !fs.existsSync(path.join(fs.realpathSync(os.tmpdir()), 'br-r1-root-write.txt')), 'the temp root is not writable: ' + o.root);
      ok(/^y\nz\n/.test(o.own), 'the run\'s own temp and the clone work: ' + o.own);
      ok(/\?\? a\.txt/.test(o.git) && /#exit 0/.test(o.git), 'git works in the clone: ' + o.git);
      ok(!/PLANTED|sk-ant/.test(o.env) && /HOME=\/.*br-run-/.test(o.env), 'the environment is the allow-list, HOME is the run temp: ' + o.env.slice(0, 300));
      ok(!/NET-OPEN/.test(o.net) && /NETERR/.test(o.net), 'no network, not even localhost: ' + o.net);
      eq(fs.readdirSync(fs.realpathSync(os.tmpdir())).filter((n) => n.startsWith('br-run-') && fs.statSync(path.join(fs.realpathSync(os.tmpdir()), n)).mtimeMs > Date.now() - 60000).length, 0, 'the run temp is removed at the end of the run');
      await noLeftovers(clone, 'sandbox commands');
    },
  };
};
