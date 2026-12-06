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

- Ncell tokens and the optional plan-claim record live in the Worker's Durable Object storage.
- Telegram bot token, webhook secret, pairing code, and `ADMIN_TOKEN` are Cloudflare Worker secrets.
- `.ncell-automate.json` on your machine contains the Worker URL, `ADMIN_TOKEN`, and Telegram pairing
  code. It is gitignored and written with mode `600`.

## If a secret leaks

1. Revoke the bot token with @BotFather.
2. Run `npx wrangler secret put ADMIN_TOKEN` with a new token and update `.ncell-automate.json`.
3. Run `npm run telegram:setup` to set a new bot token, webhook secret, and pairing code.
4. Send `/logout` and log in to Ncell again if the Ncell session was exposed.

Never paste `.ncell-automate.json`, `.dev.vars`, OTPs, or Worker secrets into an issue or chat.
