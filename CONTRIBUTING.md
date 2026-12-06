# Contributing

Thanks for improving ncell-automate.

## Development

Use Node 22.12 or newer.

```sh
npm install
npm run check
npm test
npm run test:e2e
```

The e2e tests start a local Worker with `wrangler dev` and use fake Ncell and Telegram servers. They
do not touch a real Ncell account.

## Rules

- Keep the project on **Cloudflare Workers Free**: no paid features, no `limits.cpu_ms`, no runtime
  dependencies.
- Keep the Worker within **50 subrequests per invocation** (the slice default is 32, hard cap 46).
- Do not commit `.ncell-automate.json`, `.dev.vars`, `.wrangler`, tokens, phone numbers, or OTPs.
- Preserve crash safety and at-most-once paid actions.
- Update `README.md` when you add or change a bot command, setup option, or environment variable.

## Pull requests

Describe the behavior change, the tests you ran, and any live-Ncell observations. If you change the
`.ncell` parser or the scheduler, add a test that covers the failure path, not just the happy path.
