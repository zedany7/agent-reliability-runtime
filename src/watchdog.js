#!/usr/bin/env node
// The independent watchdog. It runs in its own process (never inside a run's event loop), reads only files and process state, and never
// writes the run's outcome: the run's supervisor does (or, when the supervisor is dead, whoever restarts runs), so there is one writer.
//
// The run-folder contract: for every run, a supervisor keeps in <home>/runs/
//   <project>-<key>.json      { project, key, pid (the supervisor), claudePid (the engine), sessionId, startedAt, endedAt? }
//   <project>-<key>.pgids     one process group per line (written by the engine through procs.groups)
//   <project>-<key>.progress  { at, step, pid, deadline? } written by the engine at every API call / tool start / output (every 5 s) / end.
//                             A long command that keeps producing output keeps moving `at`.
// For every run that has not ended:
//   - STALLED when: the current step has a deadline and it is passed by more than slack (the step's own timeout did not end it), or there is no
//     deadline and nothing happened for stallMs; or the engine is gone but its supervisor has not finished for engineGoneMs.
//   - then, once (the record <run>.stall.json is created with O_EXCL: two watchdogs never cancel twice):
//     SIGTERM to the engine (it aborts, saves its checkpoint, kills its groups, ends), SIGKILL to the engine's process group after
//     killAfterMs, SIGKILL to every group recorded in <run>.pgids; a supervisor that is still alive with its engine gone is killed too.
//   - a run whose supervisor and engine are both gone (crash, restart): its recorded groups are reaped.
//
//   node watchdog.js --home <dir> [--once | --every <seconds>] [--stall-minutes <n>] [--kill-after-seconds <n>] [--json]
// A supervisor can also call scan() itself on a timer.
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const procs = require('./procs');

const readJSON = (f, d) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch (e) { return d; } };
const alive = (pid) => procs.running(Number(pid)); // zombies count as gone
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const files = (home, project, key) => { const b = path.join(home, 'runs', `${project}-${key}`); return { run: b + '.json', progress: b + '.progress', pgids: b + '.pgids', stall: b + '.stall.json' }; };

// The decision for one run, without side effects. -> { stalled: bool, reason, step, idleSeconds } | null (ended / not a run)
function judge(rec, prog, { now, stallMs, slackMs = 60000, engineGoneMs = 120000, supAlive, engAlive }) {
  if (!rec || !rec.key || rec.endedAt) return null;
  const last = prog ? Date.parse(prog.at) : Date.parse(rec.startedAt), idle = Math.max(0, now - (Number.isFinite(last) ? last : now));
  const step = prog ? prog.step : 'starting', idleSeconds = Math.round(idle / 1000);
  if (supAlive && !engAlive && rec.claudePid && idle > engineGoneMs) return { stalled: true, reason: `the engine ended but the supervisor did not finish the run for ${idleSeconds} s`, step, idleSeconds };
  if (!engAlive) return { stalled: false, reason: 'engine not running', step, idleSeconds };
  const deadline = prog && prog.deadline ? Date.parse(prog.deadline) : NaN;
  if (Number.isFinite(deadline)) {
    if (now > deadline + slackMs) return { stalled: true, reason: `no progress: step «${step}» passed its deadline by ${Math.round((now - deadline) / 1000)} s (nothing for ${idleSeconds} s)`, step, idleSeconds };
    return { stalled: false, reason: 'step within its deadline', step, idleSeconds };
  }
  if (idle > stallMs) return { stalled: true, reason: `no progress for ${idleSeconds} s (limit ${Math.round(stallMs / 1000)} s) during «${step}»`, step, idleSeconds };
  return { stalled: false, reason: 'progressing', step, idleSeconds };
}

// One record, created only once. -> true when this call created it
function claim(file, data) {
  try { fs.writeFileSync(file, JSON.stringify(data, null, 1), { flag: 'wx' }); return true; } catch (e) { if (e.code === 'EEXIST') return false; throw e; }
}

async function cancel(rec, f, killAfterMs) {
  const did = [];
  const eng = Number(rec.claudePid);
  if (alive(eng)) {
    try { process.kill(eng, 'SIGTERM'); did.push(`SIGTERM engine ${eng}`); } catch (e) { /* gone */ }
    const end = Date.now() + killAfterMs; while (Date.now() < end && alive(eng)) await sleep(100);
    if (alive(eng) || procs.groupRunning(eng)) { procs.signalGroup(eng, 'SIGKILL'); try { process.kill(eng, 'SIGKILL'); } catch (e) { /* gone */ } did.push(`SIGKILL engine group ${eng}`); }
  }
  const reaped = procs.reap(f.pgids); if (reaped.length) did.push(`reaped groups ${reaped.join(',')}`);
  const sup = Number(rec.pid);
  if (alive(sup) && !alive(eng)) {
    // the supervisor finishes the run itself when its engine exits; give it a moment, then kill a hung one
    const end = Date.now() + Math.max(killAfterMs, 5000); while (Date.now() < end && alive(sup) && !readJSON(f.run, {}).endedAt) await sleep(200);
    if (alive(sup) && !readJSON(f.run, {}).endedAt) { try { process.kill(sup, 'SIGKILL'); did.push(`SIGKILL supervisor ${sup}`); } catch (e) { /* gone */ } }
  }
  return did;
}

// One pass over a runs home. -> [{ key, project, action, reason }]
async function scan({ home, now = Date.now(), stallMs = 15 * 60000, slackMs = Math.min(60000, stallMs), engineGoneMs = 120000, killAfterMs = 10000, log = () => {} }) {
  const dir = path.join(home, 'runs'), out = [];
  let names = []; try { names = fs.readdirSync(dir).filter((n) => /\.json$/.test(n) && !/\.(checkpoint|settings|stall)\.json$/.test(n)); } catch (e) { return out; }
  for (const n of names) {
    const rec = readJSON(path.join(dir, n), null);
    if (!rec || !rec.key || !rec.project) continue;
    const f = files(home, rec.project, rec.key);
    if (rec.endedAt) { const left = procs.live(f.pgids); if (left.length) { procs.reap(f.pgids); out.push({ key: rec.key, project: rec.project, action: 'reaped', reason: `groups of an ended run: ${left.join(',')}` }); } continue; }
    const supAlive = alive(rec.pid), engAlive = alive(rec.claudePid) && !!rec.claudePid;
    if (!supAlive && !engAlive) { // crash / restart: nothing runs any more; leftovers are reaped, the outcome is the supervisor's
      const left = procs.live(f.pgids); if (left.length) { procs.reap(f.pgids); out.push({ key: rec.key, project: rec.project, action: 'reaped', reason: `supervisor and engine gone; groups ${left.join(',')}` }); }
      continue;
    }
    const prior = readJSON(f.stall, null);
    if (prior) { // already cancelled once: only make sure it is really gone (idempotent), never a second record
      if (engAlive || procs.live(f.pgids).length) { const did = await cancel(rec, f, Math.min(killAfterMs, 3000)); out.push({ key: rec.key, project: rec.project, action: 'cancel-again', reason: did.join('; ') || prior.reason }); }
      continue;
    }
    const j = judge(rec, procs.progress(f.progress), { now, stallMs, slackMs, engineGoneMs, supAlive, engAlive });
    if (!j || !j.stalled) { out.push({ key: rec.key, project: rec.project, action: 'ok', reason: j ? j.reason : 'ended' }); continue; }
    if (!claim(f.stall, { at: new Date(now).toISOString(), reason: j.reason, step: j.step, idleSeconds: j.idleSeconds, by: 'watchdog', pid: process.pid, sessionId: rec.sessionId })) { out.push({ key: rec.key, project: rec.project, action: 'claimed-elsewhere', reason: j.reason }); continue; }
    log(`${rec.project} ${rec.key}: stalled: ${j.reason}`);
    const did = await cancel(rec, f, killAfterMs);
    const s = readJSON(f.stall, {}); s.actions = did; s.doneAt = new Date().toISOString(); const tmp = f.stall + '.tmp'; fs.writeFileSync(tmp, JSON.stringify(s, null, 1)); fs.renameSync(tmp, f.stall);
    out.push({ key: rec.key, project: rec.project, action: 'cancelled', reason: j.reason, did });
  }
  return out;
}

module.exports = { scan, judge, claim, files };

if (require.main === module) {
  const a = process.argv.slice(2), opt = (n, d) => { const i = a.indexOf(n); return i < 0 ? d : a[i + 1]; };
  const home = String(opt('--home', '')).replace(/^~(?=\/|$)/, os.homedir()), stallMin = Number(opt('--stall-minutes', 0));
  if (!home) { console.error('usage: watchdog.js --home <dir> [--once | --every <seconds>] [--stall-minutes <n>] [--kill-after-seconds <n>] [--json]'); process.exit(1); }
  const every = Number(opt('--every', 0)), json = a.includes('--json'), killAfterMs = (Number(opt('--kill-after-seconds', 10)) || 10) * 1000;
  const pass = async () => { const r = await scan({ home, stallMs: (stallMin || 15) * 60000, killAfterMs, log: (l) => console.error(new Date().toISOString(), l) }); console.log(json ? JSON.stringify(r) : r.map((x) => `${x.project} ${x.key}: ${x.action} (${x.reason})`).join('\n') || 'no unfinished runs'); };
  (async () => { if (!every) return pass(); for (;;) { await pass(); await sleep(every * 1000); } })().catch((e) => { console.error(e.message); process.exitCode = 1; });
}
