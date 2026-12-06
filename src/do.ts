import type { Scheduler } from './scheduler';

/** One Durable Object instance holds the Ncell account, script and schedule. */
export const getScheduler = (env: Env) =>
  env.SCHEDULER.get(env.SCHEDULER.idFromName('main'), { locationHint: 'apac' });
