// End-to-end for the Telegram webhook, pairing, login, step logs and safe check.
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
const DEV_VARS = join(process.cwd(), '.dev.vars');
const devVarsBackup = existsSync(DEV_VARS) ? readFileSync(DEV_VARS, 'utf8') : undefined;
const state = mkdtempSync(join(tmpdir(), 'ncell-telegram-e2e-'));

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
      `NCELL_API_BASE=http://127.0.0.1:${NCELL_PORT}/api`,
      `NCELL_GAME_BASE=http://127.0.0.1:${NCELL_PORT}/ncellapp/checkin`,
      `TELEGRAM_BOT_TOKEN=test-bot-token`,
      `TELEGRAM_WEBHOOK_SECRET=${WEBHOOK_SECRET}`,
      `TELEGRAM_PAIR_CODE=${PAIR_CODE}`,
      `TELEGRAM_API_BASE=http://127.0.0.1:${TELEGRAM_PORT}`,
      `NCELL_TEST_TARGET_IN_MS=3600000`,
      '',
    ].join('\n'),
  );

  let workerLog = '';
  worker = spawn('npx', ['wrangler', 'dev', '--port', String(WORKER_PORT), '--persist-to', state], {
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
  assert.ok(
    (menuCalls[0]?.commands as Array<{ command: string }>).some((item) => item.command === 'pause'),
    'Telegram command menu includes pause',
  );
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

  // ---- login
  start = messages.length;
  await update(CHAT, '/login 9812345678');
  await reply(CHAT, /OTP sent to 98\*{6}78/, start);
  start = messages.length;
  await update(CHAT, '/otp 123456');
  await reply(CHAT, /Logged in as 98\*{6}78/, start);
  const status = await (
    await fetch(`http://127.0.0.1:${WORKER_PORT}/status`, {
      headers: { authorization: `Bearer ${ADMIN_TOKEN}` },
    })
  ).json() as any;
  assert.equal(status.account.account, '9812345678');
  assert.ok(status.target > Date.now(), 'midnight alarm armed');
  assert.equal(status.telegram.paired, true);
  console.log('login ok');

  // ---- pause / resume
  start = messages.length;
  await update(CHAT, '/pause');
  await reply(CHAT, /paused/i, start);
  const paused = await (
    await fetch(`http://127.0.0.1:${WORKER_PORT}/status`, {
      headers: { authorization: `Bearer ${ADMIN_TOKEN}` },
    })
  ).json() as any;
  assert.equal(paused.paused, true);
  assert.equal(paused.alarm, null);
  start = messages.length;
  await update(CHAT, '/resume');
  await reply(CHAT, /resumed/i, start);
  const resumed = await (
    await fetch(`http://127.0.0.1:${WORKER_PORT}/status`, {
      headers: { authorization: `Bearer ${ADMIN_TOKEN}` },
    })
  ).json() as any;
  assert.equal(resumed.paused, false);
  assert.ok(resumed.target > Date.now());
  assert.ok(resumed.alarm !== null);
  console.log('pause/resume ok');

  // ---- script edit from Telegram (next message)
  start = messages.length;
  await update(CHAT, '/script set');
  await reply(CHAT, /Send the new/, start);
  start = messages.length;
  await update(CHAT, 'ncell game status\n');
  await reply(CHAT, /Script saved \(1 steps?/, start);
  let active = await (
    await fetch(`http://127.0.0.1:${WORKER_PORT}/script`, {
      headers: { authorization: `Bearer ${ADMIN_TOKEN}` },
    })
  ).json() as { custom: boolean; source: string };
  assert.equal(active.custom, true);
  assert.match(active.source, /game status/);

  // ---- inline script replacement and reset
  start = messages.length;
  await update(CHAT, '/script set\nncell game check-in');
  await reply(CHAT, /Script saved/, start);
  start = messages.length;
  await update(CHAT, '/script reset');
  await reply(CHAT, /Default script restored/, start);
  active = await (
    await fetch(`http://127.0.0.1:${WORKER_PORT}/script`, {
      headers: { authorization: `Bearer ${ADMIN_TOKEN}` },
    })
  ).json() as { custom: boolean; source: string };
  assert.equal(active.custom, false);
  assert.match(active.source, /plans subscribe 1225/);
  console.log('script edit ok');

  // ---- one-off plan purchase
  start = messages.length;
  await update(CHAT, '/subscribe 1225');
  await reply(CHAT, /Subscribed to Daily Data \(Rs 99\.00\)/, start);
  start = messages.length;
  await update(CHAT, '/subscribe 1225');
  await reply(CHAT, /Already subscribed to Daily Data/, start);
  console.log('subscribe ok');

  // ---- safe check (no tokens)
  start = messages.length;
  await update(CHAT, '/smoke');
  await reply(CHAT, /Safe check started/, start);
  await reply(CHAT, /Step 1\/1/, start);
  await reply(CHAT, /Run complete.*1\/1 steps/, start);
  await reply(CHAT, /Safe check complete; daily script restored/, start);
  const script = await (
    await fetch(`http://127.0.0.1:${WORKER_PORT}/script`, {
      headers: { authorization: `Bearer ${ADMIN_TOKEN}` },
    })
  ).json() as { custom: boolean };
  assert.equal(script.custom, false, 'safe check restored the default script');
  console.log('smoke ok');

  // ---- full run with step-by-step Telegram logs
  start = messages.length;
  await update(CHAT, '/run');
  await reply(CHAT, /Manual run started \(13 steps\)/, start);
  await reply(CHAT, /Step 1\/13/, start, 30_000);
  await reply(CHAT, /Step 13\/13/, start, 60_000);
  await reply(CHAT, /Run complete.*13\/13 steps/, start, 60_000);
  const runText = messages
    .slice(start)
    .filter((message) => message.chat_id === CHAT)
    .map((message) => message.text)
    .join('\n');
  assert.match(runText, /Step 1\/13/);
  assert.match(runText, /Step 13\/13/);
  assert.equal(mock.counts.subscribe, 3);
  assert.equal(mock.counts.mathStart, 1);
  assert.ok(mock.tokens < 25);
  console.log('run ok (13 steps reported)');

  // ---- an unpaired chat cannot spend tokens
  const before = mock.counts.requests;
  start = messages.length;
  await update(OTHER_CHAT, '/run');
  await reply(OTHER_CHAT, /Not authorized/, start);
  await sleep(500);
  assert.equal(mock.counts.requests, before, 'unpaired chat did not reach Ncell');
  console.log('authorization ok');

  // ---- status shows the persisted plan claim
  start = messages.length;
  await update(CHAT, '/status');
  await reply(CHAT, /Plan 1225: claimed/, start);
  start = messages.length;
  await update(CHAT, '/claim');
  await reply(CHAT, /Plan 1225/, start);
  console.log('status plan claim ok');

  // ---- unpair, then pair again with /pair
  start = messages.length;
  await update(CHAT, '/unpair');
  await reply(CHAT, /no longer paired/, start);
  start = messages.length;
  await update(CHAT, '/status');
  await reply(CHAT, /Not authorized/, start);
  start = messages.length;
  await update(CHAT, `/pair ${PAIR_CODE}`);
  await reply(CHAT, /Paired/, start);
  start = messages.length;
  await update(CHAT, '/unpair');
  await reply(CHAT, /no longer paired/, start);
  console.log('unpair ok');
} finally {
  stop(worker);
  ncellServer.close();
  telegramServer.close();
  rmSync(state, { recursive: true, force: true });
  if (devVarsBackup === undefined) rmSync(DEV_VARS, { force: true });
  else writeFileSync(DEV_VARS, devVarsBackup);
}
console.log('telegram e2e ok');
