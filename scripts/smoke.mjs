import { loadConfig, main, runSafeCheck } from './lib.mjs';

await main(async () => {
  await runSafeCheck(loadConfig());
});
