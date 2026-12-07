# ncell-automate

[![CI](https://github.com/rohityadav-sas/ncell-automate/actions/workflows/ci.yml/badge.svg)](https://github.com/rohityadav-sas/ncell-automate/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

Runs your daily Ncell rewards script at **00:00 Nepal time** on **Cloudflare Workers Free**, and lets
you control everything from a private **Telegram bot**. No card, no server, no paid Cloudflare
features.

The Worker keeps the `.ncell` script format, opens a warm game session before midnight, and runs the
script in small crash-safe slices. Paid actions are at-most-once, so a killed invocation can never
spin, scratch or pay a math entry fee twice.

> **One deployment = one Ncell account.** Each person should fork this repo and deploy it to their
> own Cloudflare account. Free-plan limits are shared across all Workers in one Cloudflare account,
> and keeping accounts separate keeps failures and quotas isolated.

## Requirements

- A **Cloudflare account** on the Free plan.
- **Node.js 22.12+** and npm. The repo includes `.nvmrc`; run `nvm use` if you use nvm.
- A **Telegram** account and a bot token from [@BotFather](https://t.me/BotFather).
- Your **Ncell number** and phone, for a one-time OTP login.
- macOS, Linux, WSL, or native Windows.

## Quick start

```sh
git clone https://github.com/rohityadav-sas/ncell-automate.git
cd ncell-automate
npm install
npm run setup
```

`npm run setup` does the whole first-time setup:

1. logs you in to Cloudflare with `wrangler login` if needed;
2. deploys the Worker;
3. generates a strong `ADMIN_TOKEN` and stores it as a Worker secret;
4. asks for your Ncell number and saves it as the `NCELL_NUMBER` secret;
5. asks for your Telegram bot token and connects the webhook;
6. prints a **pairing link** — open it, press **Start**, and the chat pairs itself;
7. waits while you send `/login` and `/otp 123456` in Telegram;
8. runs a safe `game status` + `game ranks` check that spends no game tokens;
9. saves everything except secrets to `.ncell-automate.json` (mode `600`, gitignored).

You can rerun `npm run setup` at any time. It reuses the existing Worker, Telegram chat and Ncell
session. If you prefer to enter the OTP in the terminal, use:

```sh
npm run setup -- --number=98XXXXXXXX --otp=123456
```

### Setup options

| Option | Meaning |
|---|---|
| `--telegram-token=...` | Bot token from @BotFather (otherwise prompt) |
| `--pair-code=...` | Fixed Telegram pairing code (8–64 chars) |
| `--number=98XXXXXXXX` | Ncell number for this deployment (saved as a Worker secret) |
| `--otp=123456` | Complete login without waiting in Telegram |
| `--url=https://...` | Use an already deployed Worker; skips deploy |
| `--no-deploy` | Do not deploy; use the saved Worker URL |
| `--no-telegram` | Skip Telegram setup (CLI-only) |
| `--no-login` | Skip the Ncell login step |
| `--no-wait` | Do not wait for pairing or login |
| `--no-smoke` | Skip the safe check |
| `--help` | Show all options |

## Telegram bot

After pairing, the bot is the control panel. Send `/help` to see the same list. This is the complete
menu; `/start` stays hidden because Telegram pairing links use it.

| Command | Purpose |
|---|---|
| `/login` | Send an OTP to the number saved at setup |
| `/otp 123456` | Verify the OTP and arm midnight |
| `/script` | Show the active `.ncell` script |
| `/script set` | Replace the script; send the new script as the next message |
| `/status` | Account, schedule, last run and weekly rank |
| `/help` | Show every command |

The script runs only at **00:00 Nepal time**. There is no manual-run command in the bot.

Only **private chats** are accepted. Only one chat can be paired. Every command from another chat is
rejected before it can spend anything.

The bot reports each script step as it completes. Steps are grouped per slice, so a burst can arrive
in one message; the run summary arrives at the end.

### `/status`

`/status` reads saved data only; it makes no Ncell requests. Example:

```text
Account: 98******78
Script: default

Next script start: 16/01/2027 00:00:00 NPT
Free 100MB claimed: 15/01/2027 00:10:01 NPT
Next claim window: 16/01/2027 00:10:01 NPT

Last run: ok — 13/13 steps in 2m 14s
Weekly rank: #1234 — 100MB
```

- **Next script start** is the next automatic midnight run.
- **Free 100MB claimed** is the last successful purchase of plan `1225`; the next claim window opens
  24 hours later.
- **Last run** shows the completed steps, duration and failing line when a run fails.
- **Weekly rank** comes from the last `ncell game ranks` step. It shows `not collected yet` before the
  first run and `outside prize bands` when the current rank wins nothing this week.

### Pairing links

`npm run setup` prints a link like:

```text
https://t.me/your_bot?start=1a2b3c4d5e6f7890
```

Opening it and pressing **Start** pairs the chat automatically. The code is stored in
`.ncell-automate.json` only so setup can build this link; there is no pairing command.

To switch Telegram accounts, run `npm run telegram:reset`, then `npm run setup`. To rotate the bot
token or webhook secret, run `npm run telegram:setup` and use the fresh link it prints.

## How the schedule works

Nepal Standard Time is UTC+05:45 all year. Midnight in Nepal is **18:15 UTC**.

| UTC | Nepal | What happens |
|---|---|---|
| 18:13:30 | 23:58:30 | Warm-up alarm opens the game page and stores cookies/CSRF |
| 18:14:55 | 23:59:55 | Second alarm sleeps until the exact millisecond |
| **18:15:00.000** | **00:00:00** | First request goes out; slices follow immediately |
| 18:20 | 00:05 | Cron watchdog: re-arms, resumes a stalled chain, or runs late |

Cloudflare alarms are best effort and can be delayed by about a minute. The 90-second warm-up absorbs
normal delay. If the alarm is missed entirely, the 00:05 cron starts the run late instead of skipping
the day.

## Daily free plan

The default script starts with:

```text
ncell plans subscribe 1225 --yes
```

Plan `1225` is the free 100 MB daily data pack. Ncell only makes it claimable **24 hours after the
last successful claim**, so the Worker remembers the last claim per plan in Durable Object storage:

- a second run on the same Nepal day skips the claim immediately;
- the next day's run waits for the recorded 24-hour window to reopen, without sending requests while
  it waits;
- if Ncell is late, only the `plans subscribe` line is retried every **5 seconds**, up to **30
  minutes** — the game steps do not restart;
- if the retry window expires, the step is reported as failed and the remaining game steps still run;
- a duplicate purchase (`PSU2003`) counts as success, so a crash or retry cannot buy the plan twice.

Because the plan step is first, the games start after the claim succeeds. If the last claim happened
at 00:10, tomorrow's claim usually happens around 00:10 as well. `/status` shows the exact claim time
and when the next window opens.

Retry defaults can be changed with Worker vars:

| Variable | Default | Meaning |
|---|---|---|
| `PLAN_RETRY_MS` | `5000` | Delay between claim retries |
| `PLAN_RETRY_WINDOW_MS` | `1800000` | Maximum retry window (30 minutes) |
| `PLAN_MAX_WAIT_MS` | `7200000` | Skip instead of waiting longer than 2 hours for a known window |

## Your script

The default `daily.ncell` is a normal Ncell reward routine:

```text
#Subscribe to 100MB free plan daily
ncell plans subscribe 1225 --yes

# Daily rewards
ncell game check-in
ncell game claim-task 1,2,3,4,5,6,7,8

# Spinner reward
ncell game spin --count 5
ncell game claim-task 22

# Scratch card reward
ncell game scratch --count 4
ncell game claim-task 23

# Math reward
ncell game math --count 1
ncell game claim-task 26

# Game Warrior reward
ncell game claim-task 18

# Spend remaining tokens
ncell game spin --count all

# Final checks
ncell game status
ncell game ranks
```

Edit it from Telegram with `/script set`, or edit `daily.ncell` and redeploy. Supported lines:

- `plans subscribe <plan-id> [--category <id>]`
- `game check-in`
- `game claim-task <ids>` or `game claim-task all`
- `game spin|scratch|math --count <n|all> --delay <1.5|2s|3m|1h>`
- `game status`
- `game ranks` (saves the weekly rank and prize band shown by `/status`)

Blank lines and `#` comments are ignored. A typo is rejected when you save the script, not at
midnight. `plans subscribe` spends Ncell balance; spin, scratch and math spend game tokens. Remove
steps you do not want, especially if your token balance is low. There is no reset command; to restore
the default, edit `daily.ncell` and redeploy, or paste its contents with `/script set`.

## Free plan design

Workers Free allows **10 ms CPU** and **50 outgoing requests per invocation**. The default script
needs about 250 requests, so it cannot run in one invocation.

- The engine runs **slices** of at most 32 requests. Each slice is a fresh Durable Object alarm with
  a fresh request/CPU budget.
- A hard limit of 46 requests per slice stays below Cloudflare's 50-subrequest cap.
- If a slice is killed, the budget is **halved** (down to 10) and remembered for later days.
- Progress is saved per action. A kill during spin 3 continues with spin 4.
- Telegram messages are sent after a slice, never before the 00:00 check-in.
- SQLite-backed Durable Objects are used because they are available on the Free plan.
- There are no runtime dependencies, no `limits.cpu_ms`, and no paid features.

On the Free plan, exceeding a limit returns an error; it cannot bill you.

### Why each person deploys their own copy

A deployment stores exactly **one Ncell session**, **one plan-claim record**, **one weekly rank**, and
**one Telegram chat**. Cloudflare's Free-plan request and Durable Object limits are shared by all
Workers in one Cloudflare account. If several people deploy into the same account, they share those
limits and one runaway script can affect everyone.

The recommended setup is therefore:

1. each person forks this repository;
2. each person deploys to their own Cloudflare account;
3. each deployment controls their own Ncell number.

## CLI fallback

Everything the bot does is also available from the command line:

```sh
npm run login    # log in, safe check, arm midnight
npm run smoke    # safe test; spends nothing
npm run status   # account, schedule, last result and rank
```

`npm run login -- --force` requests a fresh OTP when the saved session is no longer valid.
`npm run setup -- --no-telegram` is useful if you only want CLI control. `npm run telegram:setup`
connects or rotates the bot later.

## Configuration

Worker secrets:

| Secret | Purpose |
|---|---|
| `ADMIN_TOKEN` | Protects the HTTP API; generated by setup |
| `NCELL_NUMBER` | The one Ncell number this deployment logs in to; saved by setup |
| `TELEGRAM_BOT_TOKEN` | Bot token from @BotFather |
| `TELEGRAM_WEBHOOK_SECRET` | Rejects forged Telegram webhooks |
| `TELEGRAM_PAIR_CODE` | One-time code for the first private chat |

Optional Worker vars:

| Variable | Default | Purpose |
|---|---|---|
| `NOTIFY_URL` | unset | POST a short failure alert (for example an ntfy topic) |
| `STOP_ON_ERROR` | `true` | Set `false` to continue after a failed command |
| `PLAN_RETRY_MS` | `5000` | Plan-claim retry interval |
| `PLAN_RETRY_WINDOW_MS` | `1800000` | Plan-claim retry window |
| `PLAN_MAX_WAIT_MS` | `7200000` | Maximum pre-wait for a known 24-hour window |

Set a secret with `npx wrangler secret put NAME`, or add a non-secret var to `wrangler.jsonc`.
`NCELL_API_BASE`, `NCELL_GAME_BASE`, `TELEGRAM_API_BASE` and `NCELL_TEST_TARGET_IN_MS` are test-only
overrides; leave them unset in production.

## Security and privacy

- The bot token, webhook secret, pairing code, Ncell number and admin token are **Cloudflare
  secrets**, never committed to the repository.
- `.ncell-automate.json` is gitignored and written with mode `600`. It contains the Worker URL, admin
  token, Telegram pairing code and Ncell number.
- Only one private Telegram chat can be paired. Commands from every other chat are rejected.
- The Telegram webhook requires Telegram's `X-Telegram-Bot-Api-Secret-Token` header.
- OTPs are sent to your private bot chat. Telegram is the trust boundary; if that is not acceptable,
  use the CLI login instead and skip Telegram.
- To rotate the bot token, revoke it in @BotFather and run `npm run telegram:setup`.
- Never share `.ncell-automate.json`, `.dev.vars`, or your Worker secrets.

## Troubleshooting

**The bot does not answer.**
Run `npm run status` and check that Telegram is `paired`. Re-run `npm run telegram:setup` to refresh
the webhook and pairing link. `npx wrangler tail` shows Worker logs.

**Setup says Telegram is not configured.**
Create a bot with @BotFather and rerun `npm run setup -- --telegram-token=...`.

**The OTP expired or login failed.**
Send `/login` again, then `/otp <new code>`. The number is fixed at setup; to change it, rerun
`npm run setup -- --number=98XXXXXXXX`. If the refresh token was revoked, a fresh login is required.

**The plan was not claimable.**
Ncell enforces 24 hours from the last successful claim. The Worker waits for the window and retries
only the claim line every 5 seconds for up to 30 minutes. `/status` shows the recorded claim time.

**A game step fails with `low_balance`.**
The account does not have enough game tokens for that step. Remove or reduce the step with
`/script set`, or edit `daily.ncell` and redeploy.

**The safe check fails.**
`npm run smoke` verifies that Cloudflare can reach Ncell, that the game page still has the expected
HTML, and that the leaderboard loads. If it fails, check `npm run status` and `npx wrangler tail`.
Ncell can change its site or block Cloudflare egress IPs.

**Cloudflare says a limit was exceeded.**
Free-plan limits are account-wide. Wait for the daily reset, or move this deployment to its own
Cloudflare account. The Worker never enables paid features or overages.

## Tests

```sh
npm run check      # TypeScript
npm test           # parser, game page, status formatting, engine, retry and crash fuzz
npm run test:e2e   # real workerd + Durable Object against fake Ncell/Telegram
npm run bench      # CPU cost of a math game
```

The e2e suite logs in, pairs Telegram, checks the reduced command surface, edits scripts, waits for
the scheduled run, checks step reporting and the `/status` dashboard, and exercises rank/prize
persistence plus the midnight path. It uses local fakes and does not touch a real Ncell account.

For local development:

```sh
npm run dev
curl "http://localhost:8787/__scheduled?cron=20+18+*+*+*"
```

## Files

| File | Purpose |
|---|---|
| `src/index.ts` | HTTP routes, Telegram webhook and cron handler |
| `src/scheduler.ts` | Durable Object: alarms, warm-up, slices, admin/Telegram methods |
| `src/engine.ts` | Resumable script executor, request budget, crash recovery, rank persistence |
| `src/script.ts` | `.ncell` parser |
| `src/account.ts` | OTP login, token refresh, plan purchase, encrypted game URL |
| `src/game.ts` | Game endpoints, cookies, CSRF, redirects, leaderboard rank/prize |
| `src/math.ts` | Safe arithmetic solver (no `eval`) |
| `src/format.ts` | `/status` dashboard and run formatting |
| `src/telegram.ts` | Webhook verification, pairing, commands, command menu |
| `src/telegram-api.ts` | Minimal Bot API client |
| `src/do.ts` | Durable Object lookup |
| `src/util.ts` | Errors, time-zone and duration helpers |
| `scripts/setup.mjs` | One-command deploy + Ncell number + Telegram + login + safe check |
| `scripts/lib.mjs` | Shared CLI helpers |
| `scripts/login.mjs` | CLI login, safe check and arm |
| `scripts/telegram.mjs` | Connect or rotate the Telegram bot |
| `scripts/telegram-reset.mjs` | Clear the paired Telegram chat |
| `scripts/status.mjs` | Formatted status |
| `scripts/smoke.mjs` | Safe no-token live test |
| `daily.ncell` | Default daily script |

## License

[MIT](LICENSE)
