import { Accounts, type Fetcher, type Session, type SessionIO } from '../src/account';
import { runSlice, type Cursor, type Outcome, type RunMeta, type Services, type Store } from '../src/engine';
import { parseScript } from '../src/script';
import { API, GAME, MockNcell } from './mock-ncell';

/** Simulated process death: the operation never completes, like a killed invocation. */
const hang = () => new Promise<never>(() => {});

export interface Crash {
  op: number;
  when: 'before' | 'after';
}

export class World {
  data = new Map<string, unknown>();
  clock = 1_000_000;
  ops = 0; // counts fetches + store writes (the points where a kill matters)
  crash: Crash | undefined;
  crashed = false;
  onCrash: () => void = () => {};
  mock = new MockNcell();
  slices = 0;
  crashedSlices = 0;
  maxUsed = 0;
  planRetryDelayMs = 5_000;
  planRetryWindowMs = 60 * 60_000;
  maxPlanWaitMs = 2 * 60 * 60_000;

  private async gate<T>(run: () => Promise<T> | T): Promise<T> {
    const index = this.ops++;
    if (this.crash && this.crash.op === index) {
      if (this.crash.when === 'before') {
        this.crashed = true;
        this.onCrash();
        return hang();
      }
      await run();
      this.crashed = true;
      this.onCrash();
      return hang();
    }
    return run();
  }

  store: Store = {
    get: async <T>(key: string) => {
      const value = this.data.get(key);
      return value === undefined ? undefined : (structuredClone(value) as T);
    },
    put: (key, value) => this.gate(async () => void this.data.set(key, structuredClone(value))),
    delete: (key) => this.gate(async () => void this.data.delete(key)),
  };

  io: SessionIO = {
    load: async () => this.store.get<Session>('session'),
    save: (session) => this.store.put('session', session),
  };

  login() {
    this.data.set('session', {
      deviceId: 'device0',
      account: { msisdn: '9800000000', accessToken: this.mock.accessToken, refreshToken: this.mock.refreshToken, authenticatedAt: 'x' },
    } satisfies Session);
  }

  startRun(script: string, maxReq = 32) {
    const meta: RunMeta = { dateKey: '2026-12-05', trigger: 'manual', startedAt: this.clock, cmds: parseScript(script), log: [], warnings: [], maxReq };
    this.data.set('run', meta);
    this.data.set('cursor', { pc: 0, done: 0, results: [] } satisfies Cursor);
    this.data.delete('game');
  }

  services(max: number, stopOnError = true): Services {
    const counter = { used: 0, max };
    const fetcher: Fetcher = (url, init) => {
      counter.used++;
      return this.gate(() => this.mock.fetch(url, init));
    };
    return {
      store: this.store,
      accounts: new Accounts(fetcher, this.io, API, GAME),
      fetcher,
      counter,
      gameBase: GAME,
      now: () => this.clock,
      stopOnError,
      planRetryDelayMs: this.planRetryDelayMs,
      planRetryWindowMs: this.planRetryWindowMs,
      maxPlanWaitMs: this.maxPlanWaitMs,
    };
  }

  /** Runs slices until the run is done, like the alarm chain does. Crashed slices are simply retried. */
  async runAll(max = 32, stopOnError = true): Promise<Extract<Outcome, { status: 'done' }>> {
    for (let i = 0; i < 400; i++) {
      const sv = this.services(max, stopOnError);
      const died = new Promise<'crashed'>((resolve) => (this.onCrash = () => resolve('crashed')));
      this.slices++;
      const outcome = await Promise.race([runSlice(sv), died]);
      if (outcome === 'crashed') {
        this.crashedSlices++;
        this.crash = undefined; // one crash per scenario; the "retry" runs normally
        continue;
      }
      this.maxUsed = Math.max(this.maxUsed, sv.counter.used);
      if (outcome.status === 'done') return outcome;
      if (outcome.status === 'wait') this.clock = Math.max(this.clock, outcome.at);
    }
    throw new Error('run did not finish');
  }

  meta = () => this.data.get('run') as RunMeta;
}
