import { DurableObject } from 'cloudflare:workers';
import defaultScript from '../daily.ncell';
import { Accounts, DEFAULT_API, DEFAULT_GAME, DEFAULT_PLAN_CATEGORY, type Fetcher, type Session } from './account';
import {
  MAX_PLAN_WAIT_MS,
  PLAN_RETRY_DELAY_MS,
  PLAN_RETRY_WINDOW_MS,
  runSlice,
  freshCursor,
  type Cursor,
  type Entry,
  type PlanClaim,
  type RunMeta,
  type Services,
  type Store,
} from './engine';
import { formatRunSummary, formatStep } from './format';
import { Game, type GameState } from './game';
import { parseScript } from './script';
import { sendTelegram } from './telegram-api';
import { NcellError, errorMessage, formatNpt, nextMidnightNpt, nptDateKey } from './util';

/** Wake this long before midnight to open the game session (own invocation), then re-arm for the exact start. */
const PREWARM_MS = 90_000;
const WARM_LEAD_MS = 5_000;
/** A game session opened by the warm-up is reused if younger than this. */
const WARM_MAX_AGE_MS = 5 * 60_000;
/** Outgoing requests per slice. Free plan: 50 per invocation, 10 ms CPU. Halved automatically after a killed slice. */
const MAX_REQ_DEFAULT = 32;
/** Must stay >= the engine's REOPEN_COST (7) so a small slice can reopen a game session. */
const MAX_REQ_MIN = 10;
/** Safety net far below the 50-request platform limit. */
const HARD_LIMIT = 46;
const REQUEST_TIMEOUT_MS = 25_000;
/** How long a Telegram script edit stays open while the user types the next message. */
const SCRIPT_DRAFT_MS = 10 * 60_000;

export interface LastRun {
  ok: boolean;
  trigger: RunMeta['trigger'];
  dateKey: string;
  startedAt: number;
  finishedAt: number;
  total?: number;
  error?: string;
  warnings: string[];
  log: Entry[];
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Next midnight in Nepal. Test hook: NCELL_TEST_TARGET_IN_MS makes the first target "now + N ms". */
function newTarget(env: Env, now: number): number {
  const hook = Number(env.NCELL_TEST_TARGET_IN_MS);
  return Number.isFinite(hook) && hook > 0 ? now + hook : nextMidnightNpt(now);
}

/** Nonnegative millisecond env override, with a default. */
function envMs(value: string | undefined, fallback: number): number {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback;
}

export class Scheduler extends DurableObject<Env> {
  #tail: Promise<unknown> = Promise.resolve();

  /** One operation at a time inside this object (alarms, admin calls, cron). */
  #serial<T>(operation: () => Promise<T>): Promise<T> {
    const next = this.#tail.then(operation, operation);
    this.#tail = next.catch(() => undefined);
    return next;
  }

  get #store(): Store {
    const storage = this.ctx.storage;
    return {
      get: <T>(key: string) => storage.get<T>(key),
      put: (key, value) => storage.put(key, value),
      delete: async (key) => void (await storage.delete(key)),
    };
  }

  #services(max: number): Services {
    const counter = { used: 0, max };
    const fetcher: Fetcher = (url, init) => {
      if (++counter.used > HARD_LIMIT) throw new NcellError('Request budget exhausted for this invocation', 'BUDGET');
      return fetch(url, init);
    };
    const signal = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
    const store = this.#store;
    const gameBase = this.env.NCELL_GAME_BASE ?? DEFAULT_GAME;
    const accounts = new Accounts(
      fetcher,
      {
        load: () => store.get<Session>('session'),
        save: (session) => store.put('session', session),
      },
      this.env.NCELL_API_BASE ?? DEFAULT_API,
      gameBase,
      signal,
    );
    return {
      store,
      accounts,
      fetcher,
      counter,
      gameBase,
      signal,
      now: Date.now,
      stopOnError: this.env.STOP_ON_ERROR !== 'false',
      planRetryDelayMs: envMs(this.env.PLAN_RETRY_MS, PLAN_RETRY_DELAY_MS),
      planRetryWindowMs: envMs(this.env.PLAN_RETRY_WINDOW_MS, PLAN_RETRY_WINDOW_MS),
      maxPlanWaitMs: envMs(this.env.PLAN_MAX_WAIT_MS, MAX_PLAN_WAIT_MS),
    };
  }

  async #notify(text: string): Promise<void> {
    if (!this.env.NOTIFY_URL) return;
    try {
      await fetch(this.env.NOTIFY_URL, { method: 'POST', body: text });
    } catch {
      /* an alert failure must never mask the real error */
    }
  }

  async #script(): Promise<string> {
    return (await this.ctx.storage.get<string>('script')) ?? defaultScript;
  }

  // ---------------------------------------------------------------- admin (RPC from the Worker)

  requestOtp(number: string) {
    return this.#serial(async () => {
      // Drop any game session belonging to the previous account.
      await this.ctx.storage.delete('game');
      return this.#services(4).accounts.requestOtp(number);
    });
  }

  verifyOtp(number: string, otp: string) {
    return this.#serial(() => this.#verifyOtp(number, otp));
  }

  /** Verify the OTP for the number saved by the last `/login` (Telegram flow). */
  verifyPendingOtp(otp: string) {
    return this.#serial(async () => {
      const session = await this.ctx.storage.get<Session>('session');
      const number = session?.pendingMsisdn;
      if (!number) throw new NcellError('No pending OTP; send /login 98XXXXXXXX first', 'NO_PENDING_LOGIN');
      return this.#verifyOtp(number, otp);
    });
  }

  async #verifyOtp(number: string, otp: string) {
    const previous = await this.ctx.storage.get<Session>('session');
    const result = await this.#services(4).accounts.verifyOtp(number, otp);
    await this.ctx.storage.delete('game');
    // A plan claim belongs to one MSISDN; a different account must not inherit it.
    if (previous?.account?.msisdn !== result.msisdn) await this.ctx.storage.delete('planClaim');
    // Arm the next midnight alarm immediately: no separate /arm call needed.
    await this.#arm();
    return result;
  }

  logout() {
    return this.#serial(async () => {
      if (await this.ctx.storage.get('run')) throw new NcellError('A run is in progress', 'BUSY');
      await this.ctx.storage.delete('session');
      await this.ctx.storage.delete('game');
      await this.ctx.storage.delete('planClaim');
      await this.ctx.storage.delete('scriptDraft');
      return { loggedOut: true };
    });
  }

  // ---------------------------------------------------------------- Telegram

  telegramChat(): Promise<number | null> {
    return this.ctx.storage.get<number>('telegramChat').then((chat) => chat ?? null);
  }

  setTelegramChat(chatId: number) {
    return this.#serial(async () => {
      if (!Number.isSafeInteger(chatId)) throw new NcellError('Invalid Telegram chat', 'INVALID_INPUT');
      const existing = await this.ctx.storage.get<number>('telegramChat');
      if (existing !== undefined && existing !== chatId) {
        return { paired: false as const, reason: 'already-paired' };
      }
      await this.ctx.storage.put('telegramChat', chatId);
      return { paired: true as const };
    });
  }

  unpairTelegram(chatId: number) {
    return this.#serial(async () => {
      const existing = await this.ctx.storage.get<number>('telegramChat');
      if (existing !== chatId) return { unpaired: false };
      await this.ctx.storage.delete('telegramChat');
      return { unpaired: true };
    });
  }

  /** Admin recovery: forget the paired chat without needing access to it. */
  clearTelegramChat() {
    return this.#serial(async () => {
      await this.ctx.storage.delete('telegramChat');
      return { cleared: true };
    });
  }

  async #telegram(text: string): Promise<void> {
    const chat = await this.ctx.storage.get<number>('telegramChat');
    if (chat === undefined) return;
    await sendTelegram(this.env, chat, text);
  }

  /** Sends only the log entries not reported yet; survives killed slices via the persisted counter. */
  async #reportSteps(run: RunMeta): Promise<void> {
    if (!this.env.TELEGRAM_BOT_TOKEN) return;
    const chat = await this.ctx.storage.get<number>('telegramChat');
    if (chat === undefined) return;
    const reported = run.reported ?? 0;
    if (run.log.length <= reported) return;
    const added = run.log.slice(reported);
    const lines = added.map((entry, offset) => formatStep(entry, reported + offset + 1, run.cmds.length));
    const failed = added.some((entry) => !entry.ok);
    const header =
      added.length === 1
        ? failed
          ? '❌ Step failed'
          : '✅ Step completed'
        : `${failed ? '❌' : '✅'} ${added.length} steps completed`;
    const sent = await sendTelegram(this.env, chat, `${header}\n${lines.join('\n')}`);
    if (!sent) return; // retry on the next slice; at-least-once delivery
    run.reported = run.log.length;
    await this.ctx.storage.put('run', run);
  }

  /** One message while waiting for the 24h window, then at most one retry update per minute. */
  async #reportPlanWait(run: RunMeta): Promise<void> {
    if (!this.env.TELEGRAM_BOT_TOKEN) return;
    const chat = await this.ctx.storage.get<number>('telegramChat');
    if (chat === undefined) return;
    const now = Date.now();

    if (run.planWait !== undefined) {
      if (run.planWait.notifiedAt !== undefined) return;
      const sent = await sendTelegram(
        this.env,
        chat,
        `⏳ Plan ${run.planWait.plan} is not claimable yet.\nLast claim: ${formatNpt(
          run.planWait.lastClaimAt,
        )}\nWaiting until: ${formatNpt(run.planWait.until)}`,
      );
      if (sent) {
        run.planWait.notifiedAt = now;
        await this.ctx.storage.put('run', run);
      }
      return;
    }

    const retry = run.retry;
    if (retry === undefined) return;
    if (retry.notifiedAt !== undefined && now - retry.notifiedAt < 60_000) return;
    const seconds = Math.max(1, Math.round(envMs(this.env.PLAN_RETRY_MS, PLAN_RETRY_DELAY_MS) / 1000));
    const sent = await sendTelegram(
      this.env,
      chat,
      `⏳ Plan ${retry.plan} is not claimable yet; retrying every ${seconds}s (attempt ${
        retry.attempts
      }, last: ${retry.lastError ?? 'unknown'}).`,
    );
    if (sent) {
      retry.notifiedAt = now;
      await this.ctx.storage.put('run', run);
    }
  }

  /** Safe `game status` run: swaps the script temporarily and always restores it on finish. */
  smoke() {
    return this.#serial(async () => {
      if (await this.ctx.storage.get('run')) throw new NcellError('A run is in progress', 'BUSY');
      const target = await this.ctx.storage.get<number>('target');
      if (target !== undefined) {
        const delta = target - Date.now();
        if (delta > -5 * 60_000 && delta < 10 * 60_000) {
          throw new NcellError('Too close to the midnight run; try again after 00:05 NPT', 'TOO_CLOSE');
        }
      }
      if (!(await this.#services(1).accounts.status()).account) {
        throw new NcellError('No saved account. Log in first', 'NOT_LOGGED_IN');
      }
      const custom = await this.ctx.storage.get<string>('script');
      await this.ctx.storage.put(
        'smokeRestore',
        custom === undefined ? { default: true } : { source: custom },
      );
      try {
        await this.ctx.storage.put('script', 'ncell game status');
        const steps = await this.#start('manual', nptDateKey(Date.now()));
        await this.ctx.storage.setAlarm(Date.now());
        return { started: true, steps };
      } catch (error) {
        await this.#restoreSmokeScript();
        throw error;
      }
    });
  }

  async #restoreSmokeScript(): Promise<void> {
    const s = this.ctx.storage;
    const restore = await s.get<{ source?: string; default?: boolean }>('smokeRestore');
    if (!restore) return;
    if (restore.default) await s.delete('script');
    else if (restore.source !== undefined) await s.put('script', restore.source);
    await s.delete('smokeRestore');
  }

  getScript() {
    return this.#serial(async () => {
      const custom = await this.ctx.storage.get<string>('script');
      return { source: custom ?? defaultScript, custom: custom !== undefined };
    });
  }

  async #saveScript(source: string) {
    if (typeof source !== 'string' || source.trim() === '') {
      throw new NcellError('Script must not be empty', 'INVALID_INPUT');
    }
    if (source.length > 20_000) throw new NcellError('Script must be text under 20 KB', 'INVALID_INPUT');
    const steps = parseScript(source).length; // full validation now, not at midnight
    await this.ctx.storage.put('script', source);
    return { bytes: source.length, steps };
  }

  setScript(source: string) {
    return this.#serial(() => this.#saveScript(source));
  }

  resetScript() {
    return this.#serial(async () => {
      await this.ctx.storage.delete('script');
      await this.ctx.storage.delete('scriptDraft');
      return { custom: false, steps: parseScript(defaultScript).length };
    });
  }

  /** Telegram: `/script set` opens a short edit window; the next plain message is the script. */
  prepareScriptEdit(chatId: number) {
    return this.#serial(async () => {
      if ((await this.ctx.storage.get<number>('telegramChat')) !== chatId) {
        throw new NcellError('Not authorized', 'UNAUTHORIZED');
      }
      await this.ctx.storage.put('scriptDraft', { chatId, at: Date.now() });
      return { ready: true };
    });
  }

  saveScriptEdit(chatId: number, source: string) {
    return this.#serial(async () => {
      const s = this.ctx.storage;
      if ((await s.get<number>('telegramChat')) !== chatId) return { saved: false as const };
      const draft = await s.get<{ chatId: number; at: number }>('scriptDraft');
      if (draft?.chatId !== chatId || Date.now() - draft.at > SCRIPT_DRAFT_MS) {
        await s.delete('scriptDraft');
        return { saved: false as const };
      }
      const result = await this.#saveScript(source);
      await s.delete('scriptDraft');
      return { saved: true as const, ...result };
    });
  }

  cancelScriptEdit(chatId: number) {
    return this.#serial(async () => {
      const s = this.ctx.storage;
      const draft = await s.get<{ chatId: number }>('scriptDraft');
      if (draft?.chatId === chatId) await s.delete('scriptDraft');
      return { cancelled: true };
    });
  }

  last() {
    return this.ctx.storage.get<LastRun>('last').then((last) => last ?? null);
  }

  status() {
    return this.#serial(async () => {
      const s = this.ctx.storage;
      const [account, target, alarm, attempt, success, run, cursor, last, maxReq, custom, planClaim, paused, telegramChat] =
        await Promise.all([
          this.#services(1).accounts.status(),
          s.get<number>('target'),
          s.getAlarm(),
          s.get<string>('attempt'),
          s.get<string>('success'),
          s.get<RunMeta>('run'),
          s.get<Cursor>('cursor'),
          s.get<LastRun>('last'),
          s.get<number>('maxReq'),
          s.get<string>('script'),
          s.get<PlanClaim>('planClaim'),
          s.get<boolean>('paused'),
          s.get<number>('telegramChat'),
        ]);
      return {
        account,
        target: target ?? null,
        targetIso: target ? new Date(target).toISOString() : null,
        alarm,
        alarmIso: alarm ? new Date(alarm).toISOString() : null,
        lastAttemptDate: attempt ?? null,
        lastSuccessDate: success ?? null,
        maxRequestsPerSlice: maxReq ?? MAX_REQ_DEFAULT,
        customScript: custom !== undefined,
        paused: paused === true,
        telegram: {
          configured: Boolean(this.env.TELEGRAM_BOT_TOKEN),
          paired: telegramChat !== undefined,
        },
        planClaim: planClaim ?? null,
        run: run
          ? {
              dateKey: run.dateKey,
              trigger: run.trigger,
              step: (cursor?.pc ?? 0) + 1,
              of: run.cmds.length,
              warnings: run.warnings,
              planWait: run.planWait
                ? { plan: run.planWait.plan, until: run.planWait.until, lastClaimAt: run.planWait.lastClaimAt }
                : null,
              retry: run.retry
                ? {
                    plan: run.retry.plan,
                    attempts: run.retry.attempts,
                    firstAt: run.retry.firstAt,
                    lastAt: run.retry.lastAt,
                    nextAt: run.retry.nextAt,
                    lastError: run.retry.lastError,
                    lastCode: run.retry.lastCode,
                  }
                : null,
            }
          : null,
        last: last ? { ok: last.ok, trigger: last.trigger, dateKey: last.dateKey, ms: last.finishedAt - last.startedAt, error: last.error, warnings: last.warnings } : null,
      };
    });
  }

  /** Makes sure the midnight alarm exists (and resumes a stalled run). Safe to call any time. */
  arm() {
    return this.#serial(() => this.#arm());
  }

  /** Stop automatic midnight runs. A run already in progress is allowed to finish. */
  pause() {
    return this.#serial(async () => {
      const s = this.ctx.storage;
      await s.put('paused', true);
      const run = await s.get<RunMeta>('run');
      if (!run) {
        await s.delete('target');
        await s.deleteAlarm();
      }
      return { paused: true, runInProgress: run !== undefined, alarm: await s.getAlarm() };
    });
  }

  /** Resume automatic midnight runs and re-arm the next one. */
  resume() {
    return this.#serial(async () => {
      const s = this.ctx.storage;
      await s.delete('paused');
      const run = await s.get<RunMeta>('run');
      if (run) {
        if ((await s.getAlarm()) === null) await s.setAlarm(Date.now());
        return { paused: false, runInProgress: true, target: null, alarm: await s.getAlarm() };
      }
      await s.delete('target');
      const target = newTarget(this.env, Date.now());
      await s.put('target', target);
      await s.setAlarm(Math.max(target - PREWARM_MS, Date.now() + 1000));
      return {
        paused: false,
        runInProgress: false,
        target,
        targetIso: new Date(target).toISOString(),
        alarm: await s.getAlarm(),
      };
    });
  }

  async #arm() {
    const s = this.ctx.storage;
    const now = Date.now();
    const run = await s.get<RunMeta>('run');
    if ((await s.get<boolean>('paused')) === true) {
      if (!run) {
        await s.delete('target');
        await s.deleteAlarm();
      }
      return {
        target: null,
        targetIso: null,
        alarm: await s.getAlarm(),
        paused: true,
        runInProgress: run !== undefined,
      };
    }
    let target = await s.get<number>('target');
    if (target === undefined || target < now - 12 * 3_600_000) {
      target = newTarget(this.env, now);
      await s.put('target', target);
    }
    const alarm = await s.getAlarm();
    if (alarm === null) await s.setAlarm(run ? now : Math.max(target - PREWARM_MS, now + 1000));
    return {
      target,
      targetIso: new Date(target).toISOString(),
      alarm: await s.getAlarm(),
      paused: false,
      runInProgress: run !== undefined,
    };
  }

  /** Manual run (starts immediately; progress via status/last). */
  runNow() {
    return this.#serial(async () => {
      if (await this.ctx.storage.get('run')) throw new NcellError('A run is already in progress', 'BUSY');
      if (!(await this.#services(1).accounts.status()).account) throw new NcellError('No saved account. Log in first', 'NOT_LOGGED_IN');
      const dateKey = nptDateKey(Date.now());
      const steps = await this.#start('manual', dateKey);
      await this.ctx.storage.setAlarm(Date.now());
      return { started: true, dateKey, steps };
    });
  }

  /** One-off plan purchase from Telegram; independent of the daily script. */
  subscribeNow(planId: string, category?: number) {
    return this.#serial(async () => {
      if (await this.ctx.storage.get('run')) throw new NcellError('A run is in progress', 'BUSY');
      return this.#services(5).accounts.subscribe(planId, category ?? DEFAULT_PLAN_CATEGORY);
    });
  }

  /** Admin/debug: the last successful plan claim persisted across runs. */
  getPlanClaim() {
    return this.#serial(async () => (await this.ctx.storage.get<PlanClaim>('planClaim')) ?? null);
  }

  /** Admin/debug: seed or correct the last claim time after a manual purchase. */
  setPlanClaim(planId: string, at?: number) {
    return this.#serial(async () => {
      if (!/^\d+$/.test(planId) || Number(planId) <= 0) {
        throw new NcellError('Plan ID must be a positive integer', 'INVALID_INPUT');
      }
      const timestamp = at ?? Date.now();
      if (!Number.isFinite(timestamp) || timestamp <= 0) {
        throw new NcellError('Timestamp must be a positive epoch millisecond', 'INVALID_INPUT');
      }
      const claim: PlanClaim = { planId, at: timestamp };
      await this.ctx.storage.put('planClaim', claim);
      return claim;
    });
  }

  /** Cron safety net (00:05 Nepal time): re-arm, resume a stalled chain, or run late if midnight was missed. */
  watchdog() {
    return this.#serial(async () => {
      const s = this.ctx.storage;
      const run = await s.get<RunMeta>('run');
      if ((await s.get<boolean>('paused')) === true && !run) {
        await s.deleteAlarm();
        await s.delete('target');
        return { action: 'paused' };
      }
      await this.#arm();
      const dateKey = nptDateKey(Date.now());
      if (run) {
        if (Date.now() - run.startedAt > 6 * 3_600_000) await this.#finish(run, { ok: false, error: 'Run abandoned after 6 hours' });
        else if ((await s.getAlarm()) === null) await s.setAlarm(Date.now());
        return { action: 'resumed' };
      }
      if ((await s.get<string>('attempt')) === dateKey) return { action: 'nothing' };
      if ((await s.get<boolean>('paused')) === true) return { action: 'paused' };
      await this.#start('cron', dateKey);
      await s.setAlarm(Date.now());
      return { action: 'late-run' };
    });
  }

  // ---------------------------------------------------------------- run lifecycle

  async #start(trigger: RunMeta['trigger'], dateKey: string): Promise<number> {
    const s = this.ctx.storage;
    const cmds = parseScript(await this.#script());
    const meta: RunMeta = {
      dateKey,
      trigger,
      startedAt: Date.now(),
      cmds,
      log: [],
      warnings: [],
      maxReq: (await s.get<number>('maxReq')) ?? MAX_REQ_DEFAULT,
      reported: 0,
    };
    // Keep the session the warm-up just opened; otherwise start from a fresh page/CSRF/cookies.
    const warm = await s.get<GameState>('game');
    if (!(trigger === 'alarm' && warm !== undefined && Date.now() - warm.openedAt < WARM_MAX_AGE_MS)) await s.delete('game');
    await s.put('run', meta);
    await s.put('cursor', freshCursor(0));
    if (trigger !== 'manual') await s.put('attempt', dateKey); // at most one automatic run per Nepal day
    return cmds.length;
  }

  async #finish(run: RunMeta, outcome: { ok: boolean; error?: string }): Promise<void> {
    const s = this.ctx.storage;
    const smoke = (await s.get('smokeRestore')) !== undefined;
    await this.#reportSteps(run);
    if (smoke) await this.#restoreSmokeScript();
    const last: LastRun = {
      ok: outcome.ok,
      trigger: run.trigger,
      dateKey: run.dateKey,
      startedAt: run.startedAt,
      finishedAt: Date.now(),
      total: run.cmds.length,
      ...(outcome.error ? { error: outcome.error } : {}),
      warnings: run.warnings,
      log: run.log,
    };
    await s.put('last', last);
    if (outcome.ok && run.trigger !== 'manual') await s.put('success', run.dateKey);
    await s.delete('run');
    await s.delete('cursor');
    await s.delete('inslice');
    if ((await s.get<boolean>('paused')) === true) {
      await s.delete('target');
      await s.deleteAlarm();
    } else {
      const target = nextMidnightNpt(Date.now() + 1000);
      await s.put('target', target);
      await s.setAlarm(Math.max(target - PREWARM_MS, Date.now() + 1000));
    }
    await this.#telegram(formatRunSummary(run, outcome, smoke));
    if (run.trigger !== 'manual' && (!outcome.ok || run.warnings.length > 0)) {
      await this.#notify(
        `ncell ${run.dateKey}: ${outcome.ok ? 'finished with warnings' : 'run FAILED'}${outcome.error ? ` - ${outcome.error}` : ''}${run.warnings.length ? ` [${run.warnings.join('; ')}]` : ''}`,
      );
    }
  }

  async #slice(run: RunMeta): Promise<void> {
    const s = this.ctx.storage;
    await s.put('inslice', Date.now()); // cleared on normal exit; still set later means this slice was killed
    const outcome = await runSlice(this.#services(run.maxReq));
    await s.delete('inslice');
    // Reload: the engine appends to the log and warnings it persisted.
    const current = (await s.get<RunMeta>('run')) ?? run;
    await this.#reportSteps(current);
    await this.#reportPlanWait(current);
    if (outcome.status === 'more') await s.setAlarm(Date.now());
    else if (outcome.status === 'wait') await s.setAlarm(outcome.at);
    else await this.#finish(current, outcome);
  }

  /** The previous invocation never reached its end (CPU limit or crash): shrink the slice size so it can succeed. */
  async #sliceDied(): Promise<void> {
    const s = this.ctx.storage;
    await s.delete('inslice');
    const run = await s.get<RunMeta>('run');
    if (!run) return;
    run.maxReq = Math.max(MAX_REQ_MIN, Math.floor(run.maxReq / 2));
    run.warnings.push(`a slice was interrupted; request budget reduced to ${run.maxReq} per slice`);
    await s.put('run', run);
    await s.put('maxReq', run.maxReq); // tomorrow starts with the learned size
    await this.#telegram(`⚠️ A slice was interrupted; retrying with ${run.maxReq} requests per slice.`);
  }

  async #warmup(): Promise<void> {
    const s = this.ctx.storage;
    await s.put('inslice', Date.now());
    try {
      const sv = this.#services(8);
      const url = await sv.accounts.gameUrl();
      const game = await Game.open(sv.fetcher, url, sv.gameBase, sv.signal, Date.now());
      await s.put('game', game.state);
    } catch (error) {
      console.warn('[ncell] warm-up failed, continuing without it:', errorMessage(error));
      await this.#telegram(`⚠️ Warm-up failed: ${errorMessage(error)}`);
    }
    await s.delete('inslice');
  }

  /** No run in progress: this is the midnight alarm, either the early one (warm-up) or the exact-time one. */
  async #midnight(): Promise<void> {
    const s = this.ctx.storage;
    if ((await s.get<boolean>('paused')) === true) {
      await s.deleteAlarm();
      await s.delete('target');
      return;
    }
    let target = await s.get<number>('target');
    if (target === undefined || target < Date.now() - 12 * 3_600_000) {
      target = newTarget(this.env, Date.now());
      await s.put('target', target);
    }

    if (target - Date.now() > WARM_LEAD_MS + 20_000) {
      // Early alarm: its own invocation opens the game page; a second alarm does the exact-time start.
      await this.#warmup();
      await s.setAlarm(Math.max(target - WARM_LEAD_MS, Date.now() + 1000));
      return;
    }
    if (target - Date.now() > 10 * 60_000) {
      await s.setAlarm(target - WARM_LEAD_MS);
      return;
    }
    while (Date.now() < target) await sleep(Math.min(1000, target - Date.now()));

    if ((await s.get<boolean>('paused')) === true) {
      await s.deleteAlarm();
      await s.delete('target');
      return;
    }

    const dateKey = nptDateKey(target);
    if ((await s.get<string>('attempt')) === dateKey) {
      const next = nextMidnightNpt(Date.now() + 1000);
      await s.put('target', next);
      await s.setAlarm(Math.max(next - PREWARM_MS, Date.now() + 1000));
      return;
    }
    await this.#start('alarm', dateKey);
    const run = await s.get<RunMeta>('run');
    if (run) await this.#slice(run);
  }

  async alarm(): Promise<void> {
    await this.#serial(async () => {
      const s = this.ctx.storage;
      try {
        if (await s.get('inslice')) await this.#sliceDied();
        const run = await s.get<RunMeta>('run');
        if (run) await this.#slice(run);
        else await this.#midnight();
      } catch (error) {
        console.error('[ncell] alarm failed:', errorMessage(error));
        const run = await s.get<RunMeta>('run');
        if (run) await this.#finish(run, { ok: false, error: errorMessage(error) });
        else if ((await s.get<boolean>('paused')) === true) {
          await s.delete('target');
          await s.deleteAlarm();
        } else {
          const next = nextMidnightNpt(Date.now() + 1000);
          await s.put('target', next);
          await s.setAlarm(Math.max(next - PREWARM_MS, Date.now() + 1000));
        }
      }
    });
  }
}

