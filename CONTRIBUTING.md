# Contributing

- Node.js >= 20, CommonJS, no build step. Keep the dependency list short: today it is only `@anthropic-ai/sdk`.
- `npm test` must pass. It makes no network calls and needs no API key. Every test has a time limit; a test must clean up every process and temp folder it creates.
- New behaviour comes with a test. Reliability fixes come with a test that failed before the fix.
- Never weaken the sandbox to make a test pass.
- Never commit keys, tokens, `.env` files or real customer data, even in fixtures. Use made-up values such as `sk-test-not-a-real-key-000000` and `example.test` addresses.
- Small pull requests, one topic each. By contributing you agree your work is released under the Apache License 2.0.
