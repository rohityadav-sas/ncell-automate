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
  // ---- 0: without the setup number, login is refused with a clear error
  worker = await startWorker(join(state, 'no-number'), '');
  const noNumber = await call('POST', '/login');
  assert.equal(noNumber.status, 400);
  assert.match(noNumber.json.error, /NCELL_NUMBER is not configured/);
  console.log('0 ok: missing NCELL_NUMBER refused');
  stop(worker);
  worker = undefined;
  await new Promise((r) => setTimeout(r, 1500));

  // ---- A: security, login, and the reduced admin API
  worker = await startWorker(join(state, 'a'), 'NCELL_NUMBER=9812345678\n');
  assert.equal((await fetch(`http://127.0.0.1:${WORKER_PORT}/status`)).status, 401);
  assert.equal((await call('PUT', '/script', { source: 'ncell game spinn' })).status, 400);
  assert.equal((await call('POST', '/run')).status, 404, 'manual runs are removed');
  assert.equal((await call('POST', '/pause')).status, 404, 'pause is removed');
  assert.equal((await call('POST', '/resume')).status, 404, 'resume is removed');
  assert.equal((await call('POST', '/logout')).status, 404, 'logout is removed');
  assert.equal((await call('POST', '/login')).json.otpRequested, true);
  assert.equal((await call('POST', '/verify', { otp: '000000' })).status, 502);
  assert.equal((await call('POST', '/verify', { otp: '123456' })).json.loggedIn, true);
  const statusA = (await call('GET', '/status')).json;
  assert.equal(statusA.account.account, '9812345678');
  assert.equal(statusA.configuredNumber, '98******78');
  assert.ok(statusA.target > Date.now(), 'midnight armed');
  assert.equal(statusA.planClaim, null);
  assert.equal(statusA.gameRank, null);
  assert.equal(statusA.last, null);
  console.log('A ok: login and reduced admin API');
  stop(worker);
  worker = undefined;
  await new Promise((r) => setTimeout(r, 1500));

  // ---- B: the midnight path (warm-up alarm -> exact-time alarm -> slice chain), target = now + 32 s
  mock = new MockNcell(mock.apiBase, mock.gameBase);
  worker = await startWorker(join(state, 'b'), 'NCELL_NUMBER=9812345678\nNCELL_TEST_TARGET_IN_MS=32000\n');
  await call('POST', '/login');
  await call('POST', '/verify', { otp: '123456' });
  mock.accessExpired = true; // the warm-up must also handle an expired token (refresh once)
  const armed = (await call('POST', '/arm')).json;
  console.log(`B armed: target in ${armed.target - Date.now()} ms`);
  const last2 = await waitFor('midnight run', async () => (await call('GET', '/last')).json ?? undefined, 120_000);
  assert.equal(last2.trigger, 'alarm');
  assert.equal(last2.ok, true, JSON.stringify(last2.log.filter((e: any) => !e.ok)));
  assert.equal(last2.log.length, 13);
  assert.equal(mock.counts.subscribe, 1);
  assert.equal(mock.counts.mathStart, 1);
  assert.equal(mock.counts.scratch, 4);
  assert.ok(mock.tokens < 25);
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
  assert.equal(status.last.ok, true);
  assert.equal(status.last.done, 13);
  assert.equal(status.last.total, 13);
  assert.equal(status.last.failed, null);
  assert.equal(status.gameRank.rank, 1234);
  assert.equal(status.gameRank.points, 4560);
  assert.equal(status.gameRank.prize, '100MB');
  assert.equal(status.gameRank.prizeMb, 100);
  assert.equal(status.planClaim.planId, '1225');
  assert.ok(status.planClaim.at >= last2.startedAt && status.planClaim.at <= last2.finishedAt);

  // A safe check updates the leaderboard but must not hide the scheduled run on /status.
  assert.equal((await call('POST', '/smoke')).json.started, true);
  const check = await waitFor(
    'safe check',
    async () => {
      const value = (await call('GET', '/last')).json;
      return value?.trigger === 'manual' ? value : undefined;
    },
    30_000,
  );
  assert.equal(check.ok, true);
  assert.equal(check.log.length, 2);
  const afterCheck = (await call('GET', '/status')).json;
  assert.equal(afterCheck.last.trigger, 'alarm');
  assert.equal(afterCheck.last.done, 13);
  assert.equal(afterCheck.gameRank.rank, 1234);
  console.log(`B ok: first check-in ${offset} ms after the target; page opened ${mock.counts.pages}x; refreshes ${mock.counts.refresh}; run took ${last2.finishedAt - last2.startedAt} ms; rank #${status.gameRank.rank} (${status.gameRank.prize})`);
  stop(worker);
  worker = undefined;
  await new Promise((r) => setTimeout(r, 1500));

  // ---- C: plan 1225 is missing for two attempts, then the alarm chain retries it.
  mock = new MockNcell(mock.apiBase, mock.gameBase);
  mock.planLookupFailures = 2;
  worker = await startWorker(
    join(state, 'c'),
    'NCELL_NUMBER=9812345678\nNCELL_TEST_TARGET_IN_MS=15000\nPLAN_RETRY_MS=100\nPLAN_RETRY_WINDOW_MS=5000\n',
  );
  await call('POST', '/login');
  await call('POST', '/verify', { otp: '123456' });
  assert.equal(
    (await call('PUT', '/script', { source: 'ncell plans subscribe 1225\nncell game status' })).status,
    200,
  );
  const last3 = await waitFor('retrying plan run', async () => (await call('GET', '/last')).json ?? undefined, 30_000);
  assert.equal(last3.trigger, 'alarm');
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
