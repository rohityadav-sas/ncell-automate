// End-to-end for the CLI wrappers: real workerd + Durable Object + fake Ncell.
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MockNcell } from './mock-ncell';

const TOKEN = 'cli-e2e-token-0123456789abcdef';
const MOCK_PORT = 8831;
const WORKER_PORT = 8832;
const ROOT = process.cwd();
const DEV_VARS = join(ROOT, '.dev.vars');
const CONFIG = join(ROOT, '.ncell-automate.json');
const devVarsBackup = existsSync(DEV_VARS) ? readFileSync(DEV_VARS, 'utf8') : undefined;
const configBackup = existsSync(CONFIG) ? readFileSync(CONFIG, 'utf8') : undefined;
const state = mkdtempSync(join(tmpdir(), 'ncell-cli-e2e-'));

function serveMock(mock: MockNcell): Server {
  return createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const body = Buffer.concat(chunks).toString();
    const headers = new Headers();
    for (const [key, value] of Object.entries(req.headers)) if (typeof value === 'string') headers.set(key, value);
    const response = await mock.fetch(`http://127.0.0.1:${MOCK_PORT}${req.url}`, {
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

function cli(script: string, args: string[] = []): Promise<{ status: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn('node', [`scripts/${script}`, ...args], { cwd: ROOT });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => (stdout += chunk));
    child.stderr.on('data', (chunk) => (stderr += chunk));
    child.on('error', reject);
    child.on('close', (status) => resolve({ status, stdout, stderr }));
  });
}

async function ok(script: string, args: string[] = []): Promise<string> {
  const result = await cli(script, args);
  if (result.status !== 0) {
    throw new Error(`${script} failed (${result.status}):\n${result.stdout}\n${result.stderr}`);
  }
  return `${result.stdout}${result.stderr}`;
}

const mock = new MockNcell(`http://127.0.0.1:${MOCK_PORT}/api`, `http://127.0.0.1:${MOCK_PORT}/ncellapp/checkin`);
const server = serveMock(mock);
let worker: ChildProcess | undefined;

try {
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(MOCK_PORT, '127.0.0.1', resolve);
  });
  writeFileSync(
    DEV_VARS,
    `ADMIN_TOKEN=${TOKEN}\nNCELL_API_BASE=http://127.0.0.1:${MOCK_PORT}/api\nNCELL_GAME_BASE=http://127.0.0.1:${MOCK_PORT}/ncellapp/checkin\n`,
  );
  writeFileSync(
    CONFIG,
    JSON.stringify({ baseUrl: `http://127.0.0.1:${WORKER_PORT}`, token: TOKEN }, null, 2),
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
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  if (!up) throw new Error(`wrangler dev did not start:\n${workerLog.slice(-6000)}`);

  const loginOut = await ok('login.mjs', ['--number=9812345678', '--otp=123456']);
  assert.match(loginOut, /Logged in/);
  assert.match(loginOut, /Next run:.*00:00:00 NPT/);
  console.log('login script ok');

  const statusOut = await ok('status.mjs');
  assert.match(statusOut, /Account:\s+9812345678/);
  assert.match(statusOut, /Next run:.*00:00:00 NPT/);
  console.log('status script ok');

  const smokeOut = await ok('smoke.mjs');
  assert.match(smokeOut, /Run ok/);
  assert.match(smokeOut, /Daily script restored/);
  const script = (await (
    await fetch(`http://127.0.0.1:${WORKER_PORT}/script`, {
      headers: { authorization: `Bearer ${TOKEN}` },
    })
  ).json()) as { custom: boolean };
  assert.equal(script.custom, false, 'smoke restored the default script');
  console.log('smoke script ok');

  const runOut = await ok('run.mjs', ['--yes']);
  assert.match(runOut, /Run ok/);
  assert.match(runOut, /line 14:/);
  assert.equal(mock.counts.mathStart, 1);
  console.log(
    `run script ok (${mock.counts.requests} requests, math ${mock.counts.mathStart}, tokens left ${mock.tokens})`,
  );
} finally {
  stop(worker);
  server.close();
  rmSync(state, { recursive: true, force: true });
  if (devVarsBackup === undefined) rmSync(DEV_VARS, { force: true });
  else writeFileSync(DEV_VARS, devVarsBackup);
  if (configBackup === undefined) rmSync(CONFIG, { force: true });
  else writeFileSync(CONFIG, configBackup);
}
console.log('cli e2e ok');
