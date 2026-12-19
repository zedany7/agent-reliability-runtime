// TX-14: the key provider. Secrets (the Anthropic key, board tokens) are read at runtime from the macOS Keychain by SERVICE NAME, never stored in
// a config, and never printed: an error names the service, never the value.
//   read(service) -> { value } | { error }
// Default: /usr/bin/security find-generic-password -s <service> -w. Override (tests, verification): env BOARD_RUNNER_KEY_CMD = an executable that gets the
// service name as its only argument and prints the secret on stdout. Called by runner.js (outside the sandbox) only.
'use strict';
const { spawnSync } = require('child_process');

function read(service) {
  if (!service || typeof service !== 'string') return { error: 'no Keychain service name given' };
  const cmd = process.env.BOARD_RUNNER_KEY_CMD;
  const r = cmd ? spawnSync(cmd, [service], { encoding: 'utf8', timeout: 15000 }) : spawnSync('/usr/bin/security', ['find-generic-password', '-s', service, '-w'], { encoding: 'utf8', timeout: 15000 });
  const value = String(r.stdout || '').replace(/\r?\n$/, '');
  if (r.error || r.status !== 0 || !value) return { error: `the Keychain item «${service}» is not readable (not created yet?)` };
  return { value };
}

// Replace every secret in a text (a log line, a card comment) before it is written anywhere.
const redact = (text, secrets) => { let s = String(text); for (const k of secrets || []) if (k && k.length >= 8) s = s.split(k).join('[redacted]'); return s; };

module.exports = { read, redact };
