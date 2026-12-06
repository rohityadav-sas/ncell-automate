import assert from 'node:assert/strict';
import { parseScript } from '../src/script';

const cmds = parseScript(`
# comment
ncell game check-in   # trailing comment
game claim-task 1,2, 3
ncell game claim-task all
ncell game spin --count 5
ncell game scratch --count=4 --delay 1.5s
ncell game math --count all --delay 2m
ncell game status
ncell game ranks
ncell plans subscribe 1225 --yes
ncell plans subscribe 1226 --category 50
`);
assert.deepEqual(cmds.map((c) => c.op), ['checkin', 'claim', 'claim', 'spin', 'scratch', 'math', 'status', 'ranks', 'subscribe', 'subscribe']);
assert.deepEqual((cmds[1] as { ids: unknown }).ids, [1, 2, 3]);
assert.equal((cmds[2] as { ids: unknown }).ids, 'all');
assert.deepEqual({ count: (cmds[4] as any).count, delay: (cmds[4] as any).delay }, { count: 4, delay: 1.5 });
assert.deepEqual({ count: (cmds[5] as any).count, delay: (cmds[5] as any).delay }, { count: 'all', delay: 120 });
assert.equal(cmds[0]!.line, 3);
assert.deepEqual({ plan: (cmds[8] as any).plan, category: (cmds[8] as any).category }, { plan: '1225', category: 66 });
assert.deepEqual({ plan: (cmds[9] as any).plan, category: (cmds[9] as any).category }, { plan: '1226', category: 50 });

for (const [bad, pattern] of [
  ['ncell game spinn', /Line 1: Unsupported game command: spinn/],
  ['ncell balance', /Line 1: Only `game/],
  ['ncell game spin --count 0', /Line 1: Count must be/],
  ['ncell game spin --count', /Line 1: Missing value/],
  ['ncell game spin --yes', /Line 1: Unknown option/],
  ['ncell game claim-task all,3', /Use all alone/],
  ['ncell game claim-task 0', /positive integers/],
  ['ncell game math --delay xyz', /Delay must be/],
  ['ncell plans subscribe', /Usage: plans subscribe/],
  ['ncell plans subscribe 1225 --category x', /Category must be/],
  ['ncell plans subscribe 1225 --force', /Unknown option/],
  ['ncell plans subscribe 0', /Plan ID must be/],
  ['ncell plans search 1225', /Only `game/],
  ['\n\n# only comments', /no commands/],
] as const) {
  assert.throws(() => parseScript(bad), pattern, bad);
}
console.log('script ok');
