import type { Fetcher } from './account';
import { NcellError, isObj, type Json } from './util';

export const GAME_COST = 25;

/** Everything needed to continue talking to the game site from a later invocation. */
export interface GameState {
  csrf: string;
  cookies: Record<string, string>;
  tokens?: number;
  openedAt: number;
}

/** The small part of the weekly leaderboard that the status command needs. */
export interface RankSummary {
  rank?: number;
  points?: number;
  prize?: string;
  prizeMb?: number;
  /** True only when a readable prize table exists and the rank falls outside every band. */
  outsidePrizes?: boolean;
}

const numberFromText = (value: string | undefined): number | undefined => {
  if (value === undefined) return undefined;
  const normalized = value.replaceAll(',', '').trim();
  if (!/^\d+$/.test(normalized)) return undefined;
  const number = Number(normalized);
  return Number.isSafeInteger(number) ? number : undefined;
};

const rewardMb = (reward: string): number | undefined => {
  const match = /^(\d+(?:\.\d+)?)\s*(GB|MB)$/i.exec(reward.trim());
  if (!match) return undefined;
  const amount = Number(match[1]);
  if (!Number.isFinite(amount)) return undefined;
  return Math.round(amount * (match[2]?.toUpperCase() === 'GB' ? 1024 : 1));
};

/**
 * Extract the current weekly rank and its prize band from the leaderboard HTML.
 * Deliberately minimal: this runs inside a 10 ms CPU budget and never parses the player table.
 */
export function parseRanks(html: string): RankSummary {
  const performanceAt = html.indexOf('Your Performance');
  if (performanceAt === -1) return {};
  const performance = html.slice(performanceAt, performanceAt + 5_000);
  const rank = numberFromText(
    /class="[^"]*rank-hero(?![\w-])[^"]*"[^>]*>\s*#?([\d,]+)\s*</i.exec(performance)?.[1],
  );
  if (rank === undefined) return {};
  const points = numberFromText(
    /class="[^"]*font-800[^"]*"[^>]*>\s*([\d,]+)\s*</i.exec(performance)?.[1],
  );
  const base = { rank, ...(points === undefined ? {} : { points }) };

  const prizeAt = html.indexOf('Weekly Prize Pool');
  if (prizeAt === -1) return base;
  const prizes = html.slice(prizeAt, prizeAt + 15_000);
  const ranges = [...prizes.matchAll(/>\s*(\d+)\s*-\s*(\d+)\s*</g)].map((match) => ({
    min: Number(match[1]),
    max: Number(match[2]),
  }));
  const rewards = [...prizes.matchAll(/>\s*(\d+(?:\.\d+)?)\s*(GB|MB)\s*</gi)].map(
    (match) => `${match[1]}${match[2]?.toUpperCase()}`,
  );
  for (let index = 0; index < Math.min(ranges.length, rewards.length); index++) {
    const range = ranges[index];
    const prize = rewards[index];
    if (range === undefined || prize === undefined) continue;
    if (rank >= range.min && rank <= range.max) {
      const mb = rewardMb(prize);
      return { ...base, prize, ...(mb === undefined ? {} : { prizeMb: mb }) };
    }
  }
  if (ranges.length > 0 && rewards.length > 0) return { ...base, outsidePrizes: true };
  return base;
}

type Kind = 'standard' | 'reward' | 'math';

const tokenBalance = (value: unknown): number | undefined =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined;

function message(data: Json, fallback = 'Game request failed'): string {
  return typeof data.message === 'string' ? data.message : typeof data.error === 'string' ? data.error : fallback;
}

export const alreadyClaimed = (data: Json): boolean =>
  ['Task already completed today', 'Reward already claimed'].includes(message(data, ''));

export const alreadyCheckedIn = (data: Json): boolean => message(data, '').toLowerCase().includes('already checked');

export function isInsufficientTokens(error: unknown): boolean {
  return (
    error instanceof NcellError &&
    error.status === 200 &&
    ['insufficient tokens', 'not enough points', 'low_balance'].includes(error.message.trim().toLowerCase())
  );
}

const decodeEntities = (value: string): string =>
  value.replaceAll('&quot;', '"').replaceAll('&#039;', "'").replaceAll('&#39;', "'").replaceAll('&lt;', '<').replaceAll('&gt;', '>').replaceAll('&amp;', '&');

/**
 * Pulls the CSRF token and token balance out of the game page without an HTML
 * parser. Attribute order is not guaranteed, so accept both input orders and
 * the meta-tag forms as well.
 */
export function parsePage(html: string): { csrf: string; tokens?: number } {
  const patterns = [
    /<input\b[^>]*\bname\s*=\s*["']csrf_token["'][^>]*\bvalue\s*=\s*["']([^"']*)["']/i,
    /<input\b[^>]*\bvalue\s*=\s*["']([^"']*)["'][^>]*\bname\s*=\s*["']csrf_token["']/i,
    /<meta\b[^>]*\bname\s*=\s*["']csrf-token["'][^>]*\bcontent\s*=\s*["']([^"']+)["']/i,
    /<meta\b[^>]*\bcontent\s*=\s*["']([^"']+)["'][^>]*\bname\s*=\s*["']csrf-token["']/i,
  ];
  let csrf = '';
  for (const pattern of patterns) {
    const value = pattern.exec(html)?.[1];
    if (value) {
      csrf = decodeEntities(value);
      break;
    }
  }
  const balance = /\bid\s*=\s*["']tokens-display["'][^>]*>\s*([^<]*?)\s*</i.exec(html)?.[1]?.replaceAll(',', '');
  const tokens = balance && /^\d+$/.test(balance) ? tokenBalance(Number(balance)) : undefined;
  return { csrf, ...(tokens === undefined ? {} : { tokens }) };
}

/**
 * Lean client for the check-in/game website. No HTML parser, no cookie-jar library, one plain
 * header object per request: the point is to keep CPU per request tiny (Workers Free: 10 ms/invocation).
 */
export class Game {
  constructor(
    readonly state: GameState,
    private readonly fetcher: Fetcher,
    private readonly base: string,
    private readonly signal?: AbortSignal,
  ) {}

  static async open(fetcher: Fetcher, url: string, base: string, signal?: AbortSignal, now = Date.now()): Promise<Game> {
    const game = new Game({ csrf: '', cookies: {}, openedAt: now }, fetcher, base, signal);
    // Follow a small number of redirects manually so cookies set on each hop
    // are kept. The engine's REOPEN_COST covers three page requests.
    let current = url;
    for (let hop = 0; hop < 3; hop++) {
      const response = await game.#send(current, undefined, true);
      if (response.status >= 300 && response.status < 400) {
        const location = response.headers.get('location');
        if (!location) break;
        current = new URL(location, current).href;
        continue;
      }
      if (!response.ok) throw game.#error({}, response.status, 'Check-in website rejected the request');
      const page = parsePage(await response.text());
      if (!page.csrf) throw new NcellError('Check-in page did not provide a CSRF token', 'INVALID_RESPONSE');
      game.state.csrf = page.csrf;
      game.state.tokens = page.tokens;
      return game;
    }
    throw new NcellError('Check-in page redirected too many times', 'INVALID_RESPONSE');
  }

  #error(data: Json, status: number, fallback?: string): NcellError {
    return new NcellError(message(data, fallback), 'GAME_ERROR', status, data);
  }

  async #send(url: string, form?: Record<string, string>, userAgent = false): Promise<Response> {
    const headers: Record<string, string> = {};
    let cookie = '';
    for (const name in this.state.cookies) cookie += `${cookie ? '; ' : ''}${name}=${this.state.cookies[name]}`;
    if (cookie) headers.cookie = cookie;
    if (userAgent) headers['user-agent'] = 'wv';
    const init: RequestInit = { headers, redirect: 'manual', ...(this.signal ? { signal: this.signal } : {}) };
    if (form) {
      init.method = 'POST';
      headers['content-type'] = 'application/x-www-form-urlencoded;charset=UTF-8';
      let body = '';
      for (const key in form) body += `${body ? '&' : ''}${key}=${encodeURIComponent(form[key] as string)}`;
      init.body = body;
    }
    let response: Response;
    try {
      response = await this.fetcher(url, init);
    } catch (cause) {
      // A dispatched POST may already have changed the server-side balance.
      if (form) this.state.tokens = undefined;
      throw new NcellError('Game request could not be completed', 'NETWORK_ERROR', undefined, { cause: String(cause) });
    }
    for (const line of response.headers.getSetCookie()) {
      const semi = line.indexOf(';');
      const pair = semi === -1 ? line : line.slice(0, semi);
      const eq = pair.indexOf('=');
      if (eq <= 0) continue;
      const name = pair.slice(0, eq).trim();
      if (/;\s*max-age\s*=\s*0\b/i.test(line)) delete this.state.cookies[name];
      else this.state.cookies[name] = pair.slice(eq + 1).trim();
    }
    return response;
  }

  async #decode(response: Response, kind: Kind): Promise<Json> {
    let data: unknown;
    try {
      data = await response.json();
    } catch {
      this.state.tokens = undefined; // the server may have spent tokens even if we cannot read the answer
      if (!response.ok) throw this.#error({}, response.status, 'Game website rejected the request');
      throw new NcellError('Ncell returned an invalid game response', 'INVALID_RESPONSE', response.status);
    }
    if (!isObj(data)) {
      this.state.tokens = undefined;
      throw new NcellError('Ncell returned an invalid game response', 'INVALID_RESPONSE', response.status);
    }
    const success =
      kind === 'standard'
        ? data.success === true
        : kind === 'math'
          ? data.success !== false && data.error == null
          : typeof data.value === 'string' &&
            (tokenBalance(data.new_token_balance) !== undefined || tokenBalance(data.points_remaining) !== undefined) &&
            typeof data.new_week_points === 'number' &&
            data.error == null &&
            data.success !== false;
    if (!response.ok || !success) throw this.#error(data, response.status);
    return data;
  }

  #csrf(): string {
    if (!this.state.csrf) throw new NcellError('Check-in page did not provide a CSRF token');
    return this.state.csrf;
  }

  status = async (): Promise<Json> =>
    this.#decode(await this.#send(`${this.base}/api/challenge_status.php`, undefined, true), 'standard');

  async ranks(): Promise<Json> {
    const response = await this.#send(`${this.base}/ranks.php`, undefined, true);
    if (!response.ok) throw this.#error({}, response.status, 'Leaderboard request failed');
    const html = await response.text();
    return { leaderboard: true, bytes: html.length, ...parseRanks(html) };
  }

  async #claim(path: string, activityId?: number): Promise<Json> {
    const form: Record<string, string> = { csrf_token: this.#csrf() };
    if (activityId !== undefined) form.activity_id = String(activityId);
    return this.#decode(await this.#send(`${this.base}${path}`, form, true), 'standard');
  }

  async checkIn(): Promise<Json> {
    let data: Json;
    try {
      data = await this.#claim('/api/checkin.php');
    } catch (error) {
      if (!(error instanceof NcellError) || !isObj(error.response) || !alreadyCheckedIn(error.response)) throw error;
      return error.response;
    }
    if (!alreadyCheckedIn(data)) this.state.tokens = isObj(data.data) ? tokenBalance(data.data.game_tokens) : undefined;
    return data;
  }

  /** One task claim. "Already claimed" counts as fine; any other rejection is reported, not thrown. */
  async claim(id: number): Promise<{ id: number; ok: boolean; already: boolean; response: Json }> {
    let response: Json;
    let rejected = false;
    try {
      response = await this.#claim('/api/record_activity.php', id);
    } catch (error) {
      if (!(error instanceof NcellError) || error.code !== 'GAME_ERROR' || !isObj(error.response)) throw error;
      response = error.response;
      rejected = true;
    }
    const already = alreadyClaimed(response);
    if (!already) this.state.tokens = tokenBalance(response.new_token_balance);
    return { id, ok: already || (!rejected && response.success === true), already, response };
  }

  /** The tasks that are completed but not yet rewarded (for `claim-task all`). */
  static claimable(status: Json): number[] {
    if (!Array.isArray(status.challenges) || !status.challenges.every(isObj)) {
      throw new NcellError('Ncell returned invalid game tasks', 'INVALID_RESPONSE');
    }
    return status.challenges
      .filter((task) => (task.completed === true || task.completed === 1) && (task.rewarded === false || task.rewarded === 0))
      .map((task) => {
        const id = typeof task.id === 'number' ? task.id : typeof task.id === 'string' && /^\d+$/.test(task.id) ? Number(task.id) : NaN;
        if (!Number.isSafeInteger(id) || id <= 0) throw new NcellError('Ncell returned an invalid task ID', 'INVALID_RESPONSE');
        return id;
      });
  }

  async reward(kind: 'spin' | 'scratch'): Promise<Json> {
    const path = kind === 'spin' ? '/fetchSpinReward.php' : '/fetchScratchReward.php';
    const data = await this.#decode(await this.#send(`${this.base}${path}`, { csrf_token: this.#csrf() }), 'reward');
    this.state.tokens =
      kind === 'spin'
        ? (tokenBalance(data.new_token_balance) ?? tokenBalance(data.points_remaining))
        : (tokenBalance(data.points_remaining) ?? tokenBalance(data.new_token_balance));
    return data;
  }

  async math(action: 'start_game' | 'get_question' | 'submit_answer', answer?: string): Promise<Json> {
    const form: Record<string, string> = { action, csrf_token: this.#csrf() };
    if (answer !== undefined) form.answer = answer;
    return this.#decode(await this.#send(`${this.base}/math_challenge_api.php`, form), 'math');
  }

  /** The SDK charges the fixed entry fee locally after a successful start. */
  chargeEntryFee(): void {
    if (this.state.tokens !== undefined) this.state.tokens = Math.max(0, this.state.tokens - GAME_COST);
  }
}
