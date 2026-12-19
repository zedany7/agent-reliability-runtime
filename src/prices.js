// Model list prices and the cost of one API call (pricing table + weigh), taken verbatim from the original runner's usage module.
'use strict';
// API list prices, USD per million tokens: [input, cacheWrite5m, cacheWrite1h, cacheRead, output].
// Source: platform.claude.com/docs/en/about-claude/pricing (read 14.12.2026; checked against the published table on 19.12.2026). First match wins.
const PRICES = [
  [/fable-5-2|mythos-5-2/, [8, 10, 16, 0.2, 40]],
  [/fable-5-1|mythos-5-1/, [10, 12.5, 20, 0.25, 50]],
  [/fable|mythos/, [10, 12.5, 20, 1, 50]],
  [/opus-5-5/, [4, 5, 8, 0.2, 20]],
  [/opus-4-1|opus-4-2025|opus-4$/, [15, 18.75, 30, 1.5, 75]],
  [/opus/, [5, 6.25, 10, 0.5, 25]],
  [/sonnet-5-5/, [2, 2.5, 4, 0.1, 10]],
  [/sonnet-5/, [2, 2.5, 4, 0.2, 10]],
  [/sonnet/, [3, 3.75, 6, 0.3, 15]],
  [/haiku-5-5/, [0.1, 0.125, 0.2, 0.01, 0.5]],
  [/haiku/, [1, 1.25, 2, 0.1, 5]],
];
const HAIKU55_LONG = [0.5, 0.625, 1, 0.05, 2.5];

function priceOf(model) {
  if (!model || model === '<synthetic>') return null;
  for (const [re, p] of PRICES) if (re.test(model)) return p;
  return PRICES[3][1]; // unknown model: weigh as Opus 5.5
}

// One API call's usage -> { usd, raw, ctx }. ctx = the size of that call (what «subagent_tokens» reports).
function weigh(usage, model) {
  const inp = usage.input_tokens || 0, out = usage.output_tokens || 0;
  const cr = usage.cache_read_input_tokens || 0, cw = usage.cache_creation_input_tokens || 0;
  const cc = usage.cache_creation || {};
  const cw1h = Math.min(cw, cc.ephemeral_1h_input_tokens || 0), cw5m = cw - cw1h;
  const ctx = inp + cr + cw + out;
  let p = priceOf(model);
  const parts = [inp, cw5m, cw1h, cr, out];
  if (!p) return { usd: 0, raw: ctx, ctx, parts };
  if (/haiku-5-5/.test(model) && inp + cr + cw > 100000) p = HAIKU55_LONG;
  // Published API list prices for every part, cache reads included. The table is a snapshot: check it against the provider's pricing page.
  const usd = (inp * p[0] + cw5m * p[1] + cw1h * p[2] + cr * p[3] + out * p[4]) / 1e6;
  return { usd, raw: ctx, ctx, parts };
}

module.exports = { PRICES, priceOf, weigh };
