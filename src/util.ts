export type Json = Record<string, unknown>;

export class NcellError extends Error {
  constructor(
    message: string,
    readonly code = 'ERROR',
    readonly status?: number,
    readonly response?: Json,
  ) {
    super(message);
    this.name = 'NcellError';
  }
}

export const isObj = (value: unknown): value is Json =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

export const invalidResponse = () => new NcellError('Ncell returned an invalid response', 'INVALID_RESPONSE');

export function text(value: unknown): string {
  if (typeof value !== 'string' || value.trim() === '') throw invalidResponse();
  return value;
}

export function normalizeNumber(input: string): string {
  const number = input.startsWith('+977') ? input.slice(4) : input;
  if (!/^9\d{9}$/.test(number)) {
    throw new NcellError('Use a 10-digit Nepal mobile number, optionally prefixed with +977', 'INVALID_INPUT');
  }
  return number;
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Nepal Standard Time is UTC+05:45 all year (no daylight saving): 00:00 NPT = 18:15 UTC. */
export const NPT_OFFSET_MS = (5 * 60 + 45) * 60_000;
export const DAY_MS = 86_400_000;

/** The next 00:00:00.000 in Nepal strictly after `now`, as a UTC timestamp. */
export function nextMidnightNpt(now: number): number {
  const npt = new Date(now + NPT_OFFSET_MS);
  const target = Date.UTC(npt.getUTCFullYear(), npt.getUTCMonth(), npt.getUTCDate()) - NPT_OFFSET_MS;
  return target <= now ? target + DAY_MS : target;
}

export const nptDateKey = (timestamp: number): string =>
  new Date(timestamp + NPT_OFFSET_MS).toISOString().slice(0, 10);

/** Human-readable NPT timestamp, e.g. "06/12/2026 00:00:00 NPT". */
export function formatNpt(timestamp: number): string {
  const d = new Date(timestamp + NPT_OFFSET_MS);
  const pad = (value: number) => String(value).padStart(2, '0');
  return `${pad(d.getUTCDate())}/${pad(d.getUTCMonth() + 1)}/${d.getUTCFullYear()} ${pad(d.getUTCHours())}:${pad(
    d.getUTCMinutes(),
  )}:${pad(d.getUTCSeconds())} NPT`;
}

/** Compact run duration, e.g. "42s", "2m 14s", "1h 3m". */
export function formatDuration(ms: number): string {
  const total = Math.max(0, Math.round(ms / 1000));
  const hours = Math.floor(total / 3_600);
  const minutes = Math.floor((total % 3_600) / 60);
  const seconds = total % 60;
  if (hours > 0) return `${hours}h ${minutes}m`;
  if (minutes > 0) return `${minutes}m ${seconds}s`;
  return `${seconds}s`;
}
