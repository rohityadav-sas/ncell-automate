import type { Scheduler } from './scheduler';

declare global {
  interface Env {
    SCHEDULER: DurableObjectNamespace<Scheduler>;
    /** Secret. Protects every HTTP endpoint. Generate with: openssl rand -hex 32 */
    ADMIN_TOKEN: string;
    /** Secret. The one Ncell number this deployment belongs to; setup saves it. */
    NCELL_NUMBER?: string;
    /** Optional secret: URL that receives a POST when a scheduled run fails (e.g. https://ntfy.sh/your-topic). */
    NOTIFY_URL?: string;
    /** Optional: "false" keeps going after a failed command (default: stop, like `ncell script run`). */
    STOP_ON_ERROR?: string;
    /** Test hooks: point the Worker at a different Ncell API / game site. */
    NCELL_API_BASE?: string;
    NCELL_GAME_BASE?: string;
    /** Test hook only: first midnight target = now + this many ms. */
    NCELL_TEST_TARGET_IN_MS?: string;
    /** Plan-claim retry cadence in ms (default 5000). */
    PLAN_RETRY_MS?: string;
    /** How long to keep retrying a due plan claim in ms (default 1800000). */
    PLAN_RETRY_WINDOW_MS?: string;
    /** Skip a run instead of waiting longer than this for a known 24h window (default 7200000). */
    PLAN_MAX_WAIT_MS?: string;
    /** Telegram bot token from BotFather. Set with `wrangler secret put TELEGRAM_BOT_TOKEN`. */
    TELEGRAM_BOT_TOKEN?: string;
    /** Secret sent by Telegram in X-Telegram-Bot-Api-Secret-Token; rejects forged webhooks. */
    TELEGRAM_WEBHOOK_SECRET?: string;
    /** One-time code used by the first private chat to pair itself with the bot. */
    TELEGRAM_PAIR_CODE?: string;
    /** Test hook: point the Worker at a fake Telegram Bot API. */
    TELEGRAM_API_BASE?: string;
  }
}

export {};
