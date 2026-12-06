import { api, loadConfig, main, printStatus } from './lib.mjs';

await main(async () => {
  const config = loadConfig();
  const status = await api(config, 'GET', '/status');
  printStatus(status);
});
