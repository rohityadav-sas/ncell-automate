import { getScheduler } from './do';
import { formatStatus, maskNumber } from './format';
import { sendTelegram, telegramCall } from './telegram-api';
import { errorMessage, formatNpt } from './util';

interface TelegramUpdate {
  update_id?: number;
  message?: {
    message_id?: number;
    chat?: { id?: number; type?: string };
    text?: string;
  };
}

/** Commands shown in Telegram's command menu. `/start` stays hidden because pairing links use it. */
export const BOT_COMMANDS = [
  { command: 'login', description: 'Send the Ncell OTP' },
  { command: 'otp', description: 'Verify the Ncell OTP' },
  { command: 'script', description: 'Show or edit the active script' },
  { command: 'status', description: 'Account, schedule, last run and rank' },
  { command: 'help', description: 'Show every command' },
] as const;

function safeEqual(given: string, expected: string | undefined): boolean {
  if (!expected || given === '') return false;
  const left = new TextEncoder().encode(given);
  const right = new TextEncoder().encode(expected);
  return left.byteLength === right.byteLength && crypto.subtle.timingSafeEqual(left, right);
}

function helpText(): string {
  return [
    'Ncell automation',
    '',
    'Account',
    '/login — send an OTP to the number saved at setup',
    '/otp 123456 — verify the OTP',
    '',
    'Script',
    '/script — show the active script',
    '/script set — replace it (send the script as the next message)',
    '',
    'Runs',
    '/status — account, schedule, last run and weekly rank',
    '',
    '/help — show this list',
    '',
    'The script runs automatically at 00:00 Nepal time.',
  ].join('\n');
}

function pairText(): string {
  return [
    'This bot is private.',
    '',
    'Open the pairing link printed by `npm run setup` and press Start.',
    'If you no longer have it, rerun `npm run setup` on the machine that deployed the bot.',
  ].join('\n');
}

async function pairChat(
  env: Env,
  stub: ReturnType<typeof getScheduler>,
  chatId: number,
  code: string,
): Promise<void> {
  if (!env.TELEGRAM_PAIR_CODE || env.TELEGRAM_PAIR_CODE.length < 8) {
    await sendTelegram(env, chatId, 'Pairing is not configured on the Worker. Run `npm run setup` again.');
    return;
  }
  if (!safeEqual(code, env.TELEGRAM_PAIR_CODE)) {
    await sendTelegram(env, chatId, 'Invalid pairing code.');
    return;
  }
  const result = await stub.setTelegramChat(chatId);
  await sendTelegram(
    env,
    chatId,
    result.paired
      ? `✅ Paired.\n\n${helpText()}`
      : 'Another chat is already paired. Run `npm run telegram:reset` on the machine that deployed the bot to switch chats.',
  );
}

async function processUpdate(env: Env, update: TelegramUpdate): Promise<void> {
  const message = update.message;
  const chatId = message?.chat?.id;
  if (message?.text === undefined || chatId === undefined || message.chat?.type !== 'private') return;

  const text = message.text.trim();
  if (text === '') return;
  const stub = getScheduler(env);
  const paired = await stub.telegramChat();

  if (!text.startsWith('/')) {
    if (paired === chatId) {
      const saved = await stub.saveScriptEdit(chatId, text);
      if (saved.saved) {
        await sendTelegram(
          env,
          chatId,
          `✅ Script saved (${saved.steps} step${saved.steps === 1 ? '' : 's'}, ${saved.bytes} bytes). It will be used at the next run.`,
        );
      }
    }
    return;
  }

  const [raw, ...args] = text.split(/\s+/);
  const command = (raw.split('@')[0] ?? '').toLowerCase();

  if (command === '/start' || command === '/help') {
    const code = args[0];
    if (command === '/start' && code !== undefined && paired !== chatId) {
      await pairChat(env, stub, chatId, code);
      return;
    }
    await sendTelegram(env, chatId, paired === chatId ? helpText() : pairText());
    return;
  }

  if (paired !== chatId) {
    await sendTelegram(env, chatId, 'Not authorized. Open the pairing link printed by `npm run setup` and press Start.');
    return;
  }

  // `/script set` may carry the whole script on the following lines in the same message.
  const scriptSet = /^\/script(?:@\w+)?\s+set(?:\s+([\s\S]*))?$/i.exec(text);
  if (scriptSet) {
    const source = (scriptSet[1] ?? '').trim();
    if (source !== '') {
      const saved = await stub.setScript(source);
      await sendTelegram(
        env,
        chatId,
        `✅ Script saved (${saved.steps} step${saved.steps === 1 ? '' : 's'}, ${saved.bytes} bytes). It will be used at the next run.`,
      );
    } else {
      await stub.prepareScriptEdit(chatId);
      await sendTelegram(
        env,
        chatId,
        '📝 Send the new .ncell script as your next message.\n\nThe edit window closes in 10 minutes.',
      );
    }
    return;
  }

  // Any other command abandons a half-finished script edit.
  await stub.cancelScriptEdit(chatId);

  switch (command) {
    case '/login': {
      const result = await stub.requestOtp();
      const note = args.length > 0 ? '\n\nThe number is fixed at setup; extra input was ignored.' : '';
      await sendTelegram(
        env,
        chatId,
        `📩 OTP sent to ${maskNumber(result.msisdn)}.\nReply with: /otp <code>${note}`,
      );
      return;
    }
    case '/otp': {
      const code = args[0];
      if (!code) {
        await sendTelegram(env, chatId, 'Usage: /otp 123456');
        return;
      }
      const result = await stub.verifyPendingOtp(code);
      const status = await stub.status();
      await sendTelegram(
        env,
        chatId,
        `✅ Logged in as ${maskNumber(result.msisdn)}.\nNext script start: ${
          status.target ? formatNpt(status.target) : 'not armed'
        }`,
      );
      return;
    }
    case '/status': {
      await sendTelegram(env, chatId, formatStatus(await stub.status()));
      return;
    }
    case '/script': {
      if (args[0] === 'set') {
        await stub.prepareScriptEdit(chatId);
        await sendTelegram(
          env,
          chatId,
          '📝 Send the new .ncell script as your next message.\n\nThe edit window closes in 10 minutes.',
        );
        return;
      }
      if (args.length > 0) {
        await sendTelegram(env, chatId, 'Usage: /script (show) or /script set (replace)');
        return;
      }
      const script = await stub.getScript();
      const source =
        script.source.length > 3500 ? `${script.source.slice(0, 3497)}...` : script.source;
      await sendTelegram(
        env,
        chatId,
        `Active script (${script.custom ? 'custom' : 'default'}):\n\n${source}\n\nEdit with /script set.`,
      );
      return;
    }
    default:
      await sendTelegram(env, chatId, 'Unknown command. Send /help.');
  }
}

export async function handleTelegram(
  request: Request,
  env: Env,
  ctx: ExecutionContext,
): Promise<Response> {
  if (!env.TELEGRAM_BOT_TOKEN) return new Response('not configured', { status: 503 });
  if (!safeEqual(request.headers.get('x-telegram-bot-api-secret-token') ?? '', env.TELEGRAM_WEBHOOK_SECRET)) {
    return new Response('forbidden', { status: 403 });
  }

  let update: TelegramUpdate;
  try {
    update = (await request.json()) as TelegramUpdate;
  } catch {
    return new Response('ok');
  }

  ctx.waitUntil(
    processUpdate(env, update).catch(async (error) => {
      console.error('[ncell] telegram update failed:', errorMessage(error));
      const chatId = update.message?.chat?.id;
      if (chatId !== undefined) await sendTelegram(env, chatId, `❌ Error: ${errorMessage(error)}`);
    }),
  );
  return new Response('ok');
}

/** Admin-only: point Telegram at this Worker using the token already stored as a secret. */
export async function configureTelegram(request: Request, env: Env): Promise<Response> {
  if (!env.TELEGRAM_WEBHOOK_SECRET) {
    return Response.json({ error: 'TELEGRAM_WEBHOOK_SECRET is not set' }, { status: 400 });
  }
  try {
    const me = await telegramCall<{ username: string }>(env, 'getMe');
    const webhookUrl = `${new URL(request.url).origin}/telegram`;
    await telegramCall(env, 'setWebhook', {
      url: webhookUrl,
      secret_token: env.TELEGRAM_WEBHOOK_SECRET,
      allowed_updates: ['message'],
      drop_pending_updates: true,
    });
    let menu = true;
    try {
      await telegramCall(env, 'setMyCommands', { commands: BOT_COMMANDS });
    } catch (error) {
      menu = false;
      console.warn('[ncell] could not set the Telegram command menu:', errorMessage(error));
    }
    const webhook = await telegramCall<Record<string, unknown>>(env, 'getWebhookInfo');
    const pairUrl =
      env.TELEGRAM_PAIR_CODE && env.TELEGRAM_PAIR_CODE.length >= 8
        ? `https://t.me/${me.username}?start=${encodeURIComponent(env.TELEGRAM_PAIR_CODE)}`
        : null;
    return Response.json({ username: me.username, webhookUrl, webhook, pairUrl, menu });
  } catch (error) {
    return Response.json({ error: errorMessage(error) }, { status: 502 });
  }
}
