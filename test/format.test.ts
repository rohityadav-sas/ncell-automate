import assert from 'node:assert/strict';
import { formatStatus, type StatusLike } from '../src/format';
import { formatDuration } from '../src/util';

const target = Date.UTC(2027, 0, 15, 18, 15, 0); // 16/01/2027 00:00:00 NPT
const claimAt = Date.UTC(2027, 0, 14, 18, 25, 1); // 15/01/2027 00:10:01 NPT

const base: StatusLike = {
  account: { account: '9812345678' },
  target,
  customScript: false,
  planClaim: { planId: '1225', at: claimAt },
  gameRank: { rank: 1234, points: 4560, prize: '100MB', prizeMb: 100 },
  run: null,
  last: {
    ok: true,
    trigger: 'alarm',
    dateKey: '2027-01-15',
    ms: 134_000,
    done: 13,
    total: 13,
    warnings: [],
  },
};

assert.equal(
  formatStatus(base),
  [
    'Account: 98******78',
    'Script: default',
    '',
    'Next script start: 16/01/2027 00:00:00 NPT',
    'Free 100MB claimed: 15/01/2027 00:10:01 NPT',
    'Next claim window: 16/01/2027 00:10:01 NPT',
    '',
    'Last run: ok — 13/13 steps in 2m 14s',
    'Weekly rank: #1234 — 100MB',
  ].join('\n'),
);

assert.equal(
  formatStatus({
    ...base,
    gameRank: { rank: 4000, points: 12, outsidePrizes: true },
    last: {
      ok: false,
      trigger: 'alarm',
      dateKey: '2027-01-14',
      ms: 61_000,
      done: 8,
      total: 13,
      failed: { line: 9, cmd: 'ncell game math', error: 'low_balance' },
      warnings: [],
    },
  }),
  [
    'Account: 98******78',
    'Script: default',
    '',
    'Next script start: 16/01/2027 00:00:00 NPT',
    'Free 100MB claimed: 15/01/2027 00:10:01 NPT',
    'Next claim window: 16/01/2027 00:10:01 NPT',
    '',
    'Last run: failed — 8/13 steps, line 9: low_balance',
    'Weekly rank: #4000 — outside prize bands',
  ].join('\n'),
);

assert.equal(
  formatStatus({
    account: {},
    target: null,
    customScript: true,
    planClaim: null,
    gameRank: null,
    run: null,
    last: null,
  }),
  [
    'Account: not logged in',
    'Script: custom',
    '',
    'Next script start: not armed',
    'Free 100MB claimed: not yet',
    'Next claim window: not yet',
    '',
    'Last run: never',
    'Weekly rank: not collected yet',
  ].join('\n'),
);

assert.match(
  formatStatus({
    ...base,
    run: { dateKey: '2027-01-15', trigger: 'alarm', step: 3, of: 13, warnings: [] },
  }),
  /Weekly rank: #1234 — 100MB\nRunning: step 3\/13$/,
);

assert.match(
  formatStatus({
    ...base,
    last: {
      ok: true,
      trigger: 'manual',
      dateKey: '2027-01-15',
      ms: 7_000,
      done: 2,
      total: 2,
      warnings: [],
    },
  }),
  /Last run: ok — 2\/2 steps in 7s \(safe check\)/,
);

assert.equal(
  formatStatus({
    ...base,
    gameRank: { rank: 77 },
    last: {
      ok: false,
      trigger: 'cron',
      dateKey: '2027-01-14',
      ms: 5_000,
      done: 0,
      total: 13,
      error: 'Run abandoned after 6 hours',
      warnings: [],
    },
  }),
  [
    'Account: 98******78',
    'Script: default',
    '',
    'Next script start: 16/01/2027 00:00:00 NPT',
    'Free 100MB claimed: 15/01/2027 00:10:01 NPT',
    'Next claim window: 16/01/2027 00:10:01 NPT',
    '',
    'Last run: failed — 0/13 steps, Run abandoned after 6 hours',
    'Weekly rank: #77',
  ].join('\n'),
);

assert.equal(formatDuration(0), '0s');
assert.equal(formatDuration(42_000), '42s');
assert.equal(formatDuration(134_000), '2m 14s');
assert.equal(formatDuration(3_780_000), '1h 3m');
assert.equal(formatDuration(-1), '0s');

console.log('format ok');
