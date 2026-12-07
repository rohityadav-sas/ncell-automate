/** In-memory fake of the Ncell account API and the game website, with counters for assertions. */

export const API = 'https://api.mock.test/api';
export const GAME = 'https://game.mock.test/ncellapp/checkin';

const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });
const ok = (extra: Record<string, unknown> = {}) => ({ responseHeader: { responseCode: '200' }, ...extra });

export class MockNcell {
  constructor(
    readonly apiBase = API,
    readonly gameBase = GAME,
  ) {}

  /** When the first check-in request arrived (ms since epoch), for timing assertions. */
  checkinAt: number | undefined;
  // account side
  otp = '123456';
  accessToken = 'at0';
  refreshToken = 'rt0';
  generation = 0;
  accessExpired = false;
  // game side
  csrf = 'CSRF-TOKEN-1';
  tokens = 600;
  /** Authenticated weekly leaderboard returned by `game ranks`. */
  ranksHtml = `<html><body>
    <div class="last-week-card"><div class="rank-hero-purple">#4,321</div></div>
    <span class="text-white font-semibold text-sm">Your Performance</span>
    <div class="text-5xl font-900 text-yellow-400 rank-hero leading-none">#1,234</div>
    <div class="text-xl font-800 text-white leading-none">4,560</div>
    <div class="text-xl font-800 text-emerald-400 leading-none">0</div>
    <p class="uppercase">Weekly Prize Pool</p>
    <div>1 - 10</div><div>50GB</div>
    <div>11 - 60</div><div>10GB</div>
    <div>61 - 160</div><div>5GB</div>
    <div>161 - 410</div><div>1GB</div>
    <div>411 - 910</div><div>500MB</div>
    <div>911 - 3410</div><div>100MB</div>
  </body></html>`;
  checkedIn = false;
  claimed = new Set<number>();
  mathActive = false;
  mathSolved = 0;
  mathQuestionsPerGame = 20;
  mathForceLoss = false;
  current: { a: number; b: number } | undefined;
  subscribed = new Set<string>();
  /** Number of initial catalog lookups that omit plan 1225 (simulates the 24h window). */
  planLookupFailures = 0;
  /** If set, the catalog succeeds but the purchase fails with this Ncell code. */
  planErrorCode: string | undefined;
  planErrorStatus = 400;
  planErrorOnce = false;
  planLookupCount = 0;
  counts = { requests: 0, checkin: 0, claim: 0, spin: 0, scratch: 0, mathStart: 0, mathQuestion: 0, mathSubmit: 0, refresh: 0, pages: 0, subscribe: 0 };

  async fetch(url: string, init: RequestInit = {}): Promise<Response> {
    this.counts.requests++;
    const method = init.method ?? 'GET';
    const u = new URL(url);
    if (url.startsWith(this.apiBase)) return this.account(u.pathname.slice(new URL(this.apiBase).pathname.length), init);
    if (url.startsWith(this.gameBase)) return this.game(u, method, init);
    return new Response('not found', { status: 404 });
  }

  private account(path: string, init: RequestInit): Response {
    const body = JSON.parse(String(init.body ?? '{}'));
    const auth = new Headers(init.headers).get('authorization');
    if (path === '/v1.0/user/otp/generate') return json(ok());
    if (path === '/v1.0/user/otp/validate') {
      if (body.validateOTPRequest?.otpDetail?.otp !== this.otp) return json({ responseHeader: { responseCode: '400', responseDescDisplay: 'OTP1001' } }, 400);
      return json(ok({ validateOTPResponse: { accessToken: this.accessToken, refreshToken: this.refreshToken, expiresIn: 3600 } }));
    }
    if (path === '/v1.0/user/refresh/token') {
      this.counts.refresh++;
      if (body.refreshTokenRequest?.refreshToken !== this.refreshToken) return json({ responseHeader: { responseCode: '401', responseDescDisplay: 'LGN2002' } }, 401);
      this.generation++;
      this.accessToken = `at${this.generation}`;
      this.refreshToken = `rt${this.generation}`;
      this.accessExpired = false;
      return json(ok({ userAuthResponse: { accessToken: this.accessToken, refreshToken: this.refreshToken, expiresIn: 3600 } }));
    }
    if (path === '/v1.0/utilitymgt/third-party-encryption') {
      if (this.accessExpired || auth !== `Bearer ${this.accessToken}`) return json({ responseHeader: { responseCode: '401', responseDescDisplay: 'LGN2001' } }, 401);
      return json(ok({ encryptionResponse: { msisdn: 'ENCRYPTED-MSISDN' } }));
    }
    if (path === '/v1.0/product/data-plans') {
      if (this.accessExpired || auth !== `Bearer ${this.accessToken}`) return json({ responseHeader: { responseCode: '401', responseDescDisplay: 'LGN2004' } }, 401);
      this.planLookupCount++;
      if (this.planLookupFailures > 0) {
        this.planLookupFailures--;
        return json(ok({ availablePackages: [] }));
      }
      return json(
        ok({
          availablePackages: [
            {
              id: '1225',
              ncellName: 'Daily Data',
              productOfferingPrice: { price: '99.00' },
              techInfo: { subscriptionCode: 'SUB1225' },
            },
          ],
        }),
      );
    }
    if (path === '/v1.0/billingmgt/product/subscribe') {
      if (this.accessExpired || auth !== `Bearer ${this.accessToken}`) return json({ responseHeader: { responseCode: '401', responseDescDisplay: 'LGN2004' } }, 401);
      this.counts.subscribe++;
      if (this.planErrorCode !== undefined) {
        const code = this.planErrorCode;
        const status = this.planErrorStatus;
        if (this.planErrorOnce) this.planErrorCode = undefined;
        return json(
          {
            responseHeader: {
              responseCode: status === 200 ? '200' : '400',
              responseDescDisplay: code,
            },
            productSubscriptionSummaryResponse: { status: 'failed' },
          },
          status,
        );
      }
      const code = body.productSubscriptionSummaryRequest?.subscriptionCode;
      if (this.subscribed.has(code)) return json({ responseHeader: { responseCode: '400', responseDescDisplay: 'PSU2003' } }, 400);
      this.subscribed.add(code);
      return json({
        responseHeader: { responseCode: '00', responseDescDisplay: 'BIL1000' },
        productSubscriptionSummaryResponse: { status: 'success' },
      });
    }
    return json({ responseHeader: { responseCode: '404' } }, 404);
  }

  private game(u: URL, method: string, init: RequestInit): Response {
    const path = u.pathname.slice(new URL(this.gameBase).pathname.length);
    const cookie = new Headers(init.headers).get('cookie') ?? '';
    if (path === '/index.php') {
      this.counts.pages++;
      if (u.searchParams.get('MSISDN') !== 'ENCRYPTED-MSISDN') return new Response('forbidden', { status: 403 });
      return new Response(
        `<html><body><form><input type="hidden" name="csrf_token" value="${this.csrf}"></form><span id="tokens-display">${this.tokens}</span></body></html>`,
        { headers: { 'content-type': 'text/html', 'set-cookie': 'PHPSESSID=sess-1; path=/; HttpOnly' } },
      );
    }
    if (path === '/ranks.php') return new Response(this.ranksHtml, { headers: { 'content-type': 'text/html' } });
    if (!cookie.includes('PHPSESSID=sess-1')) return json({ success: false, error: 'No session' }, 403);
    if (path === '/api/challenge_status.php') {
      return json({ success: true, challenges: Array.from({ length: 8 }, (_, i) => ({ id: i + 1, completed: 1, rewarded: this.claimed.has(i + 1) ? 1 : 0 })) });
    }
    if (method !== 'POST') return json({ success: false, error: 'method' }, 405);
    const form = new URLSearchParams(String(init.body ?? ''));
    if (form.get('csrf_token') !== this.csrf) return json({ success: false, error: 'Invalid CSRF token' }, 403);

    switch (path) {
      case '/api/checkin.php':
        this.counts.checkin++;
        this.checkinAt ??= Date.now();
        if (this.checkedIn) return json({ success: false, message: 'Already checked in today' });
        this.checkedIn = true;
        this.tokens += 50;
        return json({ success: true, message: 'Checked in!', data: { game_tokens: this.tokens } });
      case '/api/record_activity.php': {
        this.counts.claim++;
        const id = Number(form.get('activity_id'));
        if (!(id >= 1 && id <= 30)) return json({ success: false, error: 'Unknown task' });
        if (this.claimed.has(id)) return json({ success: false, error: 'Task already completed today' });
        this.claimed.add(id);
        this.tokens += 20;
        return json({ success: true, new_token_balance: this.tokens });
      }
      case '/fetchSpinReward.php':
      case '/fetchScratchReward.php': {
        const spin = path === '/fetchSpinReward.php';
        if (this.tokens < 25) return json({ success: false, error: 'insufficient tokens' });
        this.tokens -= 25;
        if (spin) this.counts.spin++;
        else this.counts.scratch++;
        return json(
          spin
            ? { value: '50', new_token_balance: this.tokens, new_week_points: 5 }
            : { value: '10', points_remaining: this.tokens, new_week_points: 2 },
        );
      }
      case '/math_challenge_api.php':
        return this.math(form);
    }
    return json({ success: false, error: 'unknown endpoint' }, 404);
  }

  private math(form: URLSearchParams): Response {
    switch (form.get('action')) {
      case 'start_game':
        if (this.tokens < 25) return json({ success: false, error: 'insufficient tokens' });
        this.tokens -= 25;
        this.counts.mathStart++;
        this.mathActive = true;
        this.mathSolved = 0;
        this.current = undefined;
        return json({ success: true, bg_reward: 1 });
      case 'get_question': {
        this.counts.mathQuestion++;
        if (!this.mathActive) return json({ success: false, error: 'No active game' });
        this.current ??= { a: 10 + this.mathSolved, b: 3 + this.mathSolved };
        const sum = this.current.a + this.current.b;
        return json({ success: true, level: this.mathSolved + 1, question: `${this.current.a}+${this.current.b}`, options: [sum - 1, sum, sum + 2] });
      }
      case 'submit_answer': {
        this.counts.mathSubmit++;
        if (!this.mathActive || !this.current) return json({ success: false, error: 'No active question' });
        const correct = String(this.current.a + this.current.b) === form.get('answer') && !this.mathForceLoss;
        this.current = undefined;
        if (!correct) {
          this.mathActive = false;
          return json({ success: true, result: 'game_over' });
        }
        this.mathSolved++;
        if (this.mathSolved >= this.mathQuestionsPerGame) {
          this.mathActive = false;
          return json({ success: true, result: 'win' });
        }
        return json({ success: true, result: 'correct' });
      }
    }
    return json({ success: false, error: 'bad action' });
  }
}
