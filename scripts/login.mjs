import {
  api,
  ask,
  loadConfig,
  main,
  printStatus,
  runSafeCheck,
  waitForAuth,
} from './lib.mjs';

function argument(name) {
  const prefix = `--${name}=`;
  const value = process.argv.find((part) => part.startsWith(prefix));
  return value?.slice(prefix.length);
}

const mask = (value) => `${value.slice(0, 2)}${'*'.repeat(value.length - 4)}${value.slice(-2)}`;

await main(async () => {
  const config = loadConfig();
  await waitForAuth(config);

  const current = await api(config, 'GET', '/status');
  const forced = process.argv.includes('--force') || argument('otp') !== undefined;
  if (current.account?.account && !forced) {
    console.log(`Already logged in as ${mask(current.account.account)}.`);
    printStatus(current);
    console.log('\nUse `npm run login -- --force` to request a new OTP.');
    return;
  }

  const sent = await api(config, 'POST', '/login');
  console.log(`OTP sent to ${mask(sent.msisdn)}.`);

  let otp = argument('otp');
  if (!otp) otp = await ask('OTP from SMS: ');
  await api(config, 'POST', '/verify', { otp });
  console.log(`Logged in as ${mask(sent.msisdn)}. The next midnight alarm is armed.`);

  if (!process.argv.includes('--no-smoke')) {
    console.log('');
    await runSafeCheck(config);
  }

  console.log('');
  printStatus(await api(config, 'GET', '/status'));
});
