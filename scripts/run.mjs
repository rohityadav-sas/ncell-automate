import { api, ask, loadConfig, main, printRun, waitForRun } from './lib.mjs';

await main(async () => {
  const config = loadConfig();

  if (!process.argv.includes('--yes')) {
    const answer = await ask(
      'Run the full daily script now? It may spend game tokens. [y/N] ',
    );
    if (!/^y(es)?$/i.test(answer)) {
      console.log('Cancelled.');
      return;
    }
  }

  const previous = await api(config, 'GET', '/last');
  const previousFinishedAt = previous?.finishedAt ?? 0;
  await api(config, 'POST', '/run');
  console.log('Run started. Waiting for it to finish...\n');
  const last = await waitForRun(config, previousFinishedAt);
  printRun(last);
  if (!last.ok) process.exitCode = 1;
});
