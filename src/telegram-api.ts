/** Minimal Telegram Bot API client shared by the webhook Worker and the Durable Object. */

export const telegramApiBase = (env: Env): string =>
  (env.TELEGRAM_API_BASE ?? 'https://api.telegram.org').replace(/\/+$/, '');

/** Sends a plain-text message. Returns false (never throws) so a Telegram outage cannot fail a run. */
export async function sendTelegram(env: Env, chatId: number, text: string): Promise<boolean> {
  const token = env.TELEGRAM_BOT_TOKEN;
  if (!token) return false;
  try {
    const response = await fetch(`${telegramApiBase(env)}/bot${token}/sendMessage`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        chat_id: chatId,
        text: text.length > 4000 ? `${text.slice(0, 3997)}...` : text,
        disable_web_page_preview: true,
      }),
      signal: AbortSignal.timeout(8000),
    });
    if (!response.ok) {
      console.warn('[ncell] telegram rejected a message:', response.status);
      return false;
    }
    return true;
  } catch (error) {
    console.warn('[ncell] telegram send failed:', error instanceof Error ? error.message : String(error));
    return false;
  }
}

/** Throws on failure. Used by the admin-only webhook setup endpoint. */
export async function telegramCall<T = unknown>(env: Env, method: string, body?: unknown): Promise<T> {
  const token = env.TELEGRAM_BOT_TOKEN;
  if (!token) throw new Error('TELEGRAM_BOT_TOKEN is not set');
  const response = await fetch(`${telegramApiBase(env)}/bot${token}/${method}`, {
    method: body === undefined ? 'GET' : 'POST',
    ...(body === undefined
      ? {}
      : { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }),
    signal: AbortSignal.timeout(15_000),
  });
  const value = (await response.json()) as { ok: boolean; result?: T; description?: string };
  if (!value.ok) throw new Error(`${method} failed: ${value.description ?? response.status}`);
  return value.result as T;
}
