# Changelog

## 0.2.0 — 2026-12-19 (R1: runner stability)

- **No command can hang a run** (`src/procs.js`):
  - every bash and test command runs in its own process group;
  - it returns at the shell's exit plus a 2 s grace, never waiting on the pipes alone;
  - a timeout or Stop sends SIGTERM to the group, then SIGKILL after 2 s;
  - leftovers in the group (`sleep &`, pipeline stages, children holding stdout) are killed before the tool answers;
  - descendants that left the group (setsid, detached) are found by their working folder and killed when orphaned. Limit: one that also leaves the folder is not found.
- **Independent watchdog** (`src/watchdog.js`, CLI `arr-watchdog --home <dir>`):
  - it reads the run-folder contract (run record, `.pgids`, `.progress`);
  - a stall is a passed step deadline, silence past a limit, or an engine gone without its supervisor finishing;
  - it cancels once (an exclusive `.stall.json` record): SIGTERM to the engine, SIGKILL to its group, reaps recorded groups, kills a hung supervisor;
  - it reaps leftovers of crashed runs.
- **Engine** (`src/api-mode.js`):
  - Stop (SIGINT/SIGTERM) aborts the API call or the command in flight, answers open tool calls «stopped» and saves the checkpoint;
  - per-request API timeout (`BOARD_RUNNER_API_CALL_MS`, default 8 min);
  - progress marks with deadlines for the watchdog (`--progress`) and process groups recorded (`--pgids`).
- **max_tokens:** a text-only reply cut at the limit is continued, never taken for the end. 3 cuts in a row means `blocked`; `stop_reason: refusal` means `blocked`.
- **Sandbox per run:**
  - an own temp folder (HOME, TMPDIR), removed at the end;
  - `/private/var/folders` (other runs) and `/private/tmp` closed;
  - the command environment is an allow-list (PATH, LANG, LC_*, TERM, TZ, USER, LOGNAME, SHELL); no network, loopback included.
- **Security:** step names in the progress file are scrubbed of the API key, like stdout and checkpoints. This was found while integrating R1.
- **Tests:** 12 R1 tests (the 7 process scenarios, watchdog unit and standalone, Stop, hanging pipeline, max_tokens, sandbox) plus one for the progress-file scrub. The process, Stop, pipeline and sandbox tests check for leftover processes.
- **Pricing:** cache reads are priced at the published cache-read price (before: 0.1× input, a private plan-meter calibration that over-stated the cost of the newest models).
- **Breaking:** none for the CLI. The bash tool's environment no longer inherits arbitrary parent variables.

## 0.1.0 — not released separately (included in 0.2.0)

- First public cut of the runtime, taken from an in-house runner:
  - `src/api-mode.js`: the agent loop on the Anthropic API (tools, macOS sandbox, checkpoints, approvals, budget, prompt caching);
  - `src/path-guard.js`: file paths stay inside the working folder;
  - `src/budget.js`: daily ledger and pre-call guard;
  - `src/prices.js`: per-model pricing;
  - `src/errors.js`: API error classes;
  - `src/keys.js`: macOS Keychain key provider and redaction.
- Public test suite with a stand-in API client (no network, no key).
