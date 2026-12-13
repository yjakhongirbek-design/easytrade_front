/**
 * One news cycle: fetch → skip known → read → drop old / low / duplicate → send the top few to the
 * "📰 Yangiliklar" topic, plus a reminder before high-impact macro events. Every item is stored once.
 */
import { env } from "../config/env";
import { MacroEventModel } from "../models/MacroEvent";
import { NewsItem } from "../models/NewsItem";
import { get24hrTicker } from "../services/binance.service";
import { getCurrentRegime } from "../services/market-regime.service";
import { isTelegramConfigured, sendTelegramMessage } from "../services/telegram.service";
import { claimSlot } from "../utils/cron-slot";
import { classify, titleSimilarity, type Impact, type NewsRead } from "./classify";
import { NEWS_CONFIG } from "./config";
import { formatMacroReminder, formatNews, type MarketSnapshot } from "./format";
import { fetchAllNews, type RawNews } from "./sources";

export interface NewsRunResult {
  fetched: number;
  fresh: number;
  sent: number;
  macroSent: number;
  preview: { source: string; title: string; impact: Impact; bias: string; topic: string; skipped: string | null }[];
  errors: string[];
}

const RANK: Record<Impact, number> = { high: 0, medium: 1, low: 2 };

async function snapshot(coins: string[], errors: string[]): Promise<MarketSnapshot> {
  const m: MarketSnapshot = { btcPrice: null, btc24hPct: null, btcUp: null, altUp: null, domUp: null, coins: [] };
  await Promise.all([
    get24hrTicker("BTCUSDT", "futures")
      .then((t) => {
        m.btcPrice = t.lastPrice;
        m.btc24hPct = t.priceChangePercent;
      })
      .catch((e: unknown) => errors.push(`BTC ticker: ${String(e)}`)),
    getCurrentRegime("4h", "futures")
      .then((bar) => {
        m.btcUp = bar?.btcUp ?? null;
        m.altUp = bar?.altUp ?? null;
        m.domUp = bar?.domUp ?? null;
      })
      .catch((e: unknown) => errors.push(`regime: ${String(e)}`)),
    ...coins
      .filter((c) => !["BTC", "USDT", "USDC"].includes(c))
      .slice(0, 2)
      .map((c) =>
        get24hrTicker(`${c}USDT`, "futures")
          .then((t) => void m.coins.push({ symbol: c, pct24h: t.priceChangePercent }))
          .catch(() => undefined),
      ),
  ]);
  return m;
}

export async function runNewsCycle(opts: { dryRun?: boolean; now?: number } = {}): Promise<NewsRunResult> {
  const now = opts.now ?? Date.now();
  const cfg = NEWS_CONFIG;
  const send = !opts.dryRun && env.NEWS_TELEGRAM_ENABLED && isTelegramConfigured();
  const { items, errors } = await fetchAllNews();
  const result: NewsRunResult = { fetched: items.length, fresh: 0, sent: 0, macroSent: 0, preview: [], errors };

  // One per key (an outlet can repeat an item).
  const unique = [...new Map(items.map((n) => [n.key, n])).values()];
  const known = new Set((await NewsItem.find({ key: { $in: unique.map((n) => n.key) } }, { key: 1 }).lean()).map((d) => d.key));
  const fresh = unique.filter((n) => !known.has(n.key));
  result.fresh = fresh.length;

  const dayAgo = new Date(now - 24 * 3_600_000);
  let dailyLeft = cfg.maxPerDay - (await NewsItem.countDocuments({ sentAt: { $gte: dayAgo } }));
  const recentSent = (await NewsItem.find({ sentAt: { $gte: new Date(now - cfg.dupWindowH * 3_600_000) } }, { title: 1 }).lean()).map((d) => d.title);

  const read = fresh
    .map((n) => ({ n, r: classify(n) }))
    .sort((a, b) => RANK[a.r.impact] - RANK[b.r.impact] || b.n.publishedAt - a.n.publishedAt);

  let sentThisCycle = 0;
  for (const { n, r } of read) {
    let skipped: string | null = null;
    if (now - n.publishedAt > cfg.maxAgeMin * 60_000) skipped = "eski";
    else if (!cfg.sendImpacts.includes(r.impact)) skipped = "ta'siri past";
    else if (recentSent.some((t) => titleSimilarity(t, n.title) >= cfg.dupSimilarity)) skipped = "takror (boshqa manbada yuborilgan)";
    else if (sentThisCycle >= cfg.maxPerCycle || dailyLeft <= 0) skipped = "limit";

    let messageId: number | null = null;
    if (!skipped && send) {
      try {
        const m = await snapshot(r.coins, errors);
        messageId = await sendTelegramMessage(formatNews(n, r, m, now), { topic: "news" });
      } catch (e) {
        errors.push(`telegram ${n.source}: ${e instanceof Error ? e.message : String(e)}`);
        skipped = "telegram xatosi";
      }
    }
    if (!skipped) {
      sentThisCycle++;
      dailyLeft--;
      recentSent.push(n.title);
    }
    result.preview.push({ source: n.source, title: n.title, impact: r.impact, bias: r.bias, topic: r.topic, skipped });
    if (!opts.dryRun) await store(n, r, skipped, messageId, now);
  }
  result.sent = sentThisCycle;

  result.macroSent = await macroReminders(now, send, !!opts.dryRun, errors);
  return result;
}

async function store(n: RawNews, r: NewsRead, skipped: string | null, messageId: number | null, now: number) {
  await NewsItem.updateOne(
    { key: n.key },
    {
      $setOnInsert: {
        source: n.source,
        title: n.title,
        url: n.url,
        publishedAt: new Date(n.publishedAt),
        impact: r.impact,
        bias: r.bias,
        topic: r.topic,
        coins: r.coins,
        skipped,
        sentAt: skipped ? null : new Date(now),
        telegramMessageId: messageId,
      },
    },
    { upsert: true },
  ).catch(() => undefined);
}

/** High-impact macro events (risk layer calendar) starting within `macroLeadMin`: one reminder each. */
async function macroReminders(now: number, send: boolean, dryRun: boolean, errors: string[]): Promise<number> {
  const events = await MacroEventModel.find({ time: { $gt: new Date(now), $lte: new Date(now + NEWS_CONFIG.macroLeadMin * 60_000) } }).lean();
  let sent = 0;
  for (const e of events) {
    const key = `macro:${e.key}`;
    if (await NewsItem.exists({ key })) continue;
    let messageId: number | null = null;
    if (send) {
      try {
        messageId = await sendTelegramMessage(formatMacroReminder(e.title, e.time.getTime(), now, await snapshot([], errors)), { topic: "news" });
        sent++;
      } catch (err) {
        errors.push(`telegram macro: ${err instanceof Error ? err.message : String(err)}`);
        continue;
      }
    }
    if (!dryRun) {
      await NewsItem.updateOne(
        { key },
        { $setOnInsert: { source: "Macro", title: e.title, url: null, publishedAt: e.time, impact: "high", bias: "neutral", topic: "Makro", coins: [], skipped: null, sentAt: new Date(now), telegramMessageId: messageId } },
        { upsert: true },
      ).catch(() => undefined);
    }
  }
  return sent;
}

/** News piggybacks on the engine cron: once per `everyMin` slot, whatever the cron cadence (1 or 5 min). */
export const newsDue = async (now = Date.now()) =>
  env.NEWS_ENABLED && (await claimSlot("news", NEWS_CONFIG.everyMin * 60_000, now));
