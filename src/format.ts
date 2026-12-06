import type { Entry } from './engine';
import { DAY_MS, formatNpt, isObj } from './util';

export interface StatusLike {
  account?: { account?: string; authenticatedAt?: string };
  target: number | null;
  targetIso: string | null;
  alarm: number | null;
  alarmIso: string | null;
  lastAttemptDate: string | null;
  lastSuccessDate: string | null;
  maxRequestsPerSlice: number;
  customScript: boolean;
  paused?: boolean;
  telegram?: { configured: boolean; paired: boolean };
  planClaim: { planId: string; at: number } | null;
  run: {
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
    error?: string;
    warnings: string[];
  } | null;
}

export interface LastRunLike {
  ok: boolean;
  trigger: string;
  dateKey: string;
  startedAt: number;
  finishedAt: number;
  total?: number;
  error?: string;
  warnings: string[];
  log: Entry[];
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
  for (const key of ['tokens', 'claimed', 'failed', 'games', 'tasks', 'rank', 'points', 'stop']) {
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
  const lines = [
    `📱 Account: ${account ? maskNumber(account) : 'not logged in'}`,
    status.paused
      ? '⏸ Automatic runs: paused (send /resume)'
      : `⏰ Next run: ${status.target ? formatNpt(status.target) : 'not armed'}`,
    `🚨 Alarm: ${status.alarm ? formatNpt(status.alarm) : 'none'}`,
    `📜 Script: ${status.customScript ? 'custom' : 'default'}`,
    `⚙️ Slice budget: ${status.maxRequestsPerSlice} requests`,
    `📅 Last success: ${status.lastSuccessDate ?? 'never'}`,
  ];
  if (status.planClaim) {
    lines.push(
      `🎁 Plan ${status.planClaim.planId}: claimed ${formatNpt(status.planClaim.at)}; next ${formatNpt(
        status.planClaim.at + DAY_MS,
      )}`,
    );
  }
  if (status.run) {
    lines.push(`🏃 Running: ${status.run.trigger}, step ${status.run.step}/${status.run.of}`);
    if (status.run.planWait) {
      lines.push(
        `⏳ Plan ${status.run.planWait.plan}: waiting until ${formatNpt(status.run.planWait.until)}`,
      );
    }
    if (status.run.retry) {
      lines.push(
        `🔁 Plan ${status.run.retry.plan}: retry ${status.run.retry.attempts}, last: ${
          status.run.retry.lastError ?? status.run.retry.lastCode ?? 'unknown'
        }`,
      );
    }
  }
  if (status.last) {
    lines.push(
      `📊 Last run: ${status.last.ok ? 'ok' : 'FAILED'} (${status.last.trigger}, ${Math.round(
        status.last.ms / 1000,
      )}s)`,
    );
    if (status.last.error) lines.push(`   ${status.last.error}`);
  }
  return lines.join('\n');
}

export function formatLast(last: LastRunLike): string {
  const total = last.total ?? last.log.length;
  const seconds = Math.max(0, (last.finishedAt - last.startedAt) / 1000).toFixed(1);
  const lines = [
    `${last.ok ? '✅ Run ok' : '❌ Run FAILED'} — ${last.trigger}, ${seconds}s`,
    `Date: ${last.dateKey}`,
  ];
  if (last.error) lines.push(`Error: ${last.error}`);
  for (const warning of last.warnings) lines.push(`Warning: ${warning}`);
  if (last.log.length > 0) {
    lines.push('');
    for (const [index, entry] of last.log.entries()) lines.push(formatStep(entry, index + 1, total));
  }
  const text = lines.join('\n');
  return text.length > 4000 ? `${text.slice(0, 3997)}...` : text;
}
