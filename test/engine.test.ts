import assert from 'node:assert/strict';
import { DAY_MS } from '../src/util';
import { World } from './harness';

const DEFAULT_SCRIPT = `
ncell game check-in
ncell game claim-task 1,2,3,4,5,6,7,8
ncell game spin --count 5
ncell game claim-task 22
ncell game scratch --count 4
ncell game claim-task 23
ncell game math --count 1
ncell game claim-task 26
ncell game claim-task 18
ncell game math --count 4
ncell game claim-task 24
ncell game spin --count all
ncell game status
ncell game ranks
`;

// 1) Full default script, no crash: everything runs, nothing is exceeded.
{
  const w = new World();
  w.login();
  w.startRun(DEFAULT_SCRIPT);
  const out = await w.runAll(32);
  assert.equal(out.ok, true, JSON.stringify(w.meta().log.filter((e) => !e.ok)));
  assert.equal(w.mock.counts.mathStart, 5);
  assert.equal(w.mock.counts.scratch, 4);
  assert.ok(w.mock.tokens < 25, `spin all should leave < 25 tokens, has ${w.mock.tokens}`);
  assert.ok(w.mock.counts.spin >= 5);
  assert.ok(w.maxUsed <= 32, `slice used ${w.maxUsed} requests`);
  assert.equal(w.meta().log.length, 14);
  console.log(`default script ok: ${w.slices} slices, ${w.mock.counts.requests} requests, max ${w.maxUsed}/slice, tokens left ${w.mock.tokens}`);
}

// 2) Tiny budget forces math games to span many slices.
{
  const w = new World();
  w.login();
  w.startRun('ncell game math --count 2\nncell game spin --count 3', 10);
  const out = await w.runAll(10);
  assert.equal(out.ok, true);
  assert.equal(w.mock.counts.mathStart, 2);
  assert.equal(w.mock.counts.mathSubmit, 40);
  assert.equal(w.mock.counts.spin, 3);
  assert.ok(w.maxUsed <= 10, `slice used ${w.maxUsed}`);
  console.log(`small budget ok: ${w.slices} slices, max ${w.maxUsed}/slice`);
}

// 3) Crash fuzz: kill the process at EVERY fetch / storage write, before and after it happens.
//    Invariant: paid actions are at-most-once, and the run still finishes.
{
  const PAID = `
ncell game check-in
ncell game claim-task 1,2,3
ncell game spin --count 5
ncell game scratch --count 4
ncell game math --count 2
ncell game claim-task all
ncell game status
`;
  const baseline = new World();
  baseline.login();
  baseline.startRun(PAID);
  await baseline.runAll(14);
  const total = baseline.ops;
  assert.deepEqual(
    [baseline.mock.counts.spin, baseline.mock.counts.scratch, baseline.mock.counts.mathStart],
    [5, 4, 2],
  );

  let scenarios = 0;
  let lostActions = 0;
  for (let op = 0; op < total; op++) {
    for (const when of ['before', 'after'] as const) {
      const w = new World();
      w.login();
      w.startRun(PAID);
      w.crash = { op, when };
      const out = await w.runAll(14);
      scenarios++;
      const c = w.mock.counts;
      assert.ok(c.spin <= 5 && c.scratch <= 4 && c.mathStart <= 2, `op ${op} ${when}: double spend ${JSON.stringify(c)}`);
      assert.ok(c.spin >= 4 && c.scratch >= 3 && c.mathStart >= 1, `op ${op} ${when}: lost too much ${JSON.stringify(c)}`);
      assert.equal(w.crashedSlices, 1, `op ${op} ${when}: crash did not trigger`);
      assert.ok(out.status === 'done', `op ${op} ${when}: did not finish`);
      lostActions += 5 - c.spin + (4 - c.scratch) + (2 - c.mathStart);
    }
  }
  console.log(`crash fuzz ok: ${scenarios} scenarios over ${total} operations, never double-spent (${lostActions} in-flight actions skipped in total)`);
}

// 4) A lost math game stops the run (like the CLI); STOP_ON_ERROR=false continues.
{
  const w = new World();
  w.login();
  w.mock.mathForceLoss = true;
  w.startRun('ncell game math\nncell game spin --count 2');
  const out = await w.runAll(32, true);
  assert.equal(out.ok, false);
  assert.match(out.error ?? '', /Math game lost/);
  assert.equal(w.mock.counts.spin, 0);

  const w2 = new World();
  w2.login();
  w2.mock.mathForceLoss = true;
  w2.startRun('ncell game math\nncell game spin --count 2');
  const out2 = await w2.runAll(32, false);
  assert.equal(out2.ok, false);
  assert.equal(w2.mock.counts.spin, 2);
  console.log('math loss handling ok');
}

// 5) Expired access token: refreshed once, new tokens persisted, run succeeds.
{
  const w = new World();
  w.login();
  w.mock.accessExpired = true;
  w.startRun('ncell game check-in\nncell game spin --count 1');
  const out = await w.runAll(32);
  assert.equal(out.ok, true);
  assert.equal(w.mock.counts.refresh, 1);
  const session = w.data.get('session') as { account: { accessToken: string; refreshToken: string } };
  assert.equal(session.account.accessToken, w.mock.accessToken);
  assert.equal(session.account.refreshToken, 'rt1');
  console.log('token refresh ok');
}

// 6) --delay becomes a wait outcome, then continues.
{
  const w = new World();
  w.login();
  w.startRun('ncell game spin --count 3 --delay 5s');
  const before = w.clock;
  const out = await w.runAll(32);
  assert.equal(out.ok, true);
  assert.equal(w.mock.counts.spin, 3);
  assert.ok(w.clock - before >= 10_000, 'two 5s delays should have passed');
  console.log('delay ok');
}

// 7) Idempotent re-run: everything already done today is reported as success.
{
  const w = new World();
  w.login();
  w.startRun('ncell game check-in\nncell game claim-task 1,2');
  assert.equal((await w.runAll()).ok, true);
  w.startRun('ncell game check-in\nncell game claim-task 1,2');
  assert.equal((await w.runAll()).ok, true);
  console.log('idempotent re-run ok');
}

// 8) Plan purchase: catalog lookup, BIL1000 success, refresh on an expired token.
{
  const w = new World();
  w.login();
  w.mock.accessExpired = true;
  w.startRun('ncell plans subscribe 1225\nncell game status');
  const out = await w.runAll(32);
  assert.equal(out.ok, true, JSON.stringify(w.meta().log.filter((e) => !e.ok)));
  assert.equal(w.mock.counts.subscribe, 1);
  assert.equal(w.mock.counts.refresh, 1);
  assert.equal(w.meta().log.length, 2);
  console.log('plan subscribe ok');
}

// 9) Same-day rerun skips the claim; PSU2003 is success; other failures do not block games.
{
  const w = new World();
  w.login();
  w.startRun('ncell plans subscribe 1225');
  assert.equal((await w.runAll(32)).ok, true);
  assert.equal(w.mock.counts.subscribe, 1);
  w.startRun('ncell plans subscribe 1225');
  assert.equal((await w.runAll(32)).ok, true);
  assert.equal(w.mock.counts.subscribe, 1, 'same-day rerun made no purchase request');
  assert.equal((w.meta().log[0]?.info as { skipped: boolean }).skipped, true);

  const w2 = new World();
  w2.login();
  w2.mock.subscribed.add('SUB1225');
  w2.startRun('ncell plans subscribe 1225\nncell game spin --count 1');
  const out2 = await w2.runAll(32);
  assert.equal(out2.ok, true);
  assert.equal(w2.mock.counts.subscribe, 1);
  assert.equal((w2.meta().log[0]?.info as { already: boolean }).already, true);
  assert.equal(w2.mock.counts.spin, 1);

  const w3 = new World();
  w3.login();
  w3.mock.planErrorCode = 'PSU2005';
  w3.startRun('ncell plans subscribe 1225\nncell game spin --count 1');
  const out3 = await w3.runAll(32);
  assert.equal(out3.ok, false);
  assert.match(w3.meta().log[0]?.error ?? '', /PSU2005/);
  assert.equal(w3.mock.counts.spin, 1, 'game still ran after the purchase failed');
  console.log('plan failure handling ok');
}

// 10) Plan unavailable for two attempts: retry only that line, then continue.
{
  const w = new World();
  w.login();
  w.planRetryDelayMs = 1_000;
  w.planRetryWindowMs = 60_000;
  w.mock.planLookupFailures = 2;
  w.startRun('ncell plans subscribe 1225\nncell game status');
  const out = await w.runAll(32);
  assert.equal(out.ok, true, JSON.stringify(w.meta().log.filter((e) => !e.ok)));
  assert.equal(w.mock.planLookupCount, 3);
  assert.equal(w.mock.counts.subscribe, 1);
  assert.equal(w.meta().log.length, 2);
  const info = w.meta().log[0]?.info as { attempts: number; plan: { id: string } };
  assert.equal(info.attempts, 2);
  assert.equal(info.plan.id, '1225');
  const claim = w.data.get('planClaim') as { planId: string };
  assert.equal(claim.planId, '1225');
  console.log('plan retry ok');
}

// 11) A known 24-hour window is waited out without sending any request.
{
  const w = new World();
  w.login();
  w.clock = Date.UTC(2026, 11, 6, 18, 15, 0); // 07/12/2026 00:00 NPT
  const claimAt = w.clock - DAY_MS + 10_000;
  w.data.set('planClaim', { planId: '1225', at: claimAt, subscriptionCode: 'SUB1225' });
  w.startRun('ncell plans subscribe 1225\nncell game status');
  const out = await w.runAll(32);
  assert.equal(out.ok, true, JSON.stringify(w.meta().log.filter((e) => !e.ok)));
  assert.equal(w.mock.planLookupCount, 1, 'no catalog request while waiting');
  assert.ok(w.clock >= claimAt + DAY_MS);
  assert.equal(w.meta().log.length, 2);
  assert.equal((w.meta().log[0]?.info as { attempts: number }).attempts, 0);
  console.log('plan 24h wait ok');
}

// 12) A manual rerun on the same NPT day skips the claim immediately.
{
  const w = new World();
  w.login();
  w.clock = Date.UTC(2026, 11, 6, 18, 15, 0);
  w.data.set('planClaim', { planId: '1225', at: w.clock - 60_000, subscriptionCode: 'SUB1225' });
  w.startRun('ncell plans subscribe 1225\nncell game status');
  const out = await w.runAll(32);
  assert.equal(out.ok, true);
  assert.equal(w.mock.planLookupCount, 0);
  assert.equal((w.meta().log[0]?.info as { skipped: boolean }).skipped, true);
  console.log('plan same-day skip ok');
}

// 13) Retry window exhaustion logs a clear failure and still runs the games.
{
  const w = new World();
  w.login();
  w.planRetryDelayMs = 1_000;
  w.planRetryWindowMs = 3_000;
  w.mock.planLookupFailures = 1_000;
  w.startRun('ncell plans subscribe 1225\nncell game status');
  const out = await w.runAll(32);
  assert.equal(out.ok, false);
  assert.equal(w.mock.planLookupCount, 4);
  assert.equal(w.mock.counts.subscribe, 0);
  assert.match(w.meta().log[0]?.error ?? '', /after 4 attempts/);
  assert.equal(w.meta().log.length, 2);
  assert.ok(w.meta().warnings.some((warning) => warning.includes('not claimable after 4 attempts')));
  console.log('plan retry cap ok');
}

// 14) An HTTP-200 reply that is not a real success (BIL2006) is rejected and retried.
{
  const w = new World();
  w.login();
  w.planRetryDelayMs = 1_000;
  w.planRetryWindowMs = 60_000;
  w.mock.planErrorCode = 'BIL2006';
  w.mock.planErrorStatus = 200;
  w.mock.planErrorOnce = true;
  w.startRun('ncell plans subscribe 1225');
  const out = await w.runAll(32);
  assert.equal(out.ok, true, JSON.stringify(w.meta().log));
  assert.equal(w.mock.counts.subscribe, 2);
  assert.equal((w.meta().log[0]?.info as { attempts: number }).attempts, 1);
  assert.equal((w.data.get('planClaim') as { planId: string }).planId, '1225');
  console.log('plan billing validation ok');
}

// 15) Crash fuzz: kill every fetch/store write during a retrying claim. The retry state
//     must survive, finish the run, and never create a second subscription.
{
  const SCRIPT = 'ncell plans subscribe 1225\nncell game status';
  const baseline = new World();
  baseline.login();
  baseline.planRetryDelayMs = 1_000;
  baseline.mock.planLookupFailures = 2;
  baseline.startRun(SCRIPT);
  assert.equal((await baseline.runAll(32)).ok, true);
  const total = baseline.ops;

  let scenarios = 0;
  for (let op = 0; op < total; op++) {
    for (const when of ['before', 'after'] as const) {
      const w = new World();
      w.login();
      w.planRetryDelayMs = 1_000;
      w.mock.planLookupFailures = 2;
      w.startRun(SCRIPT);
      w.crash = { op, when };
      const out = await w.runAll(32);
      scenarios++;
      assert.equal(w.crashedSlices, 1, `op ${op} ${when}: crash did not trigger`);
      assert.equal(out.status, 'done', `op ${op} ${when}: did not finish`);
      assert.equal(w.mock.subscribed.size, 1, `op ${op} ${when}: subscription lost or duplicated`);
    }
  }
  console.log(`plan retry crash fuzz ok: ${scenarios} scenarios over ${total} operations`);
}
// 16) Weekly ranks are persisted for /status, and a changed leaderboard never fails the run.
{
  const w = new World();
  w.login();
  w.startRun('ncell game ranks');
  assert.equal((await w.runAll(32)).ok, true);
  assert.deepEqual(w.data.get('gameRank'), {
    rank: 1234,
    points: 4560,
    prize: '100MB',
    prizeMb: 100,
    at: w.clock,
  });

  const outside = new World();
  outside.login();
  outside.mock.ranksHtml = outside.mock.ranksHtml.replace('#1,234', '#4,000');
  outside.startRun('ncell game ranks');
  assert.equal((await outside.runAll(32)).ok, true);
  assert.equal((outside.data.get('gameRank') as { outsidePrizes: boolean }).outsidePrizes, true);

  const broken = new World();
  broken.login();
  broken.mock.ranksHtml = '<html><h1>Login required</h1></html>';
  broken.startRun('ncell game ranks');
  assert.equal((await broken.runAll(32)).ok, true, 'rank parsing is best effort');
  assert.equal(broken.data.get('gameRank'), undefined);
  console.log('game rank persistence ok');
}
console.log('engine ok');
