import { z } from "zod";

function boolFromEnv(defaultValue = false) {
  return z
    .union([z.boolean(), z.string()])
    .optional()
    .transform((value) => {
      if (value === undefined) return defaultValue;
      if (typeof value === "boolean") return value;
      return value.trim().toLowerCase() === "true";
    });
}

const envSchema = z.object({
  NODE_ENV: z
    .enum(["development", "production", "test"])
    .default("development"),
  MONGODB_URI: z.string().min(1).default("mongodb://127.0.0.1:27017/easytrade"),
  JWT_SECRET: z.string().min(1).default("dev-secret-change-me"),
  JWT_EXPIRES_IN: z.string().min(1).default("7d"),
  /** Public URL (masalan https://fq.vercel.app) — Telegram xabaridagi havola uchun. */
  APP_URL: z.string().url().optional(),
  TELEGRAM_BOT_TOKEN: z.string().optional(),
  TELEGRAM_CHANNEL_ID: z.string().optional(),
  /** false bo'lsa signallar faqat saytda saqlanadi, Telegramga yuborilmaydi. */
  TELEGRAM_SIGNALS_ENABLED: boolFromEnv(false),
  TELEGRAM_SIGNAL_MARKET: z.enum(["spot", "futures"]).default("futures"),
  TELEGRAM_MAX_SIGNALS_PER_RUN: z.coerce.number().min(1).max(20).default(5),
  TELEGRAM_MAX_SIGNALS_PER_DAY: z.coerce.number().min(1).max(100).default(20),
  /** Swing 1H (FQ v3) signallari. */
  FQ_1H_SIGNALS_ENABLED: boolFromEnv(true),
  /** Swing 4H + Fib signallari. */
  FQ_4H_SIGNALS_ENABLED: boolFromEnv(true),
  /** SMC 4H: BOS + Fib 0.618 limit order. */
  SMC_4H_SIGNALS_ENABLED: boolFromEnv(true),
  /** SMC 5M signal tekshiruvchi: 4H trend + sweep + zona + 5m CHoCH/BOS, R:R ≥ 2 (har siklda). */
  SMC_5M_SIGNALS_ENABLED: boolFromEnv(true),
  /** SMC MTF: 4H trend → 1H FVG/OB + sweep → 5m CHoCH, 5m retest limit (kuniga ≤ 3 ta). */
  MTF_SIGNALS_ENABLED: boolFromEnv(true),
  /** Haftalik momentum savati (market-neutral, dushanba UTC). */
  MOMENTUM_SIGNALS_ENABLED: boolFromEnv(true),
  /** Funding carry savati (market-neutral, har 3 kunda 00:15 UTC, PAPER). */
  CARRY_SIGNALS_ENABLED: boolFromEnv(true),
  /** Funding carry → Telegram (Futures topic). Off since 2026-12-10: savat — oddiy "kir" signali emas; paper kuzatiladi. */
  CARRY_TELEGRAM_ENABLED: boolFromEnv(false),
  /** Swing 4H breakout (14 kunlik high/low, SL 3 ATR, TP1 50% + 5 ATR trailing): har 4H yopilishida. */
  SWING_SIGNALS_ENABLED: boolFromEnv(true),
  /** Swing → Telegram. O'chirilgan 2026-12-15 (foydalanuvchi: 14 kunlik high breakout kerak emas); faqat paper kuzatiladi. */
  SWING_TELEGRAM_ENABLED: boolFromEnv(false),
  /** Trend pullback SHORT (4H, downtrendda EMA20 ga qaytish) — Swing sikli ichida, PAPER. Qo'shildi 2026-12-19. */
  PULLBACK_SHORT_ENABLED: boolFromEnv(true),
  /** Trend pullback SHORT → Telegram. Paper kuzatuv (30+ yopilgan savdo) tugaguncha o'chiq. */
  PULLBACK_SHORT_TELEGRAM_ENABLED: boolFromEnv(false),
  /** "⭐ Top signallar": manbalardan kuniga 1–3 ta eng kuchlisi alohida topic'ga (grafik bilan). */
  TOP_SIGNALS_ENABLED: boolFromEnv(true),
  /** Bozor rejimi filtri (BTC / TOTAL3 / BTC.D proxy) — strategiyaga mos bo'lmagan tomondagi signallar yuborilmaydi. */
  MARKET_REGIME_FILTER_ENABLED: boolFromEnv(true),
  /** Yuqori timeframe tasdig'i va SMC ehtimollik modeli (backtest bilan tanlangan). */
  SIGNAL_QUALITY_FILTERS_ENABLED: boolFromEnv(true),
  /** Signal engine v2 (`lib/server/signal-engine`): /api/engine/run does nothing when false. */
  ENGINE_SIGNALS_ENABLED: boolFromEnv(true),
  /** Engine v2 → Telegram. Set "false" to only save signals to the DB (/engine page). */
  ENGINE_TELEGRAM_ENABLED: boolFromEnv(true),
  /**
   * TELEGRAM_CHANNEL_ID is a group with Topics: every message goes into its topic (📈 Futures / 💰 Spot).
   * The bot creates missing topics itself (admin + "Manage topics"); POST /api/telegram/topics sets them up at once.
   */
  TELEGRAM_TOPICS_ENABLED: boolFromEnv(false),
  /** Optional fixed topic ids (otherwise the bot's own, stored in Mongo). */
  TELEGRAM_TOPIC_TOP_ID: z.coerce.number().int().positive().optional(),
  TELEGRAM_TOPIC_FUTURES_ID: z.coerce.number().int().positive().optional(),
  TELEGRAM_TOPIC_SPOT_ID: z.coerce.number().int().positive().optional(),
  /** "✅ Natijalar" topic: TP hits and profitable closes of Futures (engine v2) signals. */
  TELEGRAM_TOPIC_RESULTS_ID: z.coerce.number().int().positive().optional(),
  /** "📰 Yangiliklar" topic (crypto news, Binance listings, macro reminders). */
  TELEGRAM_TOPIC_NEWS_ID: z.coerce.number().int().positive().optional(),
  /** News reader (`lib/server/news`), run from the engine cron every 5 minutes. */
  NEWS_ENABLED: boolFromEnv(true),
  /** News → Telegram. "false" = only stored in the DB. */
  NEWS_TELEGRAM_ENABLED: boolFromEnv(true),
  /** /api/signals/run ni himoyalaydi: `Authorization: Bearer <CRON_SECRET>`. */
  CRON_SECRET: z.string().min(16).optional(),
  /** true bo'lsa yangi foydalanuvchilar ro'yxatdan o'ta oladi (default: faqat birinchisi). */
  ALLOW_REGISTRATION: boolFromEnv(false),
});

const parsed = envSchema.safeParse(process.env);

if (!parsed.success) {
  const issues = parsed.error.issues
    .map((issue) => `${issue.path.join(".")}: ${issue.message}`)
    .join("; ");
  throw new Error(`Muhit o'zgaruvchilari noto'g'ri: ${issues}`);
}

export const env = parsed.data;
export type Env = typeof env;
