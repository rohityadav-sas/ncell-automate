import {
  api,
  ask,
  loadConfig,
  main,
  printStatus,
  runSafeCheck,
  saveConfig,
  waitForAuth,
} from './lib.mjs';

function argument(name) {
  const prefix = `--${name}=`;
  const value = process.argv.find((part) => part.startsWith(prefix));
  return value?.slice(prefix.length);
}

await main(async () => {
  const config = loadConfig();
  await waitForAuth(config);

  const current = await api(config, 'GET', '/status');
  const forced = argument('number') !== undefined || argument('otp') !== undefined;
  if (current.account?.account && !forced) {
    console.log(`Already logged in as ${current.account.account}.`);
    printStatus(current);
    console.log('\nRun `npm run login -- --number=98XXXXXXXX` to log in again.');
    return;
  }

  let number = argument('number') ?? config.number;
  if (!number) number = await ask('Ncell number (98XXXXXXXX): ');
  number = number.replace(/\s+/g, '');

  const sent = await api(config, 'POST', '/login', { number });
  console.log(`OTP sent to ${sent.msisdn ?? number}.`);

  let otp = argument('otp');
  if (!otp) otp = await ask('OTP from SMS: ');
  await api(config, 'POST', '/verify', { number, otp });
  console.log('Logged in. The next midnight alarm is armed.');

  config.number = number;
  saveConfig(config);

  if (!process.argv.includes('--no-smoke')) {
    console.log('');
    await runSafeCheck(config);
  }

  console.log('');
  printStatus(await api(config, 'GET', '/status'));
});
