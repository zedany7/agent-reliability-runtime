# Security

## Reporting a vulnerability

Please do not open a public issue. Use GitHub's private vulnerability reporting ("Report a vulnerability" on the Security tab). We aim to reply within 7 days.

## What the runtime promises, and what it does not

- **Keys:** the API key is read from the environment (or the macOS Keychain through `src/keys.js`). It is removed from the process environment, never passed to tool commands, and scrubbed from stdout, checkpoints and the progress file.
- **Files:** the file tools stay inside the working folder (`src/path-guard.js`, realpath-based).
- **Commands:** they run under macOS `sandbox-exec`, each run with its own temp folder (removed at the end):
  - no network, loopback included;
  - writes only to the working folder and the run's temp folder;
  - the rest of the user temp area (other runs) and `/private/tmp` are closed;
  - the environment is an allow-list (PATH, LANG, LC_*, TERM, TZ, USER, LOGNAME, SHELL);
  - a caller-supplied deny list for reads.
- **Processes:** each command runs in its own process group, which is killed on timeout or Stop. A descendant that leaves the group (setsid) is found only while it stays in the run's folders; process groups are not containment.
- **Not full containment:**
  - `sandbox-exec` is deprecated by Apple, though it still works;
  - processes run as the same OS user as the runtime;
  - system folders stay readable.
  - Run it on a machine or account whose other data you can afford to have read by a confused agent, or add OS-level isolation (a separate user, a VM, a container).
- **Linux and Windows:** the sandbox is macOS-only today.
