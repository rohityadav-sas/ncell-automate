# Security

This project handles an Ncell session, a Telegram bot token, and an admin token. Treat the deployment
as personal infrastructure.

## Reporting a vulnerability

Please do not open a public issue for a security problem. Contact the repository owner privately and
include:

- what the issue is;
- how to reproduce it;
- whether any deployed Worker or account is affected.

## What is stored where

- Ncell tokens, the optional plan-claim record, and the last weekly rank live in the Worker's Durable
  Object storage.
- Telegram bot token, webhook secret, pairing code, `NCELL_NUMBER`, and `ADMIN_TOKEN` are Cloudflare
  Worker secrets.
- `.ncell-automate.json` on your machine contains the Worker URL, `ADMIN_TOKEN`, Ncell number, and
  Telegram pairing code. It is gitignored and written with mode `600`.

## If a secret leaks

1. Revoke the bot token with @BotFather.
2. Run `npx wrangler secret put ADMIN_TOKEN` with a new token and update `.ncell-automate.json`.
3. Run `npm run telegram:setup` to set a new bot token, webhook secret, and pairing code.
4. If the Ncell session was exposed, log in again with `npm run setup -- --number=98XXXXXXXX`; this
   replaces the saved session.

Never paste `.ncell-automate.json`, `.dev.vars`, OTPs, or Worker secrets into an issue or chat.
