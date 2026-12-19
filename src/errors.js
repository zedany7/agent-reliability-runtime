// TX-15 §8: every error of an API run ends on the card with a state and a plain-English reason. Pure functions, no network.
//   apiError(e) -> { subtype, kind, text }  an error thrown by the Anthropic client (or the stand-in), sorted by class:
//     auth (401/403), rate (429), server (5xx, 529 overloaded), timeout, other. The text says what happened and what to do. No class ever switches
//     the engine: the run ends `failed`, the checkpoint keeps the work (a new Run resumes it).
//   refusalNote(list) -> the card line for the tool calls the guards refused in a run ('' = none)
'use strict';

const ADVICE = {
  auth: 'the API refused the key: the owner checks the Keychain item board-runner-anthropic; nothing else was tried',
  rate: 'rate or spend limit reached: the work is kept in the checkpoint; press Run later to resume',
  server: 'the API is down or overloaded: the work is kept in the checkpoint; press Run to resume',
  timeout: 'the API did not answer in time: the work is kept in the checkpoint; press Run to resume',
  other: 'the work is kept in the checkpoint; press Run to resume',
};

function classOf(e) {
  const msg = String((e && e.message) || e || ''), name = String((e && (e.name || (e.constructor && e.constructor.name))) || '');
  const status = Number(e && e.status) || Number((msg.match(/\b(401|403|429|5\d\d)\b/) || [])[1]) || 0;
  if (/timeout/i.test(name) || /timed?\s?out|ETIMEDOUT|\btimeout\b/i.test(msg)) return 'timeout';
  if (status === 401 || status === 403 || /authentication_error|invalid x-api-key/i.test(msg)) return 'auth';
  if (status === 429 || /rate_limit_error/i.test(msg)) return 'rate';
  if (status >= 500 || /overloaded_error|api_error/i.test(msg)) return 'server';
  return 'other';
}

function apiError(e) {
  const kind = classOf(e), msg = String((e && e.message) || e || 'unknown error').replace(/\s+/g, ' ').trim();
  return { kind, subtype: kind === 'other' ? 'error_api' : 'error_api_' + kind, text: `API error: ${msg.slice(0, 60)} · ${ADVICE[kind]}` };
}

function refusalNote(list) {
  const l = Array.isArray(list) ? list : [];
  if (!l.length) return '';
  return ` · ${l.length} tool call${l.length > 1 ? 's' : ''} refused by the sandbox / guards (first: ${String(l[0]).slice(0, 100)})`;
}

module.exports = { apiError, classOf, refusalNote, ADVICE };
