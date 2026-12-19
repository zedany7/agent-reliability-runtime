# Architecture and boundaries

## One package

A single npm package, `agent-reliability-runtime`, with plain files under `src/`. There is no monorepo and no `packages/` folder until there is a second thing to publish on its own. The proposed `process-manager/`, `watchdog/` and `sandbox/` packages become files: `src/procs.js`, `src/watchdog.js`, and the sandbox part of `src/api-mode.js`.

| File | Role | Since |
|---|---|---|
| `src/api-mode.js` | the engine: agent loop, tools, sandbox, checkpoints, approvals, budget calls. Runs as a CLI (stream-json out) and exports its helpers | 0.1 |
| `src/path-guard.js` | file-path guard (also usable as a Claude Code PreToolUse hook) | 0.1 |
| `src/budget.js`, `src/prices.js` | ledger, pre-call guard, pricing | 0.1 |
| `src/errors.js` | API error classes → plain reasons | 0.1 |
| `src/keys.js` | Keychain key provider, `redact()` | 0.1 |
| `src/procs.js` | process groups, bounded wait, kill/reap, escapees, progress file | 0.2 (R1) |
| `src/watchdog.js` | independent stall detection and cancellation over a runs folder (CLI: `--home`) | 0.2 (R1) |

## Public API boundary (0.x, may change before 1.0)

1. **The engine CLI contract:** the flags and env in the README; stream-json lines on stdout; exit after a `result` line; SIGINT/SIGTERM = stop and save.
2. **The checkpoint file:** JSON, opaque to callers, except `approval {status, reason}` (written by `record`).
3. **The modules:**
   - `keys.read`, `keys.redact`;
   - `budget.guard`, `budget.record`, `budget.report`;
   - `prices.weigh`;
   - `errors.apiError`;
   - `path-guard` (CLI).
4. **The run-folder contract the watchdog reads (0.2).** Under `<home>/runs/`, per run `<project>-<key>`:
   - the supervisor writes `.json`: `{ project, key, pid, claudePid, sessionId, startedAt, endedAt? }`;
   - the engine writes `.pgids` (`--pgids`): one process group per line;
   - the engine writes `.progress` (`--progress`): `{ at, step, pid, deadline? }`.
   - The watchdog writes only `<id>.stall.json`.
   - The `claudePid` name is kept from the original runner. It will get the alias `enginePid` before 1.0.

Everything about boards, cards, businesses, launchd jobs and workspaces is **not** part of the runtime. It belongs to the program that supervises runs (for example a task-board supervisor), which is not part of this repository.

## Release strategy

- Semantic versioning, `0.x` until the run-folder contract has held for two releases.
- **Releases:**
  - `v0.1.0`: the first cut (engine, guards, budgets);
  - `v0.2.0`: R1.
- Each release gets a tag, a GitHub release with the CHANGELOG section, and CI green on macOS.
- npm publishing is a later, separate decision. Until then consumers pin a git tag.
