import { api, loadConfig, main } from './lib.mjs';

await main(async () => {
  const config = loadConfig();
  await api(config, 'POST', '/telegram/reset');
  console.log('Telegram pairing cleared.');
  console.log('Rerun `npm run setup` (or `npm run telegram:setup`) and open the new pairing link.');
});
