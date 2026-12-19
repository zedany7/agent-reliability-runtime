// TX-14: the budgets of API runs.
//   Daily ledger per business: <home>/usage-YYYY-MM-DD.json, updated after every API call (lock + atomic rename), actual cost and tokens.
//   guard(...)  the pre-call check: the most the next call could cost vs the card and the day budget left.
//   report(...) the usage per business, from the ledger (runner.js usage).
'use strict';
const fs = require('fs');
const path = require('path');
const lib = require('./prices');

const pad = (n) => String(n).padStart(2, '0');
const dayOf = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const file = (home, day) => path.join(home, `usage-${day}.json`);
const empty = (day) => ({ day, usd: 0, calls: 0, input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, cards: {} });
const read = (home, day) => { try { return { ...empty(day), ...JSON.parse(fs.readFileSync(file(home, day), 'utf8')) }; } catch (e) { return empty(day); } };

const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
// A lock = a folder that only one process can create; one older than 10 s is stale and taken over.
function withLock(home, fn) {
  const lock = path.join(home, 'usage.lock'); fs.mkdirSync(home, { recursive: true });
  for (let i = 0; ; i++) {
    try { fs.mkdirSync(lock); break; } catch (e) {
      if (e.code !== 'EEXIST') throw e;
      try { if (Date.now() - fs.statSync(lock).mtimeMs > 10000) { fs.rmdirSync(lock); continue; } } catch (x) { continue; }
      if (i > 400) throw new Error('usage ledger is locked');
      sleep(25);
    }
  }
  try { return fn(); } finally { try { fs.rmdirSync(lock); } catch (e) { /* gone */ } }
}

// Add one call's actual usage and cost. -> the day's totals after the update.
function record(home, day, { card, usd, usage }) {
  return withLock(home, () => {
    const l = read(home, day), u = usage || {};
    l.usd = +(l.usd + usd).toFixed(6); l.calls++;
    for (const k of ['input_tokens', 'output_tokens', 'cache_read_input_tokens', 'cache_creation_input_tokens']) l[k] += u[k] || 0;
    if (card) { const c = l.cards[card] || (l.cards[card] = { usd: 0, calls: 0 }); c.usd = +(c.usd + usd).toFixed(6); c.calls++; }
    const f = file(home, day), tmp = `${f}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(l, null, 1)); fs.renameSync(tmp, f);
    return l;
  });
}

// The most one call could cost: the request's input estimated as chars/3 tokens, ALL priced as a cache write (1.25x the input price), plus max_tokens at the output price.
function maxCallCost(model, requestChars, maxTokens) {
  const p = lib.priceOf(model) || lib.priceOf('opus-5-5');
  return ((Math.ceil(requestChars / 3) * p[0] * 1.25) + maxTokens * p[4]) / 1e6;
}

// -> null (the call may go) or { kind: 'card' | 'day', text }. cardLeft / dayLeft in USD (Infinity = no limit).
function guard({ model, requestChars, maxTokens, cardLeft, dayLeft }) {
  const worst = maxCallCost(model, requestChars, maxTokens), m = (v) => '$' + v.toFixed(4);
  if (worst > cardLeft) return { kind: 'card', worst, text: `pre-call guard: the next call could cost up to ${m(worst)}, more than the ${m(Math.max(0, cardLeft))} left of the card budget; no call made` };
  if (worst > dayLeft) return { kind: 'day', worst, text: `pre-call guard: the next call could cost up to ${m(worst)}, more than the ${m(Math.max(0, dayLeft))} left of today's business budget; no call made` };
  return null;
}

// The ledger of the last `days` days (today first): [{ day, usd, calls, tokens… , cards }] (days without a file are left out).
function report(home, days, now) {
  const out = [];
  for (let i = 0; i < days; i++) { const d = new Date(now.getTime() - i * 86400000), day = dayOf(d); if (fs.existsSync(file(home, day))) out.push(read(home, day)); }
  return out;
}

module.exports = { dayOf, file, read, record, maxCallCost, guard, report, withLock };
