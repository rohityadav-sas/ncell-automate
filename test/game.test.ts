import assert from 'node:assert/strict';
import { Game, parsePage, parseRanks } from '../src/game';

const page = (input: string, tokens = '<div id="tokens-display">1,234</div>') =>
  `<html><body>${input}${tokens}</body></html>`;

// Four common CSRF shapes, plus HTML entities.
assert.deepEqual(parsePage(page('<input type="hidden" name="csrf_token" value="csrf-1">')), {
  csrf: 'csrf-1',
  tokens: 1234,
});
assert.deepEqual(parsePage(page('<input value="csrf-2" name="csrf_token">')), {
  csrf: 'csrf-2',
  tokens: 1234,
});
assert.deepEqual(parsePage(page('<meta name="csrf-token" content="csrf-3">')), {
  csrf: 'csrf-3',
  tokens: 1234,
});
assert.deepEqual(parsePage(page('<meta content="csrf-4" name="csrf-token">')), {
  csrf: 'csrf-4',
  tokens: 1234,
});
assert.deepEqual(parsePage(page('<input name="csrf_token" value="a&amp;b&quot;c">')), {
  csrf: 'a&b"c',
  tokens: 1234,
});
assert.deepEqual(parsePage(page('')), { csrf: '', tokens: 1234 });

// Missing/odd token counter.
assert.deepEqual(parsePage('<html><input name="csrf_token" value="x"></html>'), {
  csrf: 'x',
});
assert.deepEqual(parsePage(page('<input name="csrf_token" value="x">', '<b>no counter</b>')), {
  csrf: 'x',
});

// Redirects are followed manually and cookies from every hop are kept.
const calls: string[] = [];
const fetcher: typeof fetch = async (input, init) => {
  const url = String(input);
  calls.push(url);
  if (url === 'https://game.example/start') {
    return new Response(null, {
      status: 302,
      headers: { location: '/page', 'set-cookie': 'hop=1; Path=/' },
    });
  }
  if (url === 'https://game.example/page') {
    assert.equal(new Headers(init?.headers).get('cookie'), 'hop=1');
    return new Response(
      page('<input name="csrf_token" value="csrf-redirect">', '<span id="tokens-display">500</span>'),
      { headers: { 'set-cookie': 'session=2; Path=/' } },
    );
  }
  throw new Error(`unexpected request: ${url}`);
};

const game = await Game.open(
  fetcher,
  'https://game.example/start',
  'https://game.example',
  undefined,
  1_000,
);
assert.equal(game.state.csrf, 'csrf-redirect');
assert.equal(game.state.tokens, 500);
assert.equal(game.state.cookies.hop, '1');
assert.equal(game.state.cookies.session, '2');
assert.deepEqual(calls, ['https://game.example/start', 'https://game.example/page']);

// A page without a CSRF token fails early with a clear error.
await assert.rejects(
  () =>
    Game.open(
      async () => new Response('<html><body>no token</body></html>'),
      'https://game.example/page',
      'https://game.example',
    ),
  /CSRF token/,
);

// Weekly leaderboard: rank, points and the matching prize band.
const rankPage = (rank: string, points = '4,560', prizeTable = true) => `<html><body>
  <div class="last-week-card"><div class="rank-hero-purple">#9,999</div></div>
  <span>Your Performance</span>
  <div class="text-5xl font-900 text-yellow-400 rank-hero leading-none">${rank}</div>
  <div class="text-xl font-800 text-white leading-none">${points}</div>
  <div class="text-xl font-800 text-emerald-400 leading-none">0</div>
  ${prizeTable ? `<p>Weekly Prize Pool</p>
  <div>1 - 10</div><div>50GB</div>
  <div>11 - 60</div><div>10GB</div>
  <div>61 - 160</div><div>5GB</div>
  <div>161 - 410</div><div>1GB</div>
  <div>411 - 910</div><div>500MB</div>
  <div>911 - 3410</div><div>100MB</div>` : ''}
</body></html>`;
assert.deepEqual(parseRanks(rankPage('#1,234')), {
  rank: 1234,
  points: 4560,
  prize: '100MB',
  prizeMb: 100,
});
assert.deepEqual(parseRanks(rankPage('#1')), {
  rank: 1,
  points: 4560,
  prize: '50GB',
  prizeMb: 51200,
});
assert.deepEqual(parseRanks(rankPage('#4,000')), {
  rank: 4000,
  points: 4560,
  outsidePrizes: true,
});
assert.deepEqual(parseRanks(rankPage('#1,234', '4,560', false)), {
  rank: 1234,
  points: 4560,
});
assert.deepEqual(parseRanks('<html><body><h1>Login required</h1></body></html>'), {});
assert.deepEqual(parseRanks('<html><div class="rank-hero-purple">#7</div></html>'), {});

console.log('game page ok');
