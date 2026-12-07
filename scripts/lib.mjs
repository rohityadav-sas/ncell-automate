import { spawn, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createInterface } from 'node:readline/promises';
import { stdin, stdout } from 'node:process';

export const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
export const CONFIG_PATH = join(ROOT, '.ncell-automate.json');
export const IS_WINDOWS = process.platform === 'win32';
/** .cmd shims need a shell on Windows. */
export const NPM = IS_WINDOWS ? 'npm.cmd' : 'npm';
export const NPX = IS_WINDOWS ? 'npx.cmd' : 'npx';
export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export function loadConfig() {
  if (!existsSync(CONFIG_PATH)) {
    throw new Error('No .ncell-automate.json yet. Run `npm run setup` first.');
  }
  return JSON.parse(readFileSync(CONFIG_PATH, 'utf8'));
}

export function saveConfig(config) {
  writeFileSync(CONFIG_PATH, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 });
}

/** `--name value` or `--name=value`. */
export function argument(name) {
  const exact = `--${name}`;
  const prefix = `${exact}=`;
  for (const value of process.argv.slice(2)) {
    if (value === exact) return 'true';
    if (value.startsWith(prefix)) return value.slice(prefix.length);
  }
  return undefined;
}

export function flag(name) {
  return process.argv.includes(`--${name}`);
}

export async function ask(question) {
  const rl = createInterface({ input: stdin, output: stdout });
  try {
    return (await rl.question(question)).trim();
  } finally {
    rl.close();
  }
}

export async function api(config, method, path, body) {
  const response = await fetch(`${config.baseUrl}${path}`, {
    method,
    headers: {
      authorization: `Bearer ${config.token}`,
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await response.text();
  let value;
  try {
    value = text === '' ? {} : JSON.parse(text);
  } catch {
    value = { error: text };
  }
  if (!response.ok) {
    const error = new Error(`${method} ${path} failed (${response.status}): ${value.error ?? text}`);
    error.status = response.status;
    throw error;
  }
  return value;
}

export function npt(value) {
  if (value === null || value === undefined) return 'not set';
  return `${new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Kathmandu',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  }).format(new Date(value))} NPT`;
}

function duration(ms) {
  const total = Math.max(0, Math.round(ms / 1000));
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const seconds = total % 60;
  if (hours > 0) return `${hours}h ${minutes}m`;
  if (minutes > 0) return `${minutes}m ${seconds}s`;
  return `${seconds}s`;
}

function lastRun(status) {
  const last = status.last;
  if (!last) return 'never';
  const steps = `${last.done}/${last.total} steps`;
  const suffix = last.trigger === 'manual' ? ' (safe check)' : '';
  if (last.ok) return `ok — ${steps} in ${duration(last.ms)}${suffix}`;
  if (last.failed) {
    return `failed — ${steps}, line ${last.failed.line}: ${last.failed.error ?? last.failed.cmd}${suffix}`;
  }
  return `failed — ${steps}${last.error ? `, ${last.error}` : ''}${suffix}`;
}

function weeklyRank(rank) {
  if (!rank) return 'not collected yet';
  if (rank.prize) return `#${rank.rank} — ${rank.prize}`;
  if (rank.outsidePrizes) return `#${rank.rank} — outside prize bands`;
  return `#${rank.rank}`;
}

export function printStatus(status) {
  const auth = status.account ?? {};
  console.log(`Account:        ${auth.account ?? 'not logged in'}`);
  if (auth.authenticatedAt) console.log(`Authenticated:  ${npt(auth.authenticatedAt)}`);
  console.log(`Next script:    ${npt(status.target)}  (${status.targetIso ?? 'not armed'})`);
  console.log(`Alarm:          ${npt(status.alarm)}  (${status.alarmIso ?? 'none'})`);
  if (status.planClaim) {
    console.log(`Free 100MB:     claimed ${npt(status.planClaim.at)}`);
    console.log(`Next claim:     ${npt(status.planClaim.at + 86_400_000)}`);
  } else {
    console.log('Free 100MB:     not claimed yet');
  }
  console.log(`Script:         ${status.customScript ? 'custom' : 'default'}`);
  console.log(`Slice budget:   ${status.maxRequestsPerSlice} requests`);
  if (status.telegram) {
    console.log(
      `Telegram:       ${
        status.telegram.paired
          ? 'paired'
          : status.telegram.configured
            ? 'configured, not paired'
            : 'not configured'
      }`,
    );
  }
  if (status.run) {
    console.log(
      `In progress:    ${status.run.trigger}, step ${status.run.step}/${status.run.of}`,
    );
  }
  console.log(`Last run:       ${lastRun(status)}`);
  console.log(`Weekly rank:    ${weeklyRank(status.gameRank)}`);
}

export function runCommand(command, args, options = {}) {
  const result = spawnSync(command, args, {
    cwd: ROOT,
    stdio: 'inherit',
    shell: IS_WINDOWS,
    ...options,
  });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(`${command} ${args.join(' ')} exited with status ${result.status}`);
  }
  return result;
}

export function setSecret(name, value) {
  const result = spawnSync(NPX, ['wrangler', 'secret', 'put', name], {
    cwd: ROOT,
    input: `${value}\n`,
    stdio: ['pipe', 'inherit', 'inherit'],
    shell: IS_WINDOWS,
  });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`Could not set the ${name} secret`);
}

/** Deploy with output captured so the setup script can discover the workers.dev URL. */
export function deployWorker() {
  return new Promise((resolve, reject) => {
    const child = spawn(NPX, ['wrangler', 'deploy'], {
      cwd: ROOT,
      stdio: ['inherit', 'pipe', 'pipe'],
      shell: IS_WINDOWS,
    });
    let output = '';
    child.stdout.on('data', (chunk) => {
      output += chunk;
      process.stdout.write(chunk);
    });
    child.stderr.on('data', (chunk) => {
      output += chunk;
      process.stderr.write(chunk);
    });
    child.on('error', reject);
    child.on('close', (code) => {
      if (code === 0) resolve(output);
      else reject(new Error(`wrangler deploy exited with status ${code}`));
    });
  });
}

/** Poll a probe until it returns something other than undefined. */
export async function waitFor(label, probe, timeoutMs = 60_000, intervalMs = 1000) {
  const deadline = Date.now() + timeoutMs;
  let lastError;
  while (Date.now() < deadline) {
    try {
      const value = await probe();
      if (value !== undefined) return value;
    } catch (error) {
      lastError = error;
    }
    await sleep(intervalMs);
  }
  const suffix = lastError instanceof Error ? ` (last error: ${lastError.message})` : '';
  throw new Error(`Timed out waiting for ${label}${suffix}`);
}

/** After `wrangler secret put`, wait until the deployed Worker accepts the token. */
export async function waitForAuth(config, timeoutMs = 60_000) {
  const deadline = Date.now() + timeoutMs;
  let lastError;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`${config.baseUrl}/status`, {
        headers: { authorization: `Bearer ${config.token}` },
      });
      if (response.ok) return;
      lastError = new Error(`HTTP ${response.status}`);
      if (response.status !== 401 && response.status !== 403) break;
    } catch (error) {
      lastError = error;
    }
    await sleep(1000);
  }
  throw new Error(
    `The Worker at ${config.baseUrl} did not accept ADMIN_TOKEN (${lastError?.message ?? 'timeout'}). ` +
      'Run `npx wrangler secret put ADMIN_TOKEN` again, then retry.',
  );
}

export async function waitForPair(config, timeoutMs = 10 * 60_000) {
  return waitFor(
    'Telegram pairing',
    async () => {
      const status = await api(config, 'GET', '/status');
      return status.telegram?.paired ? status : undefined;
    },
    timeoutMs,
    2000,
  );
}

export async function waitForLogin(config, timeoutMs = 10 * 60_000) {
  return waitFor(
    'Ncell login',
    async () => {
      const status = await api(config, 'GET', '/status');
      return status.account?.account ? status : undefined;
    },
    timeoutMs,
    2000,
  );
}

/**
 * Set Telegram secrets, point the webhook at this Worker, and optionally wait for the chat to pair.
 * The bot token is only written as a Worker secret; it is never stored in .ncell-automate.json.
 */
export async function setupTelegramBot(config, options = {}) {
  const { token, pairCode, waitMs = 0, quiet = false } = options;
  if (token !== undefined && !/^\d{6,12}:[A-Za-z0-9_-]{30,}$/.test(token)) {
    throw new Error('That does not look like a Telegram bot token');
  }
  if (pairCode !== undefined && !/^[A-Za-z0-9_-]{8,64}$/.test(pairCode)) {
    throw new Error('Pairing code must be 8-64 characters: letters, digits, _ or -');
  }

  const status = await api(config, 'GET', '/status');
  const configured = status.telegram?.configured === true;
  if (!configured && token === undefined) {
    throw new Error(
      'Telegram is not configured. Get a token from @BotFather, then rerun with --telegram-token=...',
    );
  }

  const code = pairCode ?? randomBytes(8).toString('hex');
  const webhookSecret = randomBytes(32).toString('hex');

  console.log('Setting Telegram secrets...');
  if (token !== undefined) setSecret('TELEGRAM_BOT_TOKEN', token);
  setSecret('TELEGRAM_WEBHOOK_SECRET', webhookSecret);
  setSecret('TELEGRAM_PAIR_CODE', code);

  // Secrets can take a moment to become visible to the Worker.
  let result;
  let lastError;
  for (let i = 0; i < 25; i++) {
    try {
      const candidate = await api(config, 'POST', '/telegram/setup');
      const expected = `start=${encodeURIComponent(code)}`;
      if (typeof candidate.pairUrl !== 'string' || !candidate.pairUrl.endsWith(expected)) {
        lastError = new Error('the new pairing code is not active yet');
        await sleep(1000);
        continue;
      }
      result = candidate;
      break;
    } catch (error) {
      lastError = error;
      const message = error instanceof Error ? error.message : String(error);
      if (message.includes('getMe failed') || message.includes('Unauthorized')) throw error;
      await sleep(1000);
    }
  }
  if (!result) {
    throw new Error(
      `Could not configure Telegram: ${lastError instanceof Error ? lastError.message : String(lastError)}`,
    );
  }
  if (result.webhook?.last_error_message) {
    console.warn(`\nTelegram webhook warning: ${result.webhook.last_error_message}`);
  }

  const pairUrl = result.pairUrl;
  config.telegram = { username: result.username, pairCode: code, webhookUrl: result.webhookUrl };
  saveConfig(config);

  if (!quiet) {
    console.log('\nTelegram is connected.');
    console.log(`  Bot:      https://t.me/${result.username}`);
    console.log(`  Pair:     ${pairUrl}`);
    console.log(`  Code:     ${code}`);
    if (result.menu === false) {
      console.warn('  Warning:  could not set the Telegram command menu (commands still work).');
    }
    console.log('\nOpen the pairing link and press Start. Then send:');
    console.log('  /login');
    console.log('  /otp 123456');
  }

  if (waitMs > 0) {
    if (!quiet) console.log('\nWaiting for Telegram pairing...');
    await waitForPair(config, waitMs);
    if (!quiet) console.log('Telegram chat paired.');
  }

  return { ...result, pairUrl, pairCode: code };
}

export async function waitForRun(config, previousFinishedAt, timeoutMs = 300_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const status = await api(config, 'GET', '/status');
    if (!status.run) {
      const last = await api(config, 'GET', '/last');
      if (last && last.finishedAt > previousFinishedAt) return last;
    }
    await sleep(1000);
  }
  throw new Error('Timed out waiting for the run to finish. Check `npm run status`.');
}

export function printRun(last) {
  console.log(
    `${last.ok ? 'Run ok' : 'Run FAILED'} (${last.trigger}, ${
      last.finishedAt - last.startedAt
    } ms)`,
  );
  if (last.error) console.log(`Error: ${last.error}`);
  for (const warning of last.warnings ?? []) console.log(`Warning: ${warning}`);
  for (const entry of last.log ?? []) {
    const detail = entry.error ? ` - ${entry.error}` : '';
    console.log(`${entry.ok ? 'ok  ' : 'FAIL'} line ${entry.line}: ${entry.cmd}${detail}`);
  }
}

/** Swap in `game status` + `game ranks`, run them, and restore the daily script. Spends no game tokens. */
export async function runSafeCheck(config) {
  const before = await api(config, 'GET', '/status');
  if (before.run) {
    console.log('A run is already in progress; skipping the safe check.');
    return;
  }
  console.log('Running a safe `game status` + `game ranks` check (no tokens are spent)...');
  const previous = await api(config, 'GET', '/last');
  await api(config, 'POST', '/smoke');
  const last = await waitForRun(config, previous?.finishedAt ?? 0, 120_000);
  printRun(last);
  console.log('Daily script restored.');
  if (!last.ok) throw new Error('The safe check failed; the daily script has been restored.');
}

export async function main(operation) {
  try {
    await operation();
  } catch (error) {
    console.error(`\nError: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  }
}
