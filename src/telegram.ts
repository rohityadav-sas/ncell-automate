import { getScheduler } from './do';
import { formatLast, formatStatus, maskNumber } from './format';
import { sendTelegram, telegramCall } from './telegram-api';
import { DAY_MS, errorMessage, formatNpt } from './util';

interface TelegramUpdate {
  update_id?: number;
  message?: {
    message_id?: number;
    chat?: { id?: number; type?: string };
    text?: string;
  };
}

/** Commands shown in Telegram's command menu. Names must be lowercase letters, digits or underscores. */
export const BOT_COMMANDS = [
  { command: 'start', description: 'Pair this chat or show help' },
  { command: 'help', description: 'Show every command' },
  { command: 'status', description: 'Account, schedule and last run' },
  { command: 'last', description: 'Full last-run log' },
  { command: 'run', description: 'Run the daily script now' },
  { command: 'smoke', description: 'Safe check (no game tokens)' },
  { command: 'pause', description: 'Pause automatic midnight runs' },
  { command: 'resume', description: 'Resume automatic midnight runs' },
  { command: 'script', description: 'Show or edit the active script' },
  { command: 'claim', description: 'Show or seed the plan-claim time' },
  { command: 'subscribe', description: 'Buy a plan now' },
  { command: 'login', description: 'Send an Ncell OTP' },
  { command: 'otp', description: 'Verify the Ncell OTP' },
  { command: 'logout', description: 'Clear the saved Ncell session' },
  { command: 'arm', description: 'Re-arm the next midnight alarm' },
  { command: 'unpair', description: 'Disconnect this chat' },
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
    '/login 98XXXXXXXX — send an OTP',
    '/otp 123456 — verify the OTP and arm midnight',
    '/logout — clear the saved Ncell session',
    '',
    'Runs',
    '/status — account, schedule and last run',
    '/last — full last-run log',
    '/run — run the daily script now',
    '/smoke — safe check (no game tokens)',
    '/pause — pause automatic midnight runs',
    '/resume — resume automatic runs',
    '/arm — re-arm the next midnight alarm',
    '',
    'Script',
    '/script — show the active script',
    '/script set — replace it (send the script as the next message)',
    '/script reset — restore the default script',
    '/cancel — cancel a pending script edit',
    '',
    'Plans',
    '/subscribe <id> [category] — buy a plan now',
    '/claim — last free-plan claim',
    '/claim set <plan> [epoch-ms] — seed the claim time',
    '',
    '/unpair — disconnect this chat',
  ].join('\n');
}

function pairText(env: Env): string {
  if (!env.TELEGRAM_PAIR_CODE || env.TELEGRAM_PAIR_CODE.length < 8) {
    return 'Pairing is not configured on the Worker. Run `npm run setup` again.';
  }
  return [
    'This bot is private.',
    '',
    'Open the link printed by `npm run setup`, or send:',
    '/pair <code>',
    '',
    'The pairing code is in .ncell-automate.json on the machine that deployed the bot.',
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
      ? `✅ Paired.\n\nSend /login 98XXXXXXXX to connect your Ncell account.\n\n${helpText()}`
      : 'Another chat is already paired. Send /unpair from that chat first.',
  );
}

async function claimText(
  stub: ReturnType<typeof getScheduler>,
): Promise<string> {
  const claim = await stub.getPlanClaim();
  if (claim === null) {
    return 'No plan claim recorded yet. The first `plans subscribe` step will create it.';
  }
  return [
    `🎁 Plan ${claim.planId}`,
    `Claimed: ${formatNpt(claim.at)}`,
    `Ncell window reopens: ${formatNpt(claim.at + DAY_MS)}`,
    '',
    'Seed it after a manual purchase with:',
    `/claim set ${claim.planId} <epoch-ms>`,
  ].join('\n');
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
    await sendTelegram(env, chatId, paired === chatId ? helpText() : pairText(env));
    return;
  }

  if (command === '/pair') {
    if (paired === chatId) {
      await sendTelegram(env, chatId, 'This chat is already paired.');
      return;
    }
    await pairChat(env, stub, chatId, args[0] ?? '');
    return;
  }

  if (paired !== chatId) {
    await sendTelegram(env, chatId, 'Not authorized. Send /pair <code> first.');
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
        '📝 Send the new .ncell script as your next message, or /cancel.\n\nThe edit window closes in 10 minutes.',
      );
    }
    return;
  }

  // Any other command cancels a half-finished script edit.
  if (command !== '/script' && command !== '/cancel') await stub.cancelScriptEdit(chatId);

  switch (command) {
    case '/login': {
      const number = args[0];
      if (!number) {
        await sendTelegram(env, chatId, 'Usage: /login 98XXXXXXXX');
        return;
      }
      const result = await stub.requestOtp(number);
      await sendTelegram(
        env,
        chatId,
        `📩 OTP sent to ${maskNumber(result.msisdn)}.\nReply with: /otp <code>`,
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
        `✅ Logged in as ${maskNumber(result.msisdn)}.\nNext run: ${
          status.target ? formatNpt(status.target) : 'not armed'
        }\n\nSend /smoke to test the game page (no tokens).`,
      );
      return;
    }
    case '/logout': {
      await stub.logout();
      await sendTelegram(env, chatId, '🚪 Ncell session cleared.');
      return;
    }
    case '/subscribe': {
      const planId = args[0];
      if (!planId) {
        await sendTelegram(env, chatId, 'Usage: /subscribe <plan-id> [category]');
        return;
      }
      const category = args[1] === undefined ? undefined : Number(args[1]);
      if (category !== undefined && (!Number.isSafeInteger(category) || category < 0)) {
        await sendTelegram(env, chatId, 'Category must be a nonnegative integer.');
        return;
      }
      const result = await stub.subscribeNow(planId, category);
      await sendTelegram(
        env,
        chatId,
        result.already
          ? `ℹ️ Already subscribed to ${result.plan.name} (Rs ${result.plan.price}); no new purchase.`
          : `✅ Subscribed to ${result.plan.name} (Rs ${result.plan.price}).\nPlan ID: ${result.plan.id}`,
      );
      return;
    }
    case '/status': {
      await sendTelegram(env, chatId, formatStatus(await stub.status()));
      return;
    }
    case '/last': {
      const last = await stub.last();
      await sendTelegram(env, chatId, last ? formatLast(last) : 'No runs yet.');
      return;
    }
    case '/run': {
      const result = await stub.runNow();
      await sendTelegram(
        env,
        chatId,
        `🏃 Manual run started (${result.steps} steps). I will report each step here.`,
      );
      return;
    }
    case '/smoke': {
      const result = await stub.smoke();
      await sendTelegram(
        env,
        chatId,
        `🧪 Safe check started (${result.steps} step). No game tokens are spent; your daily script is restored afterwards.`,
      );
      return;
    }
    case '/pause': {
      const result = await stub.pause();
      await sendTelegram(
        env,
        chatId,
        result.runInProgress
          ? '⏸ Automatic runs paused. The current run will finish; manual /run and /smoke still work.\n\nSend /resume to restart the schedule.'
          : '⏸ Automatic runs paused. The midnight alarm is cleared.\n\nManual /run and /smoke still work. Send /resume to restart the schedule.',
      );
      return;
    }
    case '/resume': {
      const result = await stub.resume();
      await sendTelegram(
        env,
        chatId,
        result.runInProgress
          ? '▶️ Automatic runs resumed. The current run is still in progress.'
          : `▶️ Automatic runs resumed.\nNext run: ${result.target ? formatNpt(result.target) : 'not armed'}`,
      );
      return;
    }
    case '/script': {
      if (args[0] === 'reset') {
        const result = await stub.resetScript();
        await sendTelegram(env, chatId, `✅ Default script restored (${result.steps} steps).`);
        return;
      }
      if (args[0] === 'set') {
        await stub.prepareScriptEdit(chatId);
        await sendTelegram(
          env,
          chatId,
          '📝 Send the new .ncell script as your next message, or /cancel.\n\nThe edit window closes in 10 minutes.',
        );
        return;
      }
      const script = await stub.getScript();
      const source =
        script.source.length > 3500 ? `${script.source.slice(0, 3497)}...` : script.source;
      await sendTelegram(
        env,
        chatId,
        `Active script (${script.custom ? 'custom' : 'default'}):\n\n${source}\n\nEdit with /script set or /script reset.`,
      );
      return;
    }
    case '/cancel': {
      await stub.cancelScriptEdit(chatId);
      await sendTelegram(env, chatId, 'Script edit cancelled.');
      return;
    }
    case '/claim': {
      if (args[0] !== 'set') {
        await sendTelegram(env, chatId, await claimText(stub));
        return;
      }
      const planId = args[1];
      if (!planId) {
        await sendTelegram(env, chatId, 'Usage: /claim set <plan-id> [epoch-ms]');
        return;
      }
      const at = args[2] === undefined ? undefined : Number(args[2]);
      if (at !== undefined && (!Number.isFinite(at) || at <= 0)) {
        await sendTelegram(env, chatId, 'Timestamp must be a positive epoch in milliseconds.');
        return;
      }
      const claim = await stub.setPlanClaim(planId, at);
      await sendTelegram(
        env,
        chatId,
        `✅ Plan claim seeded.\nPlan: ${claim.planId}\nClaimed: ${formatNpt(claim.at)}\nNext window: ${formatNpt(
          claim.at + DAY_MS,
        )}`,
      );
      return;
    }
    case '/arm': {
      const result = await stub.arm();
      await sendTelegram(
        env,
        chatId,
        result.paused
          ? '⏸ Automatic runs are paused. Send /resume to arm the next midnight.'
          : `⏰ Next run: ${result.target ? formatNpt(result.target) : 'not armed'}\nAlarm: ${
              result.alarm ? formatNpt(result.alarm) : 'none'
            }`,
      );
      return;
    }
    case '/unpair': {
      const result = await stub.unpairTelegram(chatId);
      await sendTelegram(
        env,
        chatId,
        result.unpaired ? 'This chat is no longer paired.' : 'This chat was not paired.',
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
