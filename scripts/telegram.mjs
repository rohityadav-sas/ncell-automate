import {
  api,
  argument,
  ask,
  flag,
  loadConfig,
  main,
  setupTelegramBot,
  waitForAuth,
} from './lib.mjs';

const HELP = `
Usage: npm run telegram:setup [options]

Connect a Telegram bot, rotate its token/webhook, and print a fresh pairing link.

Options:
  --token=...       Bot token from @BotFather
  --pair-code=...   Fixed pairing code (8-64 chars)
  --no-wait         Print the pairing link without waiting
  --pair-timeout=600 Seconds to wait for pairing
  --help            Show this help
`.trim();

await main(async () => {
  if (flag('help')) {
    console.log(HELP);
    return;
  }

  const config = loadConfig();
  await waitForAuth(config);

  const status = await api(config, 'GET', '/status');
  let token = argument('token') ?? process.env.TELEGRAM_BOT_TOKEN;
  if (token === undefined && !status.telegram?.configured) {
    if (!process.stdin.isTTY) {
      throw new Error('Pass --token=... or set TELEGRAM_BOT_TOKEN');
    }
    console.log('Create a private bot with @BotFather, then paste its token.\n');
    token = await ask('Telegram bot token: ');
  }

  const waitMs = flag('no-wait') ? 0 : Number(argument('pair-timeout') ?? 600) * 1000;
  await setupTelegramBot(config, {
    ...(token !== undefined ? { token } : {}),
    ...(argument('pair-code') !== undefined ? { pairCode: argument('pair-code') } : {}),
    waitMs,
  });
});
