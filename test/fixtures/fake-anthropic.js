// Stand-in for the Anthropic client (api-mode.js, env BOARD_RUNNER_API_CLIENT): no network. Logs every request's messages to FAKE_API_LOG (one JSON per line).
// Asks for approval until the conversation says the owner APPROVED it; then it finishes.
'use strict';
const fs = require('fs');
module.exports = class FakeAnthropic {
  constructor(opts) {
    this.key = (opts || {}).apiKey; // what the real client gets: the key as a constructor option
    this.messages = {
      create: async (req, opts) => {
        // R1: opts.signal (Stop aborts the call); FAKE_API_MODE=hang: never answers until aborted (a stuck API call); cut: the first reply is
        // text only, cut at max_tokens, then done; cutforever: every reply is cut; refusal: stop_reason refusal
        const signal = opts && opts.signal;
        if (process.env.FAKE_API_MODE === 'hang') {
          fs.appendFileSync(process.env.FAKE_API_LOG, JSON.stringify(req.messages) + '\n');
          return new Promise((res, rej) => { const t = setInterval(() => {}, 1000); if (signal) signal.addEventListener('abort', () => { clearInterval(t); const e = new Error('Request was aborted.'); e.name = 'APIUserAbortError'; rej(e); }, { once: true }); });
        }
        fs.appendFileSync(process.env.FAKE_API_LOG, JSON.stringify(req.messages) + '\n');
        // TX-14: FAKE_API_REQS = a file with one line per request: max_tokens, whether the key arrived and where (never the key itself).
        if (process.env.FAKE_API_REQS) { const want = process.env.FAKE_API_EXPECT_KEY || '\u0000'; fs.appendFileSync(process.env.FAKE_API_REQS, JSON.stringify({ max_tokens: req.max_tokens, keyOk: this.key === want, envKey: !!process.env.ANTHROPIC_API_KEY, argvKey: process.argv.join(' ').includes(want) }) + '\n'); }
        // TX-15: FAKE_API_FORBID_FILE = a JSON list of values (board tokens) that must never be in this process's environment or argv; the
        // answer goes to FAKE_API_FORBID_LOG (never the values). FAKE_API_DELAY_MS = wait before answering (a run that stays alive).
        if (process.env.FAKE_API_FORBID_FILE) { const bad = JSON.parse(fs.readFileSync(process.env.FAKE_API_FORBID_FILE, 'utf8')), envVals = Object.values(process.env).join('\n'), argv = process.argv.join(' '); fs.appendFileSync(process.env.FAKE_API_FORBID_LOG, JSON.stringify({ envHit: bad.some((v) => envVals.includes(v)), argvHit: bad.some((v) => argv.includes(v)), checked: bad.length }) + '\n'); }
        if (Number(process.env.FAKE_API_DELAY_MS)) await new Promise((r) => setTimeout(r, Number(process.env.FAKE_API_DELAY_MS)));
        const mode = process.env.FAKE_API_MODE, first = req.messages.length === 1, usage0 = JSON.parse(process.env.FAKE_API_USAGE || '{"input_tokens":10,"output_tokens":5}');
        const finish = (text) => ({ id: 'f' + Math.random(), stop_reason: 'end_turn', usage: usage0, content: [{ type: 'text', text: text || 'All done.\nRESULT: done' }] });
        if (mode === 'done') return finish();
        const cut = (text) => ({ id: 'c' + Math.random(), stop_reason: 'max_tokens', usage: usage0, content: [{ type: 'text', text }] });
        if (mode === 'cut') return first ? cut('Here is the first half of a long answer and then') : finish('Finished after the cut.\nRESULT: done');
        if (mode === 'cutforever') return cut('still writing a very long reply');
        if (mode === 'refusal') return { id: 'r' + Math.random(), stop_reason: 'refusal', usage: usage0, content: [{ type: 'text', text: 'I cannot help with that.' }] };
        if (mode === 'error') throw new Error('overloaded_error 529 (stand-in API error)');
        // TX-15 error classes, shaped like the SDK's errors (status + message); errmid: one tool call, then a 503 (the checkpoint keeps the work)
        const apiErr = (status, msg) => Object.assign(new Error(msg), { status });
        if (mode === 'err401') throw apiErr(401, '401 {"type":"error","error":{"type":"authentication_error","message":"invalid x-api-key"}}');
        if (mode === 'err429') throw apiErr(429, '429 {"type":"error","error":{"type":"rate_limit_error","message":"rate limit"}}');
        if (mode === 'err500') throw apiErr(500, '500 {"type":"error","error":{"type":"api_error","message":"Internal server error"}}');
        if (mode === 'timeout') { const e = new Error('Request timed out.'); e.name = 'APIConnectionTimeoutError'; throw e; }
        if (mode === 'errmid') { if (first) return { id: 'e1', stop_reason: 'tool_use', usage: usage0, content: [{ type: 'text', text: 'Looking around.' }, { type: 'tool_use', id: 'tu-e', name: 'list_dir', input: { path: '.' } }] }; throw apiErr(503, '503 {"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}'); }
        // leak: the model "repeats" the key in its text (it must never reach a file); probe: tool calls from FAKE_PROBE ([{ name, input }]), then done
        if (mode === 'leak') return first ? { id: 'k1', stop_reason: 'tool_use', usage: usage0, content: [{ type: 'text', text: 'my key is ' + this.key }, { type: 'tool_use', id: 'tu-k', name: 'list_dir', input: { path: '.' } }] } : finish();
        if (mode === 'probe') return first ? { id: 'p1', stop_reason: 'tool_use', usage: usage0, content: JSON.parse(process.env.FAKE_PROBE).map((c, i) => ({ type: 'tool_use', id: 'tu-p' + i, name: c.name, input: c.input })) } : finish();
        // FAKE_API_MODE=loop: never finishes; every reply is a tool call (list_dir) with a fixed usage (FAKE_API_USAGE JSON), to drive the budget / turn cap.
        if (mode === 'loop') return { id: 'l' + Date.now() + Math.random(), stop_reason: 'tool_use', usage: JSON.parse(process.env.FAKE_API_USAGE || '{"input_tokens":1000,"output_tokens":1000}'), content: [{ type: 'tool_use', id: 'tu' + Math.random(), name: 'list_dir', input: { path: '.' } }] };
        const approved = JSON.stringify(req.messages).includes('The owner APPROVED');
        const usage = { input_tokens: 10, output_tokens: 5 };
        if (approved) return { id: 'm2', stop_reason: 'end_turn', usage, content: [{ type: 'text', text: 'Went ahead as approved.' }] };
        return { id: 'm1', stop_reason: 'tool_use', usage, content: [{ type: 'text', text: 'I need approval.' }, { type: 'tool_use', id: 'tu1', name: 'request_approval', input: { reason: 'delete the old folder' } }] };
      },
    };
  }
};
