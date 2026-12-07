import type { Entry } from './engine';
import { DAY_MS, formatDuration, formatNpt, isObj } from './util';

export interface StatusLike {
  account?: { account?: string; authenticatedAt?: string };
  target: number | null;
  targetIso?: string | null;
  alarm?: number | null;
  alarmIso?: string | null;
  lastAttemptDate?: string | null;
  lastSuccessDate?: string | null;
  maxRequestsPerSlice?: number;
  customScript: boolean;
  telegram?: { configured: boolean; paired: boolean };
  planClaim: { planId: string; at: number } | null;
  gameRank?: {
    rank: number;
    points?: number;
    prize?: string;
    prizeMb?: number;
    outsidePrizes?: boolean;
  } | null;
  run?: {
    dateKey: string;
    trigger: string;
    step: number;
    of: number;
    warnings: string[];
    planWait?: { plan: string; until: number; lastClaimAt: number } | null;
    retry?: {
      plan: string;
      attempts: number;
      firstAt: number;
      lastAt: number;
      nextAt: number;
      lastError?: string;
      lastCode?: string;
    } | null;
  } | null;
  last: {
    ok: boolean;
    trigger: string;
    dateKey: string;
    ms: number;
    done: number;
    total: number;
    error?: string;
    failed?: { line: number; cmd: string; error?: string } | null;
    warnings: string[];
  } | null;
}

/** 9812345678 -> 98******78 */
export function maskNumber(value: string): string {
  if (value.length <= 4) return value;
  return `${value.slice(0, 2)}${'*'.repeat(value.length - 4)}${value.slice(-2)}`;
}

/** One readable line from the engine's structured `info` payload. */
export function describeInfo(info: unknown): string {
  if (typeof info === 'string') return info;
  if (!isObj(info)) return '';
  const parts: string[] = [];
  if (typeof info.message === 'string' && info.message !== '') parts.push(info.message);
  if (isObj(info.plan) && typeof info.plan.name === 'string') {
    const price = typeof info.plan.price === 'string' ? ` (Rs ${info.plan.price})` : '';
    parts.push(`${info.plan.name}${price}`);
  }
  if (info.skipped === true) parts.push(`skipped: ${String(info.reason ?? 'already claimed')}`);
  if (info.already === true) parts.push('already active');
  if (typeof info.attempts === 'number' && info.attempts > 0) parts.push(`retries: ${info.attempts}`);
  if (typeof info.nextClaimAt === 'number') parts.push(`next claim: ${formatNpt(info.nextClaimAt)}`);
  for (const key of ['tokens', 'claimed', 'failed', 'games', 'tasks', 'rank', 'points', 'prize', 'stop']) {
    if (info[key] !== undefined) parts.push(`${key}: ${String(info[key])}`);
  }
  if (Array.isArray(info.results)) {
    const wins = info.results.filter((result) => result === 'win').length;
    parts.push(`results: ${wins} win / ${info.results.length}`);
  }
  let text = parts.join(', ');
  if (text === '') {
    try {
      text = JSON.stringify(info);
    } catch {
      return '';
    }
  }
  return text.length > 250 ? `${text.slice(0, 247)}...` : text;
}

export function formatStep(entry: Entry, index: number, total: number): string {
  const icon = entry.ok ? '✅' : '❌';
  const detail = entry.error ? entry.error : describeInfo(entry.info);
  return `${icon} Step ${index}/${total}: ${entry.cmd}${detail ? ` — ${detail}` : ''}`;
}

export function formatRunSummary(
  run: { trigger: string; startedAt: number; cmds: unknown[]; log: Entry[]; warnings: string[] },
  outcome: { ok: boolean; error?: string },
  smoke = false,
): string {
  const seconds = Math.max(0, (Date.now() - run.startedAt) / 1000).toFixed(1);
  const done = run.log.filter((entry) => entry.ok).length;
  const lines = [
    outcome.ok
      ? `✅ Run complete — ${done}/${run.cmds.length} steps in ${seconds}s`
      : `❌ Run FAILED — ${done}/${run.cmds.length} steps in ${seconds}s`,
    `Trigger: ${run.trigger}`,
  ];
  if (outcome.error) lines.push(`Error: ${outcome.error}`);
  for (const warning of run.warnings) lines.push(`Warning: ${warning}`);
  if (smoke) lines.push('🧪 Safe check complete; daily script restored.');
  return lines.join('\n');
}

export function formatStatus(status: StatusLike): string {
  const account = status.account?.account;
  const claim = status.planClaim;
  const lines = [
    `Account: ${account ? maskNumber(account) : 'not logged in'}`,
    `Script: ${status.customScript ? 'custom' : 'default'}`,
    '',
    `Next script start: ${status.target ? formatNpt(status.target) : 'not armed'}`,
    `Free 100MB claimed: ${claim ? formatNpt(claim.at) : 'not yet'}`,
    `Next claim window: ${claim ? formatNpt(claim.at + DAY_MS) : 'not yet'}`,
    '',
    formatLastRun(status.last),
    formatRank(status.gameRank ?? null),
  ];
  if (status.run) lines.push(`Running: step ${status.run.step}/${status.run.of}`);
  return lines.join('\n');
}

function formatLastRun(last: StatusLike['last']): string {
  if (last === null) return 'Last run: never';
  const steps = `${last.done}/${last.total} steps`;
  const suffix = last.trigger === 'manual' ? ' (safe check)' : '';
  if (last.ok) return `Last run: ok — ${steps} in ${formatDuration(last.ms)}${suffix}`;
  const failed = last.failed;
  const detail = failed
    ? `, line ${failed.line}: ${(failed.error ?? failed.cmd).slice(0, 120)}`
    : last.error
      ? `, ${last.error.slice(0, 120)}`
      : '';
  return `Last run: failed — ${steps}${detail}${suffix}`;
}

function formatRank(rank: StatusLike['gameRank']): string {
  if (rank === undefined || rank === null) return 'Weekly rank: not collected yet';
  if (rank.prize !== undefined) return `Weekly rank: #${rank.rank} — ${rank.prize}`;
  if (rank.outsidePrizes === true) return `Weekly rank: #${rank.rank} — outside prize bands`;
  return `Weekly rank: #${rank.rank}`;
}
