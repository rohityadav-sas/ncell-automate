// End-to-end for the Telegram webhook: pairing, the reduced command surface, login, script editing,
// step logs, the midnight run and the /status dashboard.
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MockNcell } from './mock-ncell';

const ADMIN_TOKEN = 'telegram-e2e-token-0123456789';
const WEBHOOK_SECRET = 'telegram-e2e-webhook-secret';
const PAIR_CODE = 'pair-code-123456';
const CHAT = 123456789;
const OTHER_CHAT = 987654321;
const NCELL_PORT = 8841;
const TELEGRAM_PORT = 8842;
const WORKER_PORT = 8843;
const RUN_AFTER_MS = 3_600_000;
const DEV_VARS = join(process.cwd(), '.dev.vars');
const devVarsBackup = existsSync(DEV_VARS) ? readFileSync(DEV_VARS, 'utf8') : undefined;
const state = mkdtempSync(join(tmpdir(), 'ncell-telegram-e2e-'));
const DEFAULT_SCRIPT = readFileSync(join(process.cwd(), 'daily.ncell'), 'utf8');

interface TelegramMessage {
  chat_id: number;
  text: string;
}

const messages: TelegramMessage[] = [];
const webhookCalls: Array<Record<string, unknown>> = [];
const menuCalls: Array<Record<string, unknown>> = [];

function serveMock(mock: () => MockNcell): Server {
  return createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const body = Buffer.concat(chunks).toString();
    const headers = new Headers();
    for (const [key, value] of Object.entries(req.headers)) if (typeof value === 'string') headers.set(key, value);
    const response = await mock().fetch(`http://127.0.0.1:${NCELL_PORT}${req.url}`, {
      method: req.method ?? 'GET',
      headers,
      ...(body ? { body } : {}),
    });
    const out: Record<string, string | string[]> = {};
    response.headers.forEach((value, key) => (out[key] = value));
    const cookies = response.headers.getSetCookie();
    if (cookies.length) out['set-cookie'] = cookies;
    res.writeHead(response.status, out);
    res.end(await response.text());
  });
}

const telegramServer = createServer(async (req, res) => {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  const body = Buffer.concat(chunks).toString();
  if (req.method === 'POST' && req.url?.endsWith('/sendMessage')) {
    const value = JSON.parse(body) as { chat_id: number; text: string };
    messages.push({ chat_id: value.chat_id, text: value.text });
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true, result: { message_id: messages.length } }));
    return;
  }
  if (req.url?.endsWith('/getMe')) {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true, result: { username: 'test_bot' } }));
    return;
  }
  if (req.method === 'POST' && req.url?.endsWith('/setWebhook')) {
    webhookCalls.push(JSON.parse(body) as Record<string, unknown>);
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true, result: true }));
    return;
  }
  if (req.method === 'POST' && req.url?.endsWith('/setMyCommands')) {
    menuCalls.push(JSON.parse(body) as Record<string, unknown>);
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true, result: true }));
    return;
  }
  if (req.url?.endsWith('/getWebhookInfo')) {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(
      JSON.stringify({
        ok: true,
        result: { url: webhookCalls[0]?.url ?? '', pending_update_count: 0 },
      }),
    );
    return;
  }
  res.writeHead(404);
  res.end('not found');
});

let mock = new MockNcell(
  `http://127.0.0.1:${NCELL_PORT}/api`,
  `http://127.0.0.1:${NCELL_PORT}/ncellapp/checkin`,
);
const ncellServer = serveMock(() => mock);
let worker: ChildProcess | undefined;
let updateId = 1;

function stop(child: ChildProcess | undefined): void {
  if (child?.pid !== undefined) {
    try {
      process.kill(-child.pid, 'SIGTERM');
    } catch {
      /* already gone */
    }
  }
  spawnSync('bash', ['-c', `lsof -ti tcp:${WORKER_PORT} -sTCP:LISTEN | xargs -r kill`]);
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor<T>(label: string, probe: () => T | undefined, ms = 15_000): Promise<T> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const value = probe();
    if (value !== undefined) return value;
    await sleep(100);
  }
  throw new Error(`timed out waiting for ${label}`);
}

async function update(chatId: number, text: string, secret = WEBHOOK_SECRET): Promise<number> {
  const response = await fetch(`http://127.0.0.1:${WORKER_PORT}/telegram`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-telegram-bot-api-secret-token': secret },
    body: JSON.stringify({
      update_id: updateId++,
      message: {
        message_id: updateId,
        chat: { id: chatId, type: 'private' },
        text,
      },
    }),
  });
  return response.status;
}

async function reply(chatId: number, match: RegExp, start = messages.length, ms = 15_000): Promise<string> {
  return waitFor(
    `Telegram reply ${match}`,
    () => messages.slice(start).find((message) => message.chat_id === chatId && match.test(message.text))?.text,
    ms,
  );
}

async function admin(path: string): Promise<any> {
  const response = await fetch(`http://127.0.0.1:${WORKER_PORT}${path}`, {
    headers: { authorization: `Bearer ${ADMIN_TOKEN}` },
  });
  return response.json();
}

/** Local-only test endpoint enabled by `wrangler dev --test-scheduled`, like the 00:05 cron. */
async function triggerScheduled(): Promise<void> {
  const response = await fetch(
    `http://127.0.0.1:${WORKER_PORT}/__scheduled?cron=${encodeURIComponent('20 18 * * *')}`,
  );
  assert.equal(response.status, 200);
}

try {
  await new Promise<void>((resolve, reject) => {
    ncellServer.once('error', reject);
    ncellServer.listen(NCELL_PORT, '127.0.0.1', resolve);
  });
  await new Promise<void>((resolve, reject) => {
    telegramServer.once('error', reject);
    telegramServer.listen(TELEGRAM_PORT, '127.0.0.1', resolve);
  });

  writeFileSync(
    DEV_VARS,
    [
      `ADMIN_TOKEN=${ADMIN_TOKEN}`,
      'NCELL_NUMBER=9812345678',
      `NCELL_API_BASE=http://127.0.0.1:${NCELL_PORT}/api`,
      `NCELL_GAME_BASE=http://127.0.0.1:${NCELL_PORT}/ncellapp/checkin`,
      'TELEGRAM_BOT_TOKEN=test-bot-token',
      `TELEGRAM_WEBHOOK_SECRET=${WEBHOOK_SECRET}`,
      `TELEGRAM_PAIR_CODE=${PAIR_CODE}`,
      `TELEGRAM_API_BASE=http://127.0.0.1:${TELEGRAM_PORT}`,
      `NCELL_TEST_TARGET_IN_MS=${RUN_AFTER_MS}`,
      '',
    ].join('\n'),
  );

  let workerLog = '';
  worker = spawn('npx', ['wrangler', 'dev', '--port', String(WORKER_PORT), '--persist-to', state, '--test-scheduled'], {
    stdio: ['ignore', 'pipe', 'pipe'],
    detached: true,
  });
  const capture = (chunk: Buffer) => {
    workerLog = `${workerLog}${chunk.toString()}`.slice(-20_000);
  };
  worker.stdout?.on('data', capture);
  worker.stderr?.on('data', capture);
  let up = false;
  for (let i = 0; i < 60; i++) {
    try {
      if ((await fetch(`http://127.0.0.1:${WORKER_PORT}/health`)).ok) {
        up = true;
        break;
      }
    } catch {
      /* not up yet */
    }
    await sleep(500);
  }
  if (!up) throw new Error(`wrangler dev did not start:\n${workerLog.slice(-6000)}`);

  // ---- admin-only webhook setup through the Worker (this machine may not reach Telegram)
  const setupResponse = await fetch(`http://127.0.0.1:${WORKER_PORT}/telegram/setup`, {
    method: 'POST',
    headers: { authorization: `Bearer ${ADMIN_TOKEN}` },
  });
  assert.equal(setupResponse.status, 200);
  const setup = (await setupResponse.json()) as any;
  assert.equal(setup.username, 'test_bot');
  assert.equal(setup.webhookUrl, `http://127.0.0.1:${WORKER_PORT}/telegram`);
  assert.equal(setup.menu, true);
  assert.match(setup.pairUrl, new RegExp(`start=${PAIR_CODE}$`));
  assert.equal(webhookCalls.length, 1);
  assert.equal(webhookCalls[0]?.secret_token, WEBHOOK_SECRET);
  assert.equal(menuCalls.length, 1);
  const menu = (menuCalls[0]?.commands as Array<{ command: string }>).map((item) => item.command);
  assert.deepEqual(menu, ['login', 'otp', 'script', 'status', 'help']);
  console.log('webhook setup ok');

  // ---- webhook security
  assert.equal(await update(CHAT, '/start', 'wrong'), 403);
  const unauthorized = await fetch(`http://127.0.0.1:${WORKER_PORT}/telegram`, { method: 'POST', body: '{}' });
  assert.equal(unauthorized.status, 403);
  let start = messages.length;
  assert.equal(await update(CHAT, '/start'), 200);

  // ---- pairing via the deep-link payload (Telegram sends /start <code>)
  await reply(CHAT, /private/i, start);
  start = messages.length;
  await update(CHAT, '/start wrong');
  await reply(CHAT, /Invalid pairing code/, start);
  start = messages.length;
  await update(CHAT, `/start ${PAIR_CODE}`);
  await reply(CHAT, /Paired/, start);
  start = messages.length;
  await update(OTHER_CHAT, `/start ${PAIR_CODE}`);
  await reply(OTHER_CHAT, /already paired/, start);
  start = messages.length;
  await update(OTHER_CHAT, '/status');
  await reply(OTHER_CHAT, /Not authorized/, start);
  console.log('pairing ok');

  // ---- help shows only the reduced command surface
  start = messages.length;
  await update(CHAT, '/help');
  const help = await reply(CHAT, /Ncell automation/, start);
  for (const command of ['/login', '/otp', '/script', '/status', '/help']) {
    assert.match(help, new RegExp(command.replace('/', '\\/')));
  }
  for (const removed of ['/run', '/pause', '/resume', '/smoke', '/claim', '/unpair', '/pair']) {
    assert.doesNotMatch(help, new RegExp(`${removed.replace('/', '\\/')}(?!\\w)`));
  }
  console.log('help ok');

  // ---- login uses the number saved at setup; extra numbers are ignored
  start = messages.length;
  await update(CHAT, '/otp 123456');
  await reply(CHAT, /No pending OTP/, start);
  start = messages.length;
  await update(CHAT, '/login 9800000000');
  await reply(CHAT, /OTP sent to 98\*{6}78/, start);
  start = messages.length;
  await update(CHAT, '/otp 000000');
  await reply(CHAT, /❌ Error/, start);
  start = messages.length;
  await update(CHAT, '/otp 123456');
  await reply(CHAT, /Logged in as 98\*{6}78/, start);
  const status = await admin('/status');
  assert.equal(status.account.account, '9812345678');
  assert.equal(status.configuredNumber, '98******78');
  assert.ok(status.target > Date.now(), 'midnight alarm armed');
  assert.equal(status.telegram.paired, true);
  console.log('login ok');

  // ---- the dashboard before the first run
  start = messages.length;
  await update(CHAT, '/status');
  const fresh = await reply(CHAT, /^Account: 98\*{6}78\n/, start);
  assert.match(fresh, /\nScript: default\n/);
  assert.match(fresh, /\nNext script start: .* NPT\n/);
  assert.match(fresh, /\nFree 100MB claimed: not yet\n/);
  assert.match(fresh, /\nNext claim window: not yet\n/);
  assert.match(fresh, /\nLast run: never\n/);
  assert.match(fresh, /\nWeekly rank: not collected yet$/);
  console.log('fresh status ok');

  // ---- removed commands are rejected without touching Ncell
  const beforeRemoved = mock.counts.requests;
  for (const removed of [
    '/pause',
    '/resume',
    '/run',
    '/smoke',
    '/last',
    '/claim',
    '/arm',
    '/unpair',
    '/pair',
    '/logout',
    '/subscribe 1225',
  ]) {
    start = messages.length;
    await update(CHAT, removed);
    await reply(CHAT, /Unknown command\. Send \/help\./, start);
  }
  assert.equal(mock.counts.requests, beforeRemoved, 'removed commands made no Ncell requests');
  console.log('removed commands ok');

  // ---- script editing: next message, inline replacement, and no reset
  start = messages.length;
  await update(CHAT, '/script');
  await reply(CHAT, /Active script \(default\)/, start);
  start = messages.length;
  await update(CHAT, '/script set');
  await reply(CHAT, /Send the new/, start);
  start = messages.length;
  await update(CHAT, 'ncell game spinn');
  await reply(CHAT, /❌ Error: Line 1: Unsupported game command/, start);
  start = messages.length;
  await update(CHAT, 'ncell game status');
  await reply(CHAT, /Script saved \(1 step, 17 bytes\)/, start);
  let active = await admin('/script');
  assert.equal(active.custom, true);
  assert.match(active.source, /game status/);

  start = messages.length;
  await update(CHAT, '/script set\nncell game check-in');
  await reply(CHAT, /Script saved \(1 step, 19 bytes\)/, start);
  start = messages.length;
  await update(CHAT, '/script reset');
  await reply(CHAT, /Usage: \/script/, start);
  active = await admin('/script');
  assert.match(active.source, /game check-in/, 'reset is not a command');

  start = messages.length;
  await update(CHAT, `/script set\n${DEFAULT_SCRIPT}`);
  await reply(CHAT, /Script saved \(13 steps/, start);
  active = await admin('/script');
  assert.match(active.source, /plans subscribe 1225/);
  console.log('script edit ok');

  // ---- a plain message without an edit window is ignored
  const beforePlain = messages.length;
  await update(CHAT, 'hello');
  await sleep(300);
  assert.equal(messages.length, beforePlain, 'plain message was ignored');
  console.log('plain message ok');

  // ---- the cron watchdog starts the run, which reports steps, claims the plan and saves rank/prize
  const runStart = messages.length;
  await triggerScheduled();
  await reply(CHAT, /Step 1\/13/, runStart, 60_000);
  await reply(CHAT, /Step 13\/13/, runStart, 60_000);
  await reply(CHAT, /Run complete.*13\/13 steps/, runStart, 60_000);
  const runText = messages
    .slice(runStart)
    .filter((message) => message.chat_id === CHAT)
    .map((message) => message.text)
    .join('\n');
  assert.match(runText, /Step 1\/13/);
  assert.match(runText, /Step 13\/13/);
  assert.equal(mock.counts.subscribe, 1);
  assert.equal(mock.counts.mathStart, 1);
  assert.ok(mock.tokens < 25);
  console.log('scheduled run ok (13 steps reported)');

  // ---- /status uses saved data only
  const beforeStatus = mock.counts.requests;
  start = messages.length;
  await update(CHAT, '/status');
  const dashboard = await reply(CHAT, /^Account: 98\*{6}78\n/, start);
  assert.match(dashboard, /\nScript: custom\n/);
  assert.match(dashboard, /\nNext script start: .* NPT\n/);
  assert.match(dashboard, /\nFree 100MB claimed: \d{2}\/\d{2}\/\d{4} \d{2}:\d{2}:\d{2} NPT\n/);
  assert.match(dashboard, /\nNext claim window: \d{2}\/\d{2}\/\d{4} \d{2}:\d{2}:\d{2} NPT\n/);
  assert.match(dashboard, /\nLast run: ok — 13\/13 steps in .+\n/);
  assert.match(dashboard, /\nWeekly rank: #1234 — 100MB$/);
  assert.equal(mock.counts.requests, beforeStatus, '/status made no Ncell requests');
  console.log('status dashboard ok');

  // ---- saved status is available through the admin API too
  const final = await admin('/status');
  assert.equal(final.last.ok, true);
  assert.equal(final.last.trigger, 'cron');
  assert.equal(final.last.done, 13);
  assert.equal(final.last.total, 13);
  assert.equal(final.last.failed, null);
  assert.equal(final.gameRank.rank, 1234);
  assert.equal(final.gameRank.prize, '100MB');
  assert.equal(final.planClaim.planId, '1225');

  // ---- an unpaired chat cannot spend tokens
  const beforeOther = mock.counts.requests;
  start = messages.length;
  await update(OTHER_CHAT, '/status');
  await reply(OTHER_CHAT, /Not authorized/, start);
  await sleep(300);
  assert.equal(mock.counts.requests, beforeOther, 'unpaired chat did not reach Ncell');
  console.log('authorization ok');
} finally {
  stop(worker);
  ncellServer.close();
  telegramServer.close();
  rmSync(state, { recursive: true, force: true });
  if (devVarsBackup === undefined) rmSync(DEV_VARS, { force: true });
  else writeFileSync(DEV_VARS, devVarsBackup);
}
console.log('telegram e2e ok');
