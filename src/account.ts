import { NcellError, invalidResponse, isObj, normalizeNumber, text, type Json } from './util';

export const DEFAULT_API = 'https://sca.ncell.com.np/adl/et/telco/selfcare/ncell/api';
export const DEFAULT_GAME = 'https://sajeeb.com.np/ncellapp/checkin';
/** Ncell's default "data plans" catalog, used by `plans subscribe` when no category is given. */
export const DEFAULT_PLAN_CATEGORY = 66;

export interface Account {
  msisdn: string;
  accessToken: string;
  refreshToken?: string;
  authenticatedAt: string;
  tokenSavedAt?: string;
  accessTokenExpiresAt?: string;
}

export interface Session {
  deviceId: string;
  pendingMsisdn?: string;
  account?: Account;
}

/** Every outgoing request goes through here so the engine can count them (50 per invocation on Free). */
export type Fetcher = (url: string, init?: RequestInit) => Promise<Response>;

export interface SessionIO {
  load(): Promise<Session | undefined>;
  save(session: Session): Promise<void>;
}

function requestHeader(msisdn: string, action: string): Json {
  return {
    requestId: crypto.randomUUID(),
    timestamp: new Date().toISOString(),
    channel: 'sca',
    deviceType: 'android',
    clientip: 'N/A',
    action,
    msisdn,
    location: 'N/A',
    primaryMsisdn: msisdn,
    languageCode: '1',
  };
}

function tokens(response: Json): { accessToken: string; refreshToken?: string; accessTokenExpiresAt?: string } {
  const body = response.validateOTPResponse ?? response.userAuthResponse;
  if (!isObj(body)) throw invalidResponse();
  const result: ReturnType<typeof tokens> = { accessToken: text(body.accessToken) };
  if (typeof body.refreshToken === 'string' && body.refreshToken !== '') result.refreshToken = body.refreshToken;
  const expiry = body.expiresIn;
  if (typeof expiry === 'string' && /^\d{4}-\d{2}-\d{2}T[\d:.]+(?:Z|[+-]\d{2}:\d{2})?$/.test(expiry)) {
    if (!Number.isNaN(Date.parse(expiry))) result.accessTokenExpiresAt = expiry;
  } else if ((typeof expiry === 'number' || typeof expiry === 'string') && /^\d+$/.test(String(expiry))) {
    const end = Date.now() + Number(expiry) * 1000;
    if (Number.isSafeInteger(end) && end <= 8_640_000_000_000_000) result.accessTokenExpiresAt = new Date(end).toISOString();
  }
  return result;
}

/** Ncell self-care API: OTP login, token refresh, and the encrypted game URL. One account only. */
export class Accounts {
  constructor(
    private readonly fetcher: Fetcher,
    private readonly io: SessionIO,
    private readonly apiBase = DEFAULT_API,
    private readonly gameBase = DEFAULT_GAME,
    private readonly signal?: AbortSignal,
  ) {}

  async #post(path: string, body: Json, token?: string, acceptBillingSuccess = false): Promise<Json> {
    const headers: Record<string, string> = { 'content-type': 'application/json' };
    if (token !== undefined) headers.authorization = `Bearer ${token}`;
    let response: Response;
    try {
      response = await this.fetcher(`${this.apiBase}${path}`, {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
        redirect: 'manual',
        ...(this.signal ? { signal: this.signal } : {}),
      });
    } catch (cause) {
      throw new NcellError('Network request to Ncell failed', 'NETWORK', undefined, { cause: String(cause) });
    }
    let value: unknown;
    try {
      value = await response.json();
    } catch {
      throw invalidResponse();
    }
    if (!isObj(value)) throw invalidResponse();
    const header = isObj(value.responseHeader) ? value.responseHeader : {};
    const success = header.responseCode === '200' || header.responseCode === 200;
    // Billing replies often carry responseCode "00" and BIL1000 instead of 200.
    const billingSuccess = acceptBillingSuccess && header.responseDescDisplay === 'BIL1000';
    if (!response.ok || (!success && !billingSuccess)) {
      const detail =
        typeof header.responseDescDisplay === 'string' && /^[A-Z]{2,8}\d{4}$/.test(header.responseDescDisplay)
          ? header.responseDescDisplay
          : undefined;
      const raw = detail ?? String(header.responseCode ?? 'unknown');
      const code = /^[A-Za-z0-9]{1,32}$/.test(raw) ? raw : 'unknown';
      throw new NcellError(`Ncell rejected the request (HTTP ${response.status}, code ${code})`, code, response.status, value);
    }
    return value;
  }

  async requestOtp(input: string): Promise<{ otpRequested: true; msisdn: string }> {
    const msisdn = normalizeNumber(input);
    const session = (await this.io.load()) ?? { deviceId: '' };
    if (session.deviceId === '') {
      session.deviceId = [...crypto.getRandomValues(new Uint8Array(8))].map((b) => b.toString(16).padStart(2, '0')).join('');
    }
    session.pendingMsisdn = msisdn;
    await this.io.save(session); // persist the binding before the SMS request
    await this.#post('/v1.0/user/otp/generate', {
      generateOTPRequest: { msisdn, deviceId: session.deviceId, action: 'LOGIN' },
      requestHeader: requestHeader(msisdn, 'LOGIN'),
    });
    return { otpRequested: true, msisdn };
  }

  async verifyOtp(input: string, otp: string): Promise<{ loggedIn: true; msisdn: string }> {
    const msisdn = normalizeNumber(input);
    if (!/^\d{4,8}$/.test(otp)) throw new NcellError('OTP must contain 4 to 8 digits', 'INVALID_INPUT');
    const session = await this.io.load();
    if (session === undefined || session.pendingMsisdn !== msisdn || session.deviceId === '') {
      throw new NcellError('No pending OTP for this number; request an OTP first', 'NO_PENDING_LOGIN');
    }
    const fresh = tokens(
      await this.#post('/v1.0/user/otp/validate', {
        validateOTPRequest: { msisdn, deviceId: session.deviceId, otpDetail: { action: 'LOGIN', otp } },
        requestHeader: requestHeader(msisdn, 'LOGIN'),
      }),
    );
    const now = new Date().toISOString();
    session.account = { msisdn, ...fresh, authenticatedAt: now, tokenSavedAt: now };
    delete session.pendingMsisdn;
    await this.io.save(session);
    return { loggedIn: true, msisdn };
  }

  async #rotate(session: Session): Promise<void> {
    const account = session.account;
    if (account === undefined) throw new NcellError('No saved account. Log in first', 'NOT_LOGGED_IN');
    if (!account.refreshToken) throw new NcellError('No refresh token saved. Log in again', 'NOT_LOGGED_IN');
    const fresh = tokens(
      await this.#post('/v1.0/user/refresh/token', {
        refreshTokenRequest: { refreshToken: account.refreshToken },
        requestHeader: { ...requestHeader(account.msisdn, 'LOGOUT_ACTION'), deviceId: session.deviceId },
      }),
    );
    account.accessToken = fresh.accessToken;
    if (fresh.refreshToken !== undefined) account.refreshToken = fresh.refreshToken;
    account.tokenSavedAt = new Date().toISOString();
    if (fresh.accessTokenExpiresAt === undefined) delete account.accessTokenExpiresAt;
    else account.accessTokenExpiresAt = fresh.accessTokenExpiresAt;
    await this.io.save(session); // the refresh token rotates: persist before anything else uses it
  }

  /** Authenticated POST with one reactive refresh when the access token is stale. */
  async #authenticatedPost(
    session: Session,
    path: string,
    body: Json,
    acceptBillingSuccess = false,
  ): Promise<Json> {
    const account = session.account;
    if (account === undefined) throw new NcellError('No saved account. Log in first', 'NOT_LOGGED_IN');
    try {
      return await this.#post(path, body, account.accessToken, acceptBillingSuccess);
    } catch (error) {
      if (!(error instanceof NcellError) || error.status !== 401) throw error;
      await this.#rotate(session);
      const refreshed = session.account;
      if (refreshed === undefined) throw error;
      return this.#post(path, body, refreshed.accessToken, acceptBillingSuccess);
    }
  }

  /** Resolve a category ID to the catalog endpoint Ncell uses for it. */
  async #planCatalog(session: Session, category: number): Promise<'data' | 'voice' | 'sms'> {
    const account = session.account;
    if (account === undefined) throw new NcellError('No saved account. Log in first', 'NOT_LOGGED_IN');
    if (category === DEFAULT_PLAN_CATEGORY) return 'data';
    const response = await this.#authenticatedPost(session, '/v1.0/product-catalog/tags', {
      requestHeader: requestHeader(account.msisdn, 'N/A'),
    });
    const tags = Array.isArray(response.tags) ? response.tags : [];
    const tag = tags.find((item) => isObj(item) && item.id === category);
    if (!isObj(tag) || !Array.isArray(tag.categories)) {
      throw new NcellError(`Unknown plan category ${category}`, 'INVALID_INPUT');
    }
    const names = tag.categories.filter(isObj).map((item) => item.name);
    if (names.includes('GSM_DATA')) return 'data';
    if (names.includes('GSM_VOICE')) return 'voice';
    if (names.includes('GSM_SMS')) return 'sms';
    throw new NcellError(`Category ${category} is not a data, voice, or SMS plan category`, 'INVALID_INPUT');
  }

  /**
   * Buy a plan from the catalog. Ncell answers a duplicate purchase with PSU2003;
   * that counts as success so a crash after the POST cannot buy the same plan twice.
   */
  async subscribe(
    planId: string,
    category = DEFAULT_PLAN_CATEGORY,
  ): Promise<{
    plan: { id: string; name: string; price: string; subscriptionCode: string };
    already: boolean;
  }> {
    if (!/^\d+$/.test(planId) || Number(planId) <= 0) {
      throw new NcellError('Plan ID must be a positive integer', 'INVALID_INPUT');
    }
    if (!Number.isSafeInteger(category) || category < 0) {
      throw new NcellError('Category must be a nonnegative integer', 'INVALID_INPUT');
    }
    const session = await this.io.load();
    const account = session?.account;
    if (session === undefined || account === undefined) {
      throw new NcellError('No saved account. Log in first', 'NOT_LOGGED_IN');
    }
    const catalog = await this.#planCatalog(session, category);
    const response = await this.#authenticatedPost(session, `/v1.0/product/${catalog}-plans`, {
      msisdn: account.msisdn,
      languageCode: '1',
      tagId: category,
      sortby: { name: 'price', isDescending: false },
      requestHeader: requestHeader(account.msisdn, 'SHOP'),
    });
    const packages = response.availablePackages;
    if (!Array.isArray(packages)) throw invalidResponse();
    const plan = packages.find((item) => isObj(item) && String(item.id) === planId);
    if (!isObj(plan)) {
      throw new NcellError(`Plan ${planId} was not found in category ${category}`, 'PLAN_NOT_FOUND');
    }
    const tech = isObj(plan.techInfo) ? plan.techInfo : {};
    const price = isObj(plan.productOfferingPrice) ? plan.productOfferingPrice.price : undefined;
    if (typeof price !== 'string') throw invalidResponse();
    const info = {
      id: String(plan.id),
      name: text(plan.ncellName),
      price,
      subscriptionCode: text(tech.subscriptionCode),
    };
    try {
      const response = await this.#authenticatedPost(
        session,
        '/v1.0/billingmgt/product/subscribe',
        {
          productSubscriptionSummaryRequest: {
            deviceId: session.deviceId,
            msisdn: account.msisdn,
            subscriptionCode: info.subscriptionCode,
            productName: info.name,
            productPrice: info.price,
            ncellProductName: info.name,
            medium: 'APP',
            linkId: '00000000000000000',
            termCode: 0,
            useCoupon: false,
            deeplinkClickId: '',
          },
          requestHeader: {
            ...requestHeader(account.msisdn, 'SUBSCRIBE'),
            deviceId: session.deviceId,
            appVersion: '8.2.1.0',
          },
        },
        true,
      );
      const header = isObj(response.responseHeader) ? response.responseHeader : {};
      const result = isObj(response.productSubscriptionSummaryResponse)
        ? response.productSubscriptionSummaryResponse
        : {};
      if (
        header.responseDescDisplay !== 'BIL1000' &&
        String(result.status).toLowerCase() !== 'success'
      ) {
        const raw = header.responseDescDisplay;
        const code =
          typeof raw === 'string' && /^[A-Z]{2,8}\d{4}$/.test(raw) ? raw : 'SUBSCRIPTION_FAILED';
        throw new NcellError(`Ncell did not confirm the subscription (${code})`, code, undefined, response);
      }
    } catch (error) {
      if (error instanceof NcellError && error.code === 'PSU2003') return { plan: info, already: true };
      throw error;
    }
    return { plan: info, already: false };
  }

  /** The game site URL carrying the encrypted MSISDN. Refreshes the access token once if it expired. */
  async gameUrl(): Promise<string> {
    const attempt = async (): Promise<string> => {
      const session = await this.io.load();
      const account = session?.account;
      if (session === undefined || account === undefined) {
        throw new NcellError('No saved account. Log in first', 'NOT_LOGGED_IN');
      }
      const response = await this.#post(
        '/v1.0/utilitymgt/third-party-encryption',
        {
          thirdPartyClientRequest: { clientId: '47c0b8f2-1766-c12a-5c88-519e40af83b4' },
          requestHeader: { msisdn: account.msisdn },
        },
        account.accessToken,
      );
      const encrypted = text((isObj(response.encryptionResponse) ? response.encryptionResponse : {}).msisdn);
      if (!/^[A-Za-z0-9%._~-]+$/.test(encrypted)) throw invalidResponse();
      return `${this.gameBase}/index.php?MSISDN=${encrypted}`;
    };
    try {
      return await attempt();
    } catch (error) {
      // Any 401 from the encryption endpoint means the access token is stale.
      // LGN2001 and LGN2004 are both seen in practice; refresh once and retry.
      if (!(error instanceof NcellError) || error.status !== 401) throw error;
      const session = await this.io.load();
      if (session === undefined) throw error;
      await this.#rotate(session);
      return attempt();
    }
  }

  async status(): Promise<{ account?: string; authenticatedAt?: string; tokenSavedAt?: string; accessTokenExpiresAt?: string }> {
    const account = (await this.io.load())?.account;
    if (account === undefined) return {};
    return {
      account: account.msisdn,
      authenticatedAt: account.authenticatedAt,
      ...(account.tokenSavedAt ? { tokenSavedAt: account.tokenSavedAt } : {}),
      ...(account.accessTokenExpiresAt ? { accessTokenExpiresAt: account.accessTokenExpiresAt } : {}),
    };
  }
}
