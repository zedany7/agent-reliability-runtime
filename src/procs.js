// Process lifecycle for every command a run starts. No command can hang a run.
//   run(argv, opts) -> Promise<{ status, code, signal, out, seconds, pgid, timedOut, cancelled, lingering, escaped }>
//     argv runs in a NEW process group (detached). The promise resolves on the leader's exit + at most graceMs for the rest of the output,
//     never on the pipes alone (descendants that keep stdout/stderr open cannot block it). On timeout (ms) or cancellation (opts.signal, an
//     AbortSignal) the whole group gets SIGTERM, then SIGKILL after killAfterMs. When the leader is gone, whatever is left in its group
//     (background jobs, `sleep &`, a pipeline stage) is terminated the same way BEFORE the promise resolves: a resolved command leaves nothing
//     in its group. status: 'exit' | 'timeout' | 'cancelled' | 'error'. out = the last maxOut characters of stdout+stderr.
//     Escapes: a descendant that leaves the group (setsid, a detached spawn) is not reached by a group signal. When opts.scanDirs is given,
//     every process whose working folder is inside one of those folders and whose parent is gone (re-parented to pid 1) is
//     reported in `escaped` and killed (SIGKILL, with its group when it leads one). LIMIT: an escapee that also changes its working folder out of those folders is
//     not found. Process groups are NOT full containment; the sandbox (no network, no writes outside the run) limits what an escapee can do.
//   groups(file)       -> { file, add(pgid), reap() }  the groups of a run, also appended to file (one per line), for the watchdog and the supervisor
//   recorded(file) / live(file) / reap(file, extra) / groupAlive(pgid) / signalGroup(pgid, sig) / killGroup(pgid, ms) / cwdProcesses(dirs)
//   mark(file, step, deadline) / progress(file)   the progress file { at, step, pid, deadline }: atomic write; the watchdog reads it
'use strict';
const fs = require('fs');
const path = require('path');
const { spawn, spawnSync } = require('child_process');

const groupAlive = (pgid) => { if (!(pgid > 1)) return false; try { process.kill(-pgid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };
const signalGroup = (pgid, sig) => { if (!(pgid > 1)) return false; try { process.kill(-pgid, sig); return true; } catch (e) { return false; } };
const pidAlive = (pid) => { if (!(pid > 1)) return false; try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// Running = alive and not a zombie (a dead child its parent has not reaped yet answers kill(pid, 0) too). Used by the watchdog, where the
// supervisor (the engine's parent) may itself be hung and never reap.
const stats = (args) => { const r = spawnSync('/bin/ps', ['-o', 'stat=', ...args], { encoding: 'utf8' }); return String(r.stdout || '').split('\n').map((x) => x.trim()).filter(Boolean); };
const running = (pid) => pidAlive(pid) && stats(['-p', String(pid)]).some((s) => s[0] !== 'Z');
const groupRunning = (pgid) => groupAlive(pgid) && stats(['-g', String(pgid)]).some((s) => s[0] !== 'Z');

// SIGTERM to the group, wait up to ms for it to go, then SIGKILL. -> 'gone' | 'term' | 'kill'
async function killGroup(pgid, ms = 2000) {
  if (!groupAlive(pgid)) return 'gone';
  signalGroup(pgid, 'SIGTERM');
  const end = Date.now() + ms;
  while (Date.now() < end) { await sleep(50); if (!groupAlive(pgid)) return 'term'; }
  signalGroup(pgid, 'SIGKILL');
  for (let i = 0; i < 20 && groupAlive(pgid); i++) await sleep(25);
  return 'kill';
}

// Processes whose working folder is inside one of dirs (lsof). -> [pid] (this process and its parent left out), or null when lsof failed.
function cwdProcesses(dirs) {
  const roots = (dirs || []).filter(Boolean).map((d) => { try { return fs.realpathSync(d); } catch (e) { return path.resolve(d); } });
  if (!roots.length) return [];
  const r = spawnSync('/usr/sbin/lsof', ['-w', '-a', '-d', 'cwd', '-Fpn'], { encoding: 'utf8', maxBuffer: 64 << 20, timeout: 10000 });
  if (r.error || r.status === null) return null;
  const found = new Set(); let pid = 0;
  for (const line of String(r.stdout || '').split('\n')) {
    if (line[0] === 'p') pid = Number(line.slice(1));
    else if (line[0] === 'n' && pid) { const n = line.slice(1); if (roots.some((d) => n === d || n.startsWith(d + '/'))) found.add(pid); }
  }
  found.delete(process.pid); found.delete(process.ppid);
  return [...found];
}
// { pid: { ppid, pgid } } for the given pids that still run
function info(pids) {
  if (!pids.length) return {};
  const r = spawnSync('/bin/ps', ['-o', 'pid=,ppid=,pgid=', '-p', pids.join(',')], { encoding: 'utf8' }), o = {};
  for (const l of String(r.stdout || '').trim().split('\n')) { const [pid, ppid, pgid] = l.trim().split(/\s+/).map(Number); if (pid) o[pid] = { ppid, pgid }; }
  return o;
}
// Escapees: processes in the run's folders whose parent is gone (re-parented to pid 1). A process of the user's own (a Terminal
// open in the working folder) has a live parent and is never touched.
function escapees(dirs) { const pids = cwdProcesses(dirs) || [], i = info(pids); return pids.filter((p) => i[p] && i[p].ppid === 1).map((p) => ({ pid: p, pgid: i[p].pgid })); }

function recorded(file) {
  if (!file) return [];
  let text = ''; try { text = fs.readFileSync(file, 'utf8'); } catch (e) { if (e.code === 'ENOENT') return []; throw e; }
  return [...new Set(text.split('\n').map(Number).filter((n) => Number.isInteger(n) && n > 1))];
}
const live = (file) => recorded(file).filter(groupAlive);
// SIGKILL every recorded (and extra) group still alive, then delete the file. -> the groups killed
function reap(file, extra = []) {
  const killed = [...new Set([...recorded(file), ...extra])].filter((g) => groupAlive(g) && signalGroup(g, 'SIGKILL'));
  if (file) fs.rmSync(file, { force: true });
  return killed;
}
function groups(file) {
  const mine = new Set();
  return {
    file,
    add(pgid) { if (!(pgid > 1)) return; mine.add(pgid); if (this.file) fs.appendFileSync(this.file, pgid + '\n'); },
    reap() { const k = reap(this.file, [...mine]); mine.clear(); return k; },
  };
}

// The progress file: when the run last did something, what, and (optional) by when the current step must be over (ms since epoch).
function mark(file, step, deadline) {
  if (!file) return;
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify({ at: new Date().toISOString(), step: String(step).replace(/\s+/g, ' ').slice(0, 100), pid: process.pid, ...(deadline ? { deadline: new Date(deadline).toISOString() } : {}) }));
  fs.renameSync(tmp, file);
}
function progress(file) { try { const j = JSON.parse(fs.readFileSync(file, 'utf8')); return Number.isFinite(Date.parse(j.at)) ? j : null; } catch (e) { return null; } }

function run(argv, { cwd, env, ms = 120000, graceMs = 2000, killAfterMs = 2000, signal, onGroup, onOutput, scanDirs, maxOut = 8000 } = {}) {
  return new Promise((resolve) => {
    const t0 = Date.now();
    let p;
    try { p = spawn(argv[0], argv.slice(1), { cwd, env, detached: true, stdio: ['ignore', 'pipe', 'pipe'] }); }
    catch (e) { return resolve({ status: 'error', code: 127, signal: null, out: String(e.message), seconds: 0, pgid: 0, timedOut: false, cancelled: false, lingering: false, escaped: [] }); }
    const pgid = p.pid || 0;
    let out = '', reason = null, settled = false, code = null, sig = null, grace = null, killer = null;
    const add = (d) => { out = (out + d).slice(-maxOut); if (onOutput) try { onOutput(); } catch (e) { /* progress only */ } };
    p.stdout.on('data', add); p.stderr.on('data', add);
    if (pgid && onGroup) onGroup(pgid);
    const stop = (why) => { if (reason || settled) return; reason = why; signalGroup(pgid, 'SIGTERM'); killer = setTimeout(() => signalGroup(pgid, 'SIGKILL'), killAfterMs); };
    const timer = setTimeout(() => stop('timeout'), ms);
    const onAbort = () => stop('cancelled');
    if (signal) { if (signal.aborted) setImmediate(onAbort); else signal.addEventListener('abort', onAbort, { once: true }); }
    const end = async (lingering) => {
      if (settled) return; settled = true;
      clearTimeout(timer); clearTimeout(grace); if (signal) signal.removeEventListener('abort', onAbort);
      p.stdout.destroy(); p.stderr.destroy();
      // nothing of this command stays behind in its group
      const left = groupAlive(pgid); if (left) await killGroup(pgid, killAfterMs);
      clearTimeout(killer);
      let escaped = [];
      if (scanDirs) {
        const found = escapees(scanDirs);
        for (const x of found) { if (x.pgid === x.pid) signalGroup(x.pgid, 'SIGKILL'); try { process.kill(x.pid, 'SIGKILL'); } catch (e) { /* gone */ } }
        escaped = found.map((x) => x.pid);
      }
      resolve({ status: reason || (code === 127 && !p.pid ? 'error' : 'exit'), code, signal: sig, out, seconds: (Date.now() - t0) / 1000, pgid, timedOut: reason === 'timeout', cancelled: reason === 'cancelled', lingering: lingering || left, escaped });
    };
    p.on('exit', (c, s) => { code = c; sig = s; grace = setTimeout(() => end(true), graceMs); });
    p.on('close', () => end(false));
    p.on('error', (e) => { add(`\n${e.message}`); code = 127; reason = reason || 'error'; end(false); });
  });
}

module.exports = { run, groups, recorded, live, reap, groupAlive, signalGroup, pidAlive, running, groupRunning, killGroup, cwdProcesses, escapees, mark, progress };
