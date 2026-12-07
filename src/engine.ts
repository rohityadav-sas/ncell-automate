import type { Accounts, Fetcher } from './account';
import { GAME_COST, Game, isInsufficientTokens, type GameState } from './game';
import { solveMath } from './math';
import type { Cmd } from './script';
import { DAY_MS, NcellError, errorMessage, isObj, nptDateKey } from './util';

/**
 * Resumable, request-budgeted script executor.
 *
 * Workers Free allows 10 ms CPU and 50 outgoing requests per invocation, so a script cannot run
 * in one go. The engine runs a *slice*: as many requests as the budget allows, then returns so the
 * next alarm continues from the persisted cursor. A slice can also be killed at any instant
 * (CPU limit, crash); every paid action therefore records its intent BEFORE it is sent, which
 * makes spins, scratches and math entry fees at-most-once. Claims and check-in are idempotent
 * ("already claimed" counts as success), so they simply repeat.
 */

export interface Store {
  get<T>(key: string): Promise<T | undefined>;
  put(key: string, value: unknown): Promise<void>;
  delete(key: string): Promise<void>;
}

export interface Entry {
  line: number;
  cmd: string;
  ok: boolean;
  info?: unknown;
  error?: string;
}

export interface RunMeta {
  dateKey: string;
  trigger: 'alarm' | 'cron' | 'manual';
  startedAt: number;
  cmds: Cmd[];
  log: Entry[];
  warnings: string[];
  /** Outgoing requests allowed per slice. Halved automatically if a slice is ever killed. */
  maxReq: number;
  /** How many log entries have already been sent to Telegram (at-least-once delivery). */
  reported?: number;
  /** Waiting for the 24-hour plan window to reopen (no requests are sent while waiting). */
  planWait?: PlanWait;
  /** Retrying a plan claim every few seconds after it became due. */
  retry?: PlanRetry;
}

/** Persisted across runs: the last successful purchase of a plan. */
export interface PlanClaim {
  planId: string;
  /** Actual time the purchase succeeded. */
  at: number;
  subscriptionCode?: string;
}

/** Persisted across runs: the last weekly rank seen on the leaderboard. */
export interface GameRank {
  rank: number;
  points?: number;
  /** Reward label from the leaderboard, for example "100MB". */
  prize?: string;
  /** The same reward converted to megabytes. */
  prizeMb?: number;
  /** The rank was readable but outside every prize band. */
  outsidePrizes?: boolean;
  at: number;
}

export interface PlanWait {
  plan: string;
  until: number;
  lastClaimAt: number;
  /** Telegram notification timestamp, so the bot does not repeat the same message. */
  notifiedAt?: number;
}

export interface PlanAttempt {
  at: number;
  ok: boolean;
  code?: string;
  error?: string;
}

export interface PlanRetry {
  plan: string;
  attempts: number;
  firstAt: number;
  lastAt: number;
  nextAt: number;
  lastError?: string;
  lastCode?: string;
  notifiedAt?: number;
  history: PlanAttempt[];
}

export interface Cursor {
  pc: number;
  /** Claims processed / paid games started for the current command. */
  done: number;
  started?: boolean;
  ids?: number[];
  phase?: 'idle' | 'starting' | 'playing';
  asked?: number;
  nextAt?: number;
  results: unknown[];
}

export type Outcome = { status: 'more' } | { status: 'wait'; at: number } | { status: 'done'; ok: boolean; error?: string };

export interface Services {
  store: Store;
  accounts: Accounts;
  /** Already wrapped by the caller so each call is counted. */
  fetcher: Fetcher;
  counter: { used: number; max: number };
  gameBase: string;
  signal?: AbortSignal;
  now: () => number;
  stopOnError: boolean;
  /** Plan-claim retry cadence (default 5 seconds). */
  planRetryDelayMs?: number;
  /** How long to keep retrying after the first failed claim (default 30 minutes). */
  planRetryWindowMs?: number;
  /** Do not block a run for longer than this before a known 24-hour window reopens (default 2 hours). */
  maxPlanWaitMs?: number;
}

const SESSION_MAX_AGE_MS = 600_000; // same as the ncell SDK
const REOPEN_COST = 7; // gameUrl (worst 3) + page with up to two redirects (3) + 1 slack
const MATH_QUESTION_CAP = 60;
/** Hard caps for `--count all`: never let a server bug loop forever. */
const MAX_ALL_GAMES = 500;
const MAX_ALL_MATH_GAMES = 100;
/** Plan 1225 is a 24-hour free pack: retry only this line, without re-running the script. */
export const PLAN_RETRY_DELAY_MS = 5_000;
export const PLAN_RETRY_WINDOW_MS = 30 * 60_000;
export const MAX_PLAN_WAIT_MS = 2 * 60 * 60_000;
const PLAN_HISTORY = 100;

export const freshCursor = (pc: number): Cursor => ({ pc, done: 0, results: [] });

/** Ncell answers "not yet" in several ways while the 24-hour window is still closed. */
export function isRetryablePlanError(error: unknown): boolean {
  if (!(error instanceof NcellError)) return false;
  return ['PLAN_NOT_FOUND', 'PSU2001', 'PSU2002', 'PSU2009', 'PSU2010', 'BIL2006'].includes(error.code);
}

type StepResult = 'done' | 'budget' | { wait: number };

export async function runSlice(sv: Services): Promise<Outcome> {
  const loaded = await sv.store.get<RunMeta>('run');
  if (loaded === undefined) return { status: 'done', ok: true };
  const run: RunMeta = loaded;
  let cursor = (await sv.store.get<Cursor>('cursor')) ?? freshCursor(0);
  let game: Game | undefined;
  const saved = await sv.store.get<GameState>('game');
  if (saved !== undefined) game = new Game(saved, sv.fetcher, sv.gameBase, sv.signal);

  const left = () => sv.counter.max - sv.counter.used;
  const saveCursor = () => sv.store.put('cursor', cursor);
  const saveGame = async () => {
    if (game) await sv.store.put('game', game.state);
  };

  /** SDK rule: reopen after 10 minutes, or at the start of a command if the balance is unknown. */
  async function ensureGame(): Promise<Game | 'budget'> {
    const stale = game === undefined || sv.now() - game.state.openedAt >= SESSION_MAX_AGE_MS;
    const unknownBalance = game !== undefined && game.state.tokens === undefined && cursor.started !== true;
    if (!stale && !unknownBalance) return game as Game;
    if (left() < REOPEN_COST) return 'budget';
    const url = await sv.accounts.gameUrl();
    game = await Game.open(sv.fetcher, url, sv.gameBase, sv.signal, sv.now());
    await saveGame();
    return game;
  }

  const record = (cmd: Cmd, entry: Omit<Entry, 'line' | 'cmd'>) => run.log.push({ line: cmd.line, cmd: cmd.text, ...entry });

  async function advance(cmd: Cmd, info?: unknown): Promise<void> {
    record(cmd, { ok: true, ...(info === undefined ? {} : { info }) });
    cursor = freshCursor(cursor.pc + 1);
    await sv.store.put('run', run);
    await saveCursor();
  }

  async function step(cmd: Cmd): Promise<StepResult> {
    switch (cmd.op) {
      case 'subscribe': {
        const now = sv.now();
        const claim = await sv.store.get<PlanClaim>('planClaim');
        const today = nptDateKey(now);

        if (claim?.planId === cmd.plan) {
          if (nptDateKey(claim.at) === today) {
            // A manual rerun (or a second script run) must not wait 24 hours.
            delete run.planWait;
            delete run.retry;
            await advance(cmd, {
              plan: cmd.plan,
              skipped: true,
              reason: 'already-claimed-today',
              lastClaimAt: claim.at,
              nextClaimAt: claim.at + DAY_MS,
            });
            return 'done';
          }

          const availableAt = claim.at + DAY_MS;
          if (now < availableAt) {
            const wait = availableAt - now;
            if (wait <= (sv.maxPlanWaitMs ?? MAX_PLAN_WAIT_MS)) {
              if (run.planWait?.plan !== cmd.plan || run.planWait.until !== availableAt) {
                run.planWait = { plan: cmd.plan, until: availableAt, lastClaimAt: claim.at };
                await sv.store.put('run', run);
              }
              return { wait: availableAt };
            }
            run.warnings.push(
              `line ${cmd.line}: next ${cmd.plan} claim is not until ${new Date(availableAt).toISOString()}; skipping it this run`,
            );
            delete run.planWait;
            delete run.retry;
            await advance(cmd, {
              plan: cmd.plan,
              skipped: true,
              reason: 'next-claim-too-far',
              lastClaimAt: claim.at,
              nextClaimAt: availableAt,
            });
            return 'done';
          }
        }

        if (run.planWait !== undefined) {
          delete run.planWait;
          await sv.store.put('run', run);
        }
        // Catalog lookup + purchase, plus room for one token refresh.
        if (left() < 5) return 'budget';

        const delay = sv.planRetryDelayMs ?? PLAN_RETRY_DELAY_MS;
        const windowMs = sv.planRetryWindowMs ?? PLAN_RETRY_WINDOW_MS;
        const retry = run.retry?.plan === cmd.plan ? run.retry : undefined;

        try {
          const info = await sv.accounts.subscribe(cmd.plan, cmd.category);
          const claimedAt = sv.now();
          await sv.store.put('planClaim', {
            planId: cmd.plan,
            at: claimedAt,
            subscriptionCode: info.plan.subscriptionCode,
          } satisfies PlanClaim);
          delete run.planWait;
          delete run.retry;
          await advance(cmd, {
            plan: info.plan,
            already: info.already,
            attempts: retry?.attempts ?? 0,
            ...(retry === undefined
              ? {}
              : {
                  firstAttemptAt: retry.firstAt,
                  lastError: retry.lastError,
                  history: retry.history.slice(-20),
                }),
            nextClaimAt: claimedAt + DAY_MS,
          });
          return 'done';
        } catch (error) {
          const failedAt = sv.now();
          if (!isRetryablePlanError(error)) {
            delete run.planWait;
            delete run.retry;
            record(cmd, {
              ok: false,
              error: errorMessage(error),
              ...(retry === undefined
                ? {}
                : {
                    info: {
                      plan: cmd.plan,
                      attempts: retry.attempts,
                      lastError: retry.lastError,
                      history: retry.history.slice(-20),
                    },
                  }),
            });
            cursor = freshCursor(cursor.pc + 1);
            await sv.store.put('run', run);
            await saveCursor();
            return 'done';
          }

          const state: PlanRetry = retry ?? {
            plan: cmd.plan,
            attempts: 0,
            firstAt: failedAt,
            lastAt: failedAt,
            nextAt: failedAt,
            history: [],
          };
          state.attempts++;
          state.lastAt = failedAt;
          state.nextAt = failedAt + delay;
          state.lastError = errorMessage(error);
          state.lastCode = error instanceof NcellError ? error.code : undefined;
          state.history.push({
            at: failedAt,
            ok: false,
            ...(state.lastCode === undefined ? {} : { code: state.lastCode }),
            error: state.lastError,
          });
          if (state.history.length > PLAN_HISTORY) state.history = state.history.slice(-PLAN_HISTORY);
          run.retry = state;
          delete run.planWait;
          console.log(
            '[ncell] plan retry',
            JSON.stringify({
              plan: cmd.plan,
              attempt: state.attempts,
              code: state.lastCode,
              error: state.lastError,
              nextAt: state.nextAt,
            }),
          );

          if (failedAt - state.firstAt >= windowMs) {
            run.warnings.push(
              `line ${cmd.line}: ${cmd.plan} was not claimable after ${state.attempts} attempts; continuing`,
            );
            record(cmd, {
              ok: false,
              error: `${state.lastError ?? 'Plan claim failed'} (after ${state.attempts} attempts over ${Math.round(
                (failedAt - state.firstAt) / 1000,
              )}s)`,
              info: {
                plan: cmd.plan,
                attempts: state.attempts,
                firstAttemptAt: state.firstAt,
                lastError: state.lastError,
                lastCode: state.lastCode,
                history: state.history.slice(-20),
              },
            });
            delete run.retry;
            cursor = freshCursor(cursor.pc + 1);
            await sv.store.put('run', run);
            await saveCursor();
            return 'done';
          }

          await sv.store.put('run', run);
          return { wait: state.nextAt };
        }
      }

      case 'checkin':
      case 'status':
      case 'ranks': {
        const g = await ensureGame();
        if (g === 'budget' || left() < 1) return 'budget';
        cursor.started = true;
        if (cmd.op === 'checkin') {
          const data = await g.checkIn();
          await saveGame();
          await advance(cmd, { message: typeof data.message === 'string' ? data.message : undefined, tokens: g.state.tokens });
        } else if (cmd.op === 'status') {
          const data = await g.status();
          await advance(cmd, { tokens: g.state.tokens, tasks: Array.isArray(data.challenges) ? data.challenges.length : undefined });
        } else {
          const data = await g.ranks();
          if (typeof data.rank === 'number') {
            await sv.store.put('gameRank', {
              rank: data.rank,
              at: sv.now(),
              ...(typeof data.points === 'number' ? { points: data.points } : {}),
              ...(typeof data.prize === 'string' ? { prize: data.prize } : {}),
              ...(typeof data.prizeMb === 'number' ? { prizeMb: data.prizeMb } : {}),
              ...(data.outsidePrizes === true ? { outsidePrizes: true } : {}),
            } satisfies GameRank);
          }
          await advance(cmd, data);
        }
        return 'done';
      }

      case 'claim': {
        const g = await ensureGame();
        if (g === 'budget') return 'budget';
        cursor.started = true;
        if (cursor.ids === undefined) {
          if (cmd.ids === 'all') {
            if (left() < 1) return 'budget';
            cursor.ids = Game.claimable(await g.status());
          } else cursor.ids = cmd.ids;
          await saveCursor();
        }
        while (cursor.done < cursor.ids.length) {
          if (left() < 1) return 'budget';
          const result = await g.claim(cursor.ids[cursor.done] as number);
          cursor.done++;
          cursor.results.push({ id: result.id, ok: result.ok, already: result.already });
        }
        await saveGame();
        const failed = (cursor.results as { ok: boolean }[]).filter((r) => !r.ok).length;
        const info = { claimed: cursor.ids.length - failed, failed, tokens: g.state.tokens };
        if (failed > 0) throw Object.assign(new NcellError('One or more tasks could not be claimed', 'CLAIM_FAILED'), { info });
        await advance(cmd, info);
        return 'done';
      }

      case 'spin':
      case 'scratch': {
        const g = await ensureGame();
        if (g === 'budget') return 'budget';
        cursor.started = true;
        const all = cmd.count === 'all';
        if (all && g.state.tokens === undefined) {
          throw new NcellError('Could not read the current game-token balance', 'INVALID_RESPONSE');
        }
        let stop = 'count';
        while (all || cursor.done < (cmd.count as number)) {
          if (all && g.state.tokens !== undefined && g.state.tokens < GAME_COST) {
            stop = 'insufficient_tokens';
            break;
          }
          if (all && cursor.done >= MAX_ALL_GAMES) {
            stop = 'cap';
            run.warnings.push(
              `line ${cmd.line}: ${cmd.op} stopped at the ${MAX_ALL_GAMES}-game safety cap`,
            );
            break;
          }
          const wait = delayGate(cmd, cursor, sv.now());
          if (wait !== undefined) {
            await saveCursor();
            await saveGame();
            return { wait };
          }
          if (left() < 1) return 'budget';
          cursor.done++; // at-most-once: the intent is saved before the paid request is sent
          await saveCursor();
          try {
            const data = await g.reward(cmd.op);
            cursor.results.push(data.value);
          } catch (error) {
            if (all && isInsufficientTokens(error)) {
              stop = 'insufficient_tokens';
              cursor.done--;
              break;
            }
            throw error;
          }
        }
        await saveGame();
        await advance(cmd, { games: cursor.results.length, rewards: cursor.results, stop, tokens: g.state.tokens });
        return 'done';
      }

      case 'math': {
        const g = await ensureGame();
        if (g === 'budget') return 'budget';
        cursor.started = true;
        const all = cmd.count === 'all';
        let stop = 'count';
        for (;;) {
          if (cursor.phase === 'starting') {
            // The previous attempt died between "about to start" and "started": it may or may not have paid.
            run.warnings.push(`line ${cmd.line}: math game ${cursor.done} start was interrupted; not repeated`);
            cursor.phase = 'idle';
          }
          if (cursor.phase !== 'playing') {
            if (all && g.state.tokens !== undefined && g.state.tokens < GAME_COST) {
              stop = 'insufficient_tokens';
              break;
            }
            if (all && g.state.tokens === undefined) {
              throw new NcellError('Could not read the current game-token balance', 'INVALID_RESPONSE');
            }
            if (all && cursor.done >= MAX_ALL_MATH_GAMES) {
              stop = 'cap';
              run.warnings.push(
                `line ${cmd.line}: math stopped at the ${MAX_ALL_MATH_GAMES}-game safety cap`,
              );
              break;
            }
            if (!all && cursor.done >= (cmd.count as number)) break;
            const wait = delayGate(cmd, cursor, sv.now());
            if (wait !== undefined) {
              await saveCursor();
              await saveGame();
              return { wait };
            }
            if (left() < 3) return 'budget';
            cursor.done++;
            cursor.phase = 'starting';
            cursor.asked = 0;
            await saveCursor(); // at-most-once: saved before the entry fee can be charged
            let start;
            try {
              start = await g.math('start_game');
            } catch (error) {
              cursor.phase = 'idle';
              if (all && isInsufficientTokens(error)) {
                cursor.done--;
                stop = 'insufficient_tokens';
                break;
              }
              throw error;
            }
            if (start.success !== true) {
              cursor.phase = 'idle';
              throw new NcellError('Ncell returned an invalid math start', 'INVALID_RESPONSE', undefined, start);
            }
            g.chargeEntryFee();
            cursor.phase = 'playing';
            await saveCursor();
          }

          // Playing: question + answer always travel together inside one slice.
          let result: Record<string, unknown> | undefined;
          while (result === undefined) {
            if ((cursor.asked ?? 0) >= MATH_QUESTION_CAP) {
              cursor.phase = 'idle';
              throw new NcellError('Math game exceeded the expected number of questions', 'INVALID_RESPONSE');
            }
            if (left() < 2) return 'budget';
            const question = await g.math('get_question');
            if (question.win === true || question.game_over === true) {
              result = question;
              break;
            }
            const answer = solveMath(question);
            const response = await g.math('submit_answer', answer);
            cursor.asked = (cursor.asked ?? 0) + 1;
            const outcome = String(response.result);
            if (outcome === 'win' || outcome === 'game_over' || outcome === 'lose') result = response;
            else if (outcome !== 'correct' && outcome !== 'wrong') {
              cursor.phase = 'idle';
              throw new NcellError('Ncell returned an invalid math result', 'INVALID_RESPONSE', undefined, response);
            }
          }
          cursor.phase = 'idle';
          const won = result.result === 'win' || result.win === true;
          cursor.results.push(won ? 'win' : 'lose');
          await saveCursor();
          await saveGame();
          if (!won) throw Object.assign(new NcellError('Math game lost', 'GAME_LOST'), { info: { results: cursor.results } });
        }
        await saveGame();
        await advance(cmd, { games: cursor.results.length, results: cursor.results, stop, tokens: g.state.tokens });
        return 'done';
      }
    }
  }

  try {
    while (cursor.pc < run.cmds.length) {
      const cmd = run.cmds[cursor.pc] as Cmd;
      try {
        const result = await step(cmd);
        if (result === 'budget') {
          await sv.store.put('run', run);
          await saveCursor();
          await saveGame();
          return { status: 'more' };
        }
        if (result !== 'done') return { status: 'wait', at: result.wait };
      } catch (error) {
        const info = isObj((error as { info?: unknown }).info) ? (error as { info: unknown }).info : undefined;
        record(cmd, { ok: false, error: errorMessage(error), ...(info === undefined ? {} : { info }) });
        if (sv.stopOnError) {
          await sv.store.put('run', run);
          return { status: 'done', ok: false, error: `Line ${cmd.line} (${cmd.text}): ${errorMessage(error)}` };
        }
        cursor = freshCursor(cursor.pc + 1);
        await sv.store.put('run', run);
        await saveCursor();
      }
    }
    await sv.store.put('run', run);
    return { status: 'done', ok: run.log.every((entry) => entry.ok) };
  } catch (error) {
    // Reached only for storage/runtime failures; command errors are handled above.
    return { status: 'done', ok: false, error: errorMessage(error) };
  }
}

/** --delay between games: returns the wake-up time while we still have to wait, otherwise undefined. */
function delayGate(cmd: Extract<Cmd, { delay: number }>, cursor: Cursor, now: number): number | undefined {
  if (cursor.nextAt !== undefined) {
    if (now < cursor.nextAt) return cursor.nextAt;
    delete cursor.nextAt;
    return undefined;
  }
  if (cursor.done > 0 && cmd.delay > 0) {
    cursor.nextAt = now + cmd.delay * 1000;
    return cursor.nextAt;
  }
  return undefined;
}
