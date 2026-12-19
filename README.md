# Agent Reliability Runtime

A small Node.js runtime that runs an LLM coding agent **unattended**: it works inside one git working folder, with no one watching, and is designed to end cleanly every time. It is built on the Anthropic API.

> Status: **0.2, pre-release.** macOS only, for now. See [CHANGELOG.md](CHANGELOG.md).

## Why

An agent that runs alone fails in boring ways:
- a test command whose child keeps the pipe open hangs forever;
- a model reply cut at the token limit is taken for "done";
- a run silently spends past its budget;
- a key ends up in a log.

This runtime is about those failures, not about prompts or planning.

## What it does today

- **Agent loop** (`src/api-mode.js`):
  - tools: `read_file`, `write_file`, `list_dir`, `bash`, `run_tests`, `request_approval`;
  - an iteration loop: the model works, the runtime runs the tests, and failures go back to the model;
  - prompt caching.
- **Sandbox:** `bash` and test commands run under macOS `sandbox-exec`. Each run gets its own temp folder; there is no network (loopback included); writes go only to the working folder and the run temp; other runs' folders and `/private/tmp` are closed; the environment is an allow-list.
- **Path guard** (`src/path-guard.js`): the file tools cannot leave the working folder. Paths are resolved through symlinks and `../`.
- **Budgets** (`src/budget.js`, `src/prices.js`):
  - a per-run limit in USD and turns, counted across resumes;
  - an optional daily ledger;
  - a pre-call guard that refuses a call whose *estimated* maximum cost would pass what is left. It is an estimate, so a run can overshoot its budget by part of one call (see Limits).
- **Checkpoints:** the conversation and counters are saved after every consistent step (atomic write). A new start with the same checkpoint resumes it.
- **Approvals:** `request_approval` blocks the run. A person decides with `api-mode.js record <checkpoint> approve|deny`, and the resumed run gets the decision once. There is never a silent go-ahead.
- **Secrets** (`src/keys.js`):
  - the key comes from the environment or the macOS Keychain;
  - it is removed from the environment and never given to tool commands;
  - it is scrubbed from stdout and from checkpoints.
- **Errors** (`src/errors.js`): API failures are sorted into auth, rate, server, timeout and other, each with a plain reason.
- **No hanging commands** (`src/procs.js`):
  - every command runs in its own process group;
  - it returns at the shell's exit plus a short grace, never waiting on pipes;
  - timeout or Stop means SIGTERM, then SIGKILL, for the whole group;
  - leftovers and orphaned escapees in the run's folders are killed.
- **Stop during a step:** SIGINT/SIGTERM aborts the API call or the command in flight and saves the checkpoint.
- **Token-limit cuts:** a reply cut at `max_tokens` is continued, never taken as finished.
- **Independent watchdog** (`src/watchdog.js`):
  - a separate process that reads each run's progress file;
  - it cancels a stalled run exactly once, and reaps the recorded process groups of runs whose supervisor and engine are both gone;
  - see the run-folder contract in [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

## What the public tests prove

`npm test` (24 tests, about 22 s, no network, no key) covers:
- the seven process scenarios: normal exit; a child holding stdout; a hanging pipeline; `sleep &`; SIGTERM ignored → SIGKILL; a setsid escapee, plus the escapee that is *not* found;
- the watchdog: decision rules, and cancellation from a separate process, once;
- Stop during a command and during a hung API call;
- a hanging pipeline inside a run;
- `max_tokens` cuts and refusals;
- the per-run sandbox: other runs, `/private/tmp`, the environment, network;
- the key kept out of stdout, the checkpoint and the progress file;
- approval blocking, the budget stop, API error classes (auth, rate, server) and the path guard's basic refusal.

**Not covered by the public tests yet:** resume across starts, the `record approve|deny` flow, the daily ledger, the Keychain reader, `../` and symlink escapes in the path guard, prompt caching, the work → test → fix iteration, and the watchdog's clean-up of crashed runs.

## Quick start

Needs **Node.js 20 or later** (tested on 20.20 and 24.23) and **macOS**.

```bash
npm ci
npm test                      # no network, no key: a stand-in API client
```

Run the engine in a git working folder:

```bash
cd /path/to/a/git/clone
ANTHROPIC_API_KEY=... BOARD_RUNNER_TEST_CMD="npm test" \
  node /path/to/agent-reliability-runtime/src/api-mode.js \
  -p "Fix the failing date parser test." \
  --model claude-sonnet-5-5 --max-turns 40 --max-budget-usd 3 \
  --session-id run-1 --checkpoint /somewhere/outside/the/clone/run-1.json
```

**Output:** it prints one JSON object per line: assistant messages with usage, progress lines, and a final `result` line. The format is compatible with `claude -p --output-format stream-json`, so a supervisor can read either.

### Options

| Flag / env | Meaning |
|---|---|
| `-p <text>` | the task |
| `--model` | model id (required; `BOARD_RUNNER_API_MODEL` overrides it) |
| `--max-turns`, `--max-budget-usd` | limits for the run, cumulative across resumes (defaults 40 turns, $1) |
| `--max-iterations` | work → test → fix rounds (default 8) |
| `--session-id`, `--checkpoint <file>` | run identity and its checkpoint (keep it outside the working folder) |
| `--ledger-dir`, `--ledger-card`, `--max-usd-day` | optional daily ledger and day budget |
| `BOARD_RUNNER_TEST_CMD` | the test command run after each iteration, inside the sandbox |
| `BOARD_RUNNER_READ_ALLOW`, `BOARD_RUNNER_DENY_READ` | JSON lists of extra readable / forbidden paths |
| `--pgids <file>`, `--progress <file>` | record the run's process groups and progress (for the watchdog) |
| `BOARD_RUNNER_API_CALL_MS`, `BOARD_RUNNER_BASH_MS`, `BOARD_RUNNER_TEST_MS` | per-request API timeout (8 min), bash timeout (2 min), test timeout (5 min) |
| `BOARD_RUNNER_API_CLIENT` | a module exporting a stand-in client (tests) |

Watchdog: `node src/watchdog.js --home <dir> --every 30 [--stall-minutes 15] [--kill-after-seconds 10] [--json]`.

The `BOARD_RUNNER_*` names come from the original private runner. They are kept for compatibility in 0.x and will get neutral aliases before 1.0.

## Design rules

- Our own loop, CommonJS, one runtime dependency (`@anthropic-ai/sdk`). No agent framework.
- The model never sees a key. Nothing it writes can widen its own permissions.
- Fail closed: an error in a guard refuses the action.
- A test for every reliability claim. Tests never hang the suite.

## Limits

- **macOS only.** It relies on `sandbox-exec`, which Apple marks deprecated but which still works. Linux is planned behind the same contract.
- **Not full containment:**
  - tools run as the same OS user;
  - system folders stay readable.
  - See [SECURITY.md](SECURITY.md).
- **The budget is enforced by estimate.** Before each call, the guard prices the request at (characters ÷ 3) input tokens at 1.25× the input price, plus `max_tokens` output tokens. A call is refused if that estimate passes what is left; after each call the real cost is added, and the run stops once the limit is reached. The real cost can be higher than the estimate when:
  - the text tokenizes to more than one token per 3 characters;
  - 1-hour cache writes are used (2× input; the engine itself uses 5-minute caching);
  - a Claude Haiku 5.5 prompt is over 100,000 tokens (the guard uses the lower base tier);
  - several runs share one daily ledger at the same time: each checks before the others record.
  - In those cases a run, or a day, can end above its limit, by at most the difference on the calls in flight.
- **Prices** are a snapshot of the published API prices, checked on 19.12.2026 (`src/prices.js`). Check them before relying on a budget.
- **Anthropic is the only provider.** Other providers are possible later behind the same tool and result contract.

## License

Apache License 2.0. See [LICENSE](LICENSE) and [NOTICE](NOTICE).
