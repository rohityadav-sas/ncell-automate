// CPU cost of a full 20-question math game (41 requests) with mocked network, per run.
import { Game } from '../src/game';
import { solveMath } from '../src/math';

async function game() {
  let q = 0;
  let calls = 0;
  const fetcher = async (_url: string, init?: RequestInit) => {
    calls++;
    const body = String(init?.body ?? '');
    if (body.includes('start_game')) return Response.json({ success: true });
    if (body.includes('get_question')) {
      q++;
      return Response.json({ success: true, question: `${q}+${q}`, options: [2 * q, 2 * q + 1, 2 * q - 1], level: q });
    }
    return Response.json({ result: q >= 20 ? 'win' : 'correct' });
  };
  const g = new Game({ csrf: 'c', cookies: { PHPSESSID: 'a' }, tokens: 500, openedAt: Date.now() }, fetcher, 'https://x.example/base');
  const t = process.cpuUsage();
  await g.math('start_game');
  for (;;) {
    const question = await g.math('get_question');
    const r = await g.math('submit_answer', solveMath(question));
    if (r.result === 'win') break;
  }
  const c = process.cpuUsage(t);
  return { calls, ms: (c.user + c.system) / 1000 };
}
const runs = [];
for (let i = 0; i < 6; i++) runs.push(await game());
console.log(runs.map((r, i) => `run${i + 1}: ${r.calls} req, ${r.ms.toFixed(1)} ms`).join('\n'));
