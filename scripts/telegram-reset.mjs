import { api, loadConfig, main } from './lib.mjs';

await main(async () => {
  const config = loadConfig();
  await api(config, 'POST', '/telegram/reset');
  const code = config.telegram?.pairCode;
  console.log('Telegram pairing cleared.');
  console.log(
    code
      ? `Send /pair ${code} from the new chat, or rerun \`npm run telegram:setup\` for a fresh link.`
      : 'Rerun `npm run telegram:setup` to get a pairing link.',
  );
});
