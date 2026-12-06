import { DEFAULT_PLAN_CATEGORY } from './account';
import { NcellError } from './util';

export type Cmd =
  | { op: 'checkin' | 'status' | 'ranks'; line: number; text: string }
  | { op: 'claim'; ids: number[] | 'all'; line: number; text: string }
  | { op: 'spin' | 'scratch' | 'math'; count: number | 'all'; delay: number; line: number; text: string }
  | { op: 'subscribe'; plan: string; category: number; line: number; text: string };

const SUPPORTED = 'Only `game ...` and `plans subscribe ...` commands are supported here';

function parseCount(value: string): number | 'all' {
  if (value === 'all') return 'all';
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(Number(value)) || Number(value) < 1) {
    throw new NcellError('Count must be a positive integer or all', 'INVALID_INPUT');
  }
  return Number(value);
}

/** Seconds, with an optional s/m/h suffix: 1.5, 2s, 3m, 1h (same rules as `ncell --delay`). */
function parseDelay(value: string): number {
  const match = /^(\d+(?:\.\d*)?|\.\d+)([smh]?)$/.exec(value);
  if (!match) throw new NcellError('Delay must be a nonnegative duration: 1.5, 1.5s, 2m, or 1.5h', 'INVALID_INPUT');
  const seconds = Number(match[1]) * ({ s: 1, m: 60, h: 3600 }[match[2] || 's'] ?? 1);
  if (!Number.isFinite(seconds) || seconds > 6 * 3600) throw new NcellError('Delay is too large (max 6h)', 'INVALID_INPUT');
  return seconds;
}

function parseLine(words: string[], line: number, text: string): Cmd {
  const [group, name, ...rest] = words;
  if (group === 'plans' && name === 'subscribe') {
    let category = DEFAULT_PLAN_CATEGORY;
    const positional: string[] = [];
    for (let i = 0; i < rest.length; i++) {
      const [flag = '', inline] = (rest[i] ?? '').split('=', 2);
      if (flag === '--yes') {
        // Scripts never prompt; accept the CLI's non-interactive flag as a no-op.
        continue;
      }
      if (flag === '--category') {
        const value = inline ?? rest[++i];
        if (value === undefined) throw new NcellError('Missing value for --category', 'INVALID_INPUT');
        if (!/^\d+$/.test(value) || !Number.isSafeInteger(Number(value))) {
          throw new NcellError('Category must be a nonnegative integer', 'INVALID_INPUT');
        }
        category = Number(value);
      } else if (flag.startsWith('--')) {
        throw new NcellError(`Unknown option ${flag}`, 'INVALID_INPUT');
      } else {
        positional.push(rest[i] as string);
      }
    }
    if (positional.length !== 1) {
      throw new NcellError('Usage: plans subscribe <plan-id> [--category <id>]', 'INVALID_INPUT');
    }
    const plan = positional[0] as string;
    if (!/^\d+$/.test(plan) || Number(plan) <= 0) {
      throw new NcellError('Plan ID must be a positive integer', 'INVALID_INPUT');
    }
    return { op: 'subscribe', plan, category, line, text };
  }
  if (group !== 'game' || name === undefined) throw new NcellError(`${SUPPORTED}, got: ${text}`, 'INVALID_INPUT');

  if (name === 'check-in' || name === 'status' || name === 'ranks') {
    if (rest.length) throw new NcellError(`game ${name} takes no arguments`, 'INVALID_INPUT');
    return { op: name === 'check-in' ? 'checkin' : name, line, text };
  }

  if (name === 'claim-task') {
    const ids = rest.flatMap((value) => value.split(',')).filter((value) => value !== '');
    if (ids.length === 0) throw new NcellError('Give task IDs or all', 'INVALID_INPUT');
    if (ids.includes('all')) {
      if (ids.length !== 1) throw new NcellError('Use all alone, without task IDs', 'INVALID_INPUT');
      return { op: 'claim', ids: 'all', line, text };
    }
    for (const id of ids) {
      if (!/^\d+$/.test(id) || !Number.isSafeInteger(Number(id)) || Number(id) < 1) {
        throw new NcellError('Task IDs must be positive integers', 'INVALID_INPUT');
      }
    }
    return { op: 'claim', ids: ids.map(Number), line, text };
  }

  if (name === 'spin' || name === 'scratch' || name === 'math') {
    let count: number | 'all' = 1;
    let delay = 0;
    for (let i = 0; i < rest.length; i++) {
      const [flag = '', inline] = (rest[i] ?? '').split('=', 2);
      if (flag !== '--count' && flag !== '--delay') throw new NcellError(`Unknown option ${flag}`, 'INVALID_INPUT');
      const value = inline ?? rest[++i];
      if (value === undefined) throw new NcellError(`Missing value for ${flag}`, 'INVALID_INPUT');
      if (flag === '--count') count = parseCount(value);
      else delay = parseDelay(value);
    }
    return { op: name, count, delay, line, text };
  }

  throw new NcellError(`Unsupported game command: ${name}`, 'INVALID_INPUT');
}

/** Parses a .ncell script. Validates every line before anything runs. Blank lines and # comments are ignored. */
export function parseScript(source: string): Cmd[] {
  const cmds: Cmd[] = [];
  source.split(/\r?\n/).forEach((raw, index) => {
    const text = raw.replace(/(^|\s)#.*$/, '').trim();
    if (text === '') return;
    const words = text.split(/\s+/);
    if (words[0] === 'ncell') words.shift();
    try {
      cmds.push(parseLine(words, index + 1, text));
    } catch (error) {
      throw new NcellError(`Line ${index + 1}: ${error instanceof Error ? error.message : String(error)}`, 'INVALID_INPUT');
    }
  });
  if (cmds.length === 0) throw new NcellError('Script has no commands', 'INVALID_INPUT');
  if (cmds.length > 200) throw new NcellError('Script has too many commands (max 200)', 'INVALID_INPUT');
  return cmds;
}
