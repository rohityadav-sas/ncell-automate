// End-to-end: the real Worker + Durable Object in local workerd, talking over HTTP to the fake Ncell.
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MockNcell } from './mock-ncell';

const TOKEN = 'e2e-test-token-0123456789abcdef';
const MOCK_PORT = 8811;
const WORKER_PORT = 8812;
const DEV_VARS = join(process.cwd(), '.dev.vars');
const devVarsBackup = existsSync(DEV_VARS) ? readFileSync(DEV_VARS, 'utf8') : undefined;

function serveMock(mock: () => MockNcell): Server {
  return createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const body = Buffer.concat(chunks).toString();
    const headers = new Headers();
    for (const [k, v] of Object.entries(req.headers)) if (typeof v === 'string') headers.set(k, v);
    const response = await mock().fetch(`http://127.0.0.1:${MOCK_PORT}${req.url}`, {
      method: req.method ?? 'GET',
      headers,
      ...(body ? { body } : {}),
    });
    const out: Record<string, string | string[]> = {};
    response.headers.forEach((v, k) => (out[k] = v));
    const cookies = response.headers.getSetCookie();
    if (cookies.length) out['set-cookie'] = cookies;
    res.writeHead(response.status, out);
    res.end(await response.text());
  }).listen(MOCK_PORT);
}

async function startWorker(state: string, extraVars: string): Promise<ChildProcess> {
  writeFileSync(
    DEV_VARS,
    `ADMIN_TOKEN=${TOKEN}\nNCELL_API_BASE=http://127.0.0.1:${MOCK_PORT}/api\nNCELL_GAME_BASE=http://127.0.0.1:${MOCK_PORT}/ncellapp/checkin\n${extraVars}`,
  );
  let log = '';
  const child = spawn('npx', ['wrangler', 'dev', '--port', String(WORKER_PORT), '--persist-to', state], {
    stdio: ['ignore', 'pipe', 'pipe'],
    detached: true,
  });
  const capture = (chunk: Buffer) => {
    log = `${log}${chunk.toString()}`.slice(-20_000);
  };
  child.stdout?.on('data', capture);
  child.stderr?.on('data', capture);
  for (let i = 0; i < 60; i++) {
    try {
      if ((await fetch(`http://127.0.0.1:${WORKER_PORT}/health`)).ok) return child;
    } catch {
      /* not up yet */
    }
    await new Promise((r) => setTimeout(r, 500));
  }
  stop(child);
  throw new Error(`wrangler dev did not start:\n${log.slice(-6000)}`);
}

const call = async (method: string, path: string, body?: unknown) => {
  const response = await fetch(`http://127.0.0.1:${WORKER_PORT}${path}`, {
    method,
    headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return { status: response.status, json: (await response.json()) as any };
};

async function waitFor<T>(label: string, probe: () => Promise<T | undefined>, ms: number): Promise<T> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const value = await probe();
    if (value !== undefined) return value;
    await new Promise((r) => setTimeout(r, 400));
  }
  throw new Error(`timed out waiting for ${label}`);
}

/** Kill the wrangler/workerd process group, then only the remaining listener. */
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

let mock = new MockNcell(`http://127.0.0.1:${MOCK_PORT}/api`, `http://127.0.0.1:${MOCK_PORT}/ncellapp/checkin`);
const server = serveMock(() => mock);
const state = mkdtempSync(join(tmpdir(), 'ncell-e2e-'));
let worker: ChildProcess | undefined;

try {
  // ---- A: security + login + manual run of the default script
  worker = await startWorker(join(state, 'a'), '');
  assert.equal((await fetch(`http://127.0.0.1:${WORKER_PORT}/status`)).status, 401);
  assert.equal((await call('PUT', '/script', { source: 'ncell game spinn' })).status, 400);
  assert.equal((await call('POST', '/run')).status, 400, 'run without login is refused');
  assert.equal((await call('POST', '/login', { number: '9812345678' })).json.otpRequested, true);
  assert.equal((await call('POST', '/verify', { number: '9812345678', otp: '000000' })).status, 502);
  assert.equal((await call('POST', '/verify', { number: '9812345678', otp: '123456' })).json.loggedIn, true);
  const started = await call('POST', '/run');
  assert.equal(started.json.started, true);
  const last = await waitFor('manual run', async () => (await call('GET', '/last')).json ?? undefined, 60_000);
  assert.equal(last.ok, true, JSON.stringify(last.log.filter((e: any) => !e.ok)));
  assert.equal(last.log.length, 13);
  assert.equal(mock.counts.subscribe, 1);
  assert.equal(mock.counts.mathStart, 1);
  assert.equal(mock.counts.scratch, 4);
  assert.ok(mock.tokens < 25);
  console.log(`A ok: manual run finished (${last.finishedAt - last.startedAt} ms, ${mock.counts.requests} requests, math games ${mock.counts.mathStart}, tokens left ${mock.tokens})`);

  // /logout clears the account and is refused while a run is active.
  assert.equal((await call('POST', '/logout')).json.loggedOut, true);
  assert.equal((await call('GET', '/status')).json.account.account, undefined);
  stop(worker);
  worker = undefined;
  await new Promise((r) => setTimeout(r, 1500));

  // ---- B: the midnight path (warm-up alarm -> exact-time alarm -> slice chain), target = now + 32 s
  mock = new MockNcell(mock.apiBase, mock.gameBase);
  worker = await startWorker(join(state, 'b'), 'NCELL_TEST_TARGET_IN_MS=32000\n');
  await call('POST', '/login', { number: '9812345678' });
  await call('POST', '/verify', { number: '9812345678', otp: '123456' });
  mock.accessExpired = true; // the warm-up must also handle an expired token (refresh once)
  const armed = (await call('POST', '/arm')).json;
  console.log(`B armed: target in ${armed.target - Date.now()} ms`);
  const last2 = await waitFor('midnight run', async () => (await call('GET', '/last')).json ?? undefined, 120_000);
  assert.equal(last2.trigger, 'alarm');
  assert.equal(last2.ok, true, JSON.stringify(last2.log.filter((e: any) => !e.ok)));
  const offset = (mock.checkinAt as number) - armed.target;
  assert.ok(offset >= 0 && offset < 1500, `first check-in ${offset} ms after the target`);
  assert.equal(mock.counts.pages, 1, 'game page opened once (warm-up); the run reused that session');
  assert.equal(mock.counts.refresh, 1, 'token refreshed once during warm-up');
  const status = await waitFor(
    'next target',
    async () => {
      const value = (await call('GET', '/status')).json;
      return value.targetIso?.endsWith('T18:15:00.000Z') && value.target > Date.now() - 60_000
        ? value
        : undefined;
    },
    10_000,
  );
  assert.equal(status.lastSuccessDate !== null, true);
  console.log(`B ok: first check-in ${offset} ms after the target; page opened ${mock.counts.pages}x; refreshes ${mock.counts.refresh}; run took ${last2.finishedAt - last2.startedAt} ms`);
  stop(worker);
  worker = undefined;
  await new Promise((r) => setTimeout(r, 1500));

  // ---- C: plan 1225 is missing for two attempts, then the alarm chain retries it.
  mock = new MockNcell(mock.apiBase, mock.gameBase);
  mock.planLookupFailures = 2;
  worker = await startWorker(
    join(state, 'c'),
    'PLAN_RETRY_MS=100\nPLAN_RETRY_WINDOW_MS=5000\n',
  );
  await call('POST', '/login', { number: '9812345678' });
  await call('POST', '/verify', { number: '9812345678', otp: '123456' });
  assert.equal(
    (await call('PUT', '/script', { source: 'ncell plans subscribe 1225\nncell game status' })).status,
    200,
  );
  const startedC = await call('POST', '/run');
  assert.equal(startedC.json.started, true);
  const last3 = await waitFor('retrying plan run', async () => (await call('GET', '/last')).json ?? undefined, 30_000);
  assert.equal(last3.ok, true, JSON.stringify(last3.log.filter((e: any) => !e.ok)));
  assert.equal(last3.log.length, 2);
  assert.equal(last3.log[0].info.attempts, 2);
  assert.equal(last3.log[0].info.plan.id, '1225');
  assert.equal(mock.planLookupCount, 3);
  assert.equal(mock.counts.subscribe, 1);
  const claim = (await call('GET', '/status')).json.planClaim;
  assert.equal(claim.planId, '1225');
  console.log(`C ok: plan retried ${last3.log[0].info.attempts} times before succeeding`);
  stop(worker);
  worker = undefined;
} finally {
  stop(worker);
  server.close();
  rmSync(state, { recursive: true, force: true });
  if (devVarsBackup === undefined) rmSync(DEV_VARS, { force: true });
  else writeFileSync(DEV_VARS, devVarsBackup);
}
console.log('e2e ok');
