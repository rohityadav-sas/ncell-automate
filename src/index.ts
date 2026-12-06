import { getScheduler } from './do';
import { configureTelegram, handleTelegram } from './telegram';
import { NcellError, errorMessage } from './util';

export { Scheduler } from './scheduler';

const json = (body: unknown, status = 200) => Response.json(body, { status });

function authorized(request: Request, env: Env): boolean {
  const token = env.ADMIN_TOKEN;
  if (typeof token !== 'string' || token.length < 16) return false; // refuse weak or missing tokens
  const given = new TextEncoder().encode(request.headers.get('authorization') ?? '');
  const expected = new TextEncoder().encode(`Bearer ${token}`);
  return given.byteLength === expected.byteLength && crypto.subtle.timingSafeEqual(given, expected);
}

async function body(request: Request): Promise<Record<string, unknown>> {
  try {
    const value = await request.json();
    return typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const { pathname } = new URL(request.url);
    if (request.method === 'GET' && pathname === '/health') return json({ ok: true });
    if (request.method === 'POST' && pathname === '/telegram') return handleTelegram(request, env, ctx);
    if (!authorized(request, env)) return json({ error: 'Unauthorized' }, 401);
    const stub = getScheduler(env);

    try {
      switch (`${request.method} ${pathname}`) {
        case 'GET /status':
          return json(await stub.status());
        case 'GET /last':
          return json(await stub.last());
        case 'GET /plan-claim':
          return json(await stub.getPlanClaim());
        case 'PUT /plan-claim': {
          const { planId, at } = await body(request);
          return json(
            await stub.setPlanClaim(
              String(planId ?? ''),
              at === undefined ? undefined : Number(at),
            ),
          );
        }
        case 'POST /arm':
          return json(await stub.arm());
        case 'POST /pause':
          return json(await stub.pause());
        case 'POST /resume':
          return json(await stub.resume());
        case 'POST /run':
          return json(await stub.runNow());
        case 'POST /login': {
          const { number } = await body(request);
          return json(await stub.requestOtp(String(number ?? '')));
        }
        case 'POST /verify': {
          const { number, otp } = await body(request);
          return json(await stub.verifyOtp(String(number ?? ''), String(otp ?? '')));
        }
        case 'POST /logout':
          return json(await stub.logout());
        case 'POST /smoke':
          return json(await stub.smoke());
        case 'POST /telegram/reset':
          return json(await stub.clearTelegramChat());
        case 'POST /telegram/setup':
          return configureTelegram(request, env);
        case 'GET /script':
          return json(await stub.getScript());
        case 'PUT /script': {
          const { source } = await body(request);
          return json(await stub.setScript(source as string));
        }
        case 'DELETE /script':
          return json(await stub.resetScript());
      }
      return json({ error: 'Not found' }, 404);
    } catch (error) {
      const code = error instanceof NcellError ? error.code : undefined;
      // Errors thrown inside a Durable Object arrive as plain Errors; the message is what matters.
      const status = code === 'BUSY' ? 409 : /Line \d+:|must be|Use a 10-digit|OTP must|No pending OTP|No saved account|Script/.test(errorMessage(error)) ? 400 : 502;
      return json({ error: errorMessage(error) }, status);
    }
  },

  /** Cron watchdog: re-arms the midnight alarm and runs late if the alarm was ever missed. */
  async scheduled(_controller: ScheduledController, env: Env): Promise<void> {
    await getScheduler(env).watchdog();
  },
} satisfies ExportedHandler<Env>;
