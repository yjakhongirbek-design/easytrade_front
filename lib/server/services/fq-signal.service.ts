import { env } from "../config/env";
import { FqSignal, LEGACY_STRATEGY_IDS, type FqSignalDoc } from "../models/FqSignal";
import { getKlines, getKlinesRange } from "./binance.service";
import { CHART_COLORS, renderSignalChart } from "./chart-image.service";
import { calculateEMA } from "./indicators.service";
import { runFqScan } from "./fq-scanner.service";
import { FQ_PROFILES, type FqProfile, type FqStrategyId } from "./fq.strategy.service";
import { evaluateSignalOutcome, SIGNAL_MAX_BARS } from "./fq-strategy/outcome";
import { STOP_NODE_FILTER, stopNodeRatio } from "./fq-strategy/volume-profile";
import { buildResultPost } from "./fq-strategy/result-post";
import { runCarryRebalance } from "./carry.service";
import { runSwingCycle } from "./swing.service";
import { runTopCycle } from "./top.service";
import { getRegimeGate } from "./market-regime.service";
import { mtfAllows } from "./signal-quality.service";
import { SMC_INTERVAL, SMC_INTERVAL_MS, runSmcSignals, updatePendingSmc } from "./smc.service";
import { CHECKER_INTERVAL, CHECKER_INTERVAL_MS } from "./signal-checker/telegram";
import { MTF_INTERVAL, MTF_INTERVAL_MS, MTF_LABEL, updatePendingMtf } from "./mtf-strategy/signals";
import { isTelegramConfigured, marketTopic, messageLink, sendResultPost, sendTelegramMessage, sendTelegramPhoto, targetChatId } from "./telegram.service";
import type {
  FqScanCoin,
  SignalRecord,
  SignalRunResult,
  SignalStatus,
  SignalsResponse,
  StrategyId,
} from "../types/index";

/** Eski hujjatlarda `strategy` maydoni yo'q — ular FQ v3 hisoblanadi. */
function strategyFilter(strategy: StrategyId): { strategy: { $in: (StrategyId | null)[] } } {
  return { strategy: { $in: strategy === "fq_v3" ? ["fq_v3", null] : [strategy] } };
}

let indexesSynced = false;
/** Unikal indeks (strategy, symbol, side, signalTime) ga o'tdi — eski indeksni bir marta almashtiramiz. */
async function syncIndexesOnce(): Promise<void> {
  if (indexesSynced) return;
  indexesSynced = true;
  try {
    await FqSignal.syncIndexes();
  } catch (error) {
    console.error("FqSignal indekslari yangilanmadi:", error instanceof Error ? error.message : error);
  }
}

// ───────────── Formatlash ─────────────

function escapeHtml(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

export function formatSignalPrice(price: number): string {
  const digits = price >= 1000 ? 1 : price >= 1 ? 4 : price >= 0.01 ? 5 : 8;
  return Number(price.toFixed(digits)).toLocaleString("en-US", {
    maximumFractionDigits: digits,
  });
}

function pctFrom(entry: number, price: number): string {
  const value = ((price - entry) / entry) * 100;
  return `${value >= 0 ? "+" : ""}${value.toFixed(2)}%`;
}

function pairLabel(symbol: string): string {
  return symbol.endsWith("USDT") ? `${symbol.slice(0, -4)}/USDT` : symbol;
}

function coinUrl(symbol: string): string | null {
  return env.APP_URL ? `${env.APP_URL.replace(/\/$/, "")}/coin/${symbol}` : null;
}

export function buildSignalMessage(coin: FqScanCoin, regime: string | null = null): string {
  const long = coin.side === "long";
  const stopPct = Math.abs((coin.stopLoss - coin.entry) / coin.entry) * 100;
  const notionalPct = (coin.riskPercent / stopPct) * 100;
  const setup = coin.setup === "breakout" ? "Breakout" : "Pullback";
  const htf = coin.htfBias === "bullish" ? "bullish" : coin.htfBias === "bearish" ? "bearish" : "—";
  const url = coinUrl(coin.symbol);
  const profile = FQ_PROFILES[coin.strategyId];

  const lines = [
    `${long ? "🟢" : "🔴"} <b>${long ? "LONG" : "SHORT"} · ${escapeHtml(pairLabel(coin.symbol))}</b> — ${setup}`,
    `📌 <b>${escapeHtml(profile.label)}</b>`,
    `<i>${coin.timeframe.toUpperCase()} kirish · ${coin.htfTimeframe.toUpperCase()} trend ${htf}${coin.confluences.length ? ` · ${escapeHtml(coin.confluences.join(" · "))}` : ""}</i>`,
    "",
    `Kirish:  <code>${formatSignalPrice(coin.entry)}</code>`,
    `Stop:    <code>${formatSignalPrice(coin.stopLoss)}</code>  (${pctFrom(coin.entry, coin.stopLoss)})`,
    `TP1:     <code>${formatSignalPrice(coin.tp1)}</code>  (${pctFrom(coin.entry, coin.tp1)}) · 50% yopish, stop → BE`,
    `TP2:     <code>${formatSignalPrice(coin.tp2)}</code>  (${pctFrom(coin.entry, coin.tp2)}) · ${coin.riskReward}R`,
    "",
    `Hajm: ${coin.riskPercent}% risk → pozitsiya ≈ kapitalning <b>${notionalPct.toFixed(0)}%</b>${notionalPct > 100 ? ` (≈${Math.ceil(notionalPct / 100)}x leverage)` : ""}`,
    `ADX ${coin.indicators.adx.toFixed(1)} · RSI ${coin.indicators.rsi.toFixed(0)} · 24s ${coin.priceChangePercent >= 0 ? "+" : ""}${coin.priceChangePercent.toFixed(2)}%`,
  ];
  if (regime) lines.push(`🌐 Bozor: ${escapeHtml(regime)}`);
  if (url) lines.push("", `<a href="${url}">Grafik va tafsilotlar →</a>`);
  return lines.join("\n");
}

/**
 * "Nega kirildi" — strategiya checklistining BAJARILGAN bandlari (o'sha qoidalar signalni tanlagan) va
 * signal shamidagi konfluenslar. Hech narsa o'ylab topilmaydi.
 */
export function buildSignalWhy(coin: FqScanCoin): string {
  const passed = coin.checklist.filter((c) => c.passed);
  const lines = ["📌 <b>Nega kirildi:</b>", ...passed.map((c) => `• ${escapeHtml(c.label)} — ${escapeHtml(c.detail)}`)];
  if (coin.confluences.length) lines.push(`✅ <b>Konfluens:</b> ${escapeHtml(coin.confluences.join(" · "))}`);
  const failed = coin.checklist.filter((c) => !c.passed);
  if (failed.length) lines.push(`⚠️ <b>Bajarilmagan:</b> ${escapeHtml(failed.map((c) => c.label).join("; "))}`);
  return lines.join("\n");
}

/** Telegram HTML ning ko'rinadigan uzunligi (caption ≤ 1024 cheklovi shuni sanaydi). */
function visibleLength(html: string): number {
  return html.replace(/<[^>]+>/g, "").replace(/&lt;|&gt;|&amp;/g, "x").length;
}

/** Swing signal grafigi: oxirgi ~90 ta sham (1H yoki 4H), EMA 20/50, kirish/stop/TP1/TP2. */
const SWING_CHART_BARS = 90;
export async function buildSwingSignalChart(coin: FqScanCoin): Promise<Buffer> {
  const raw = await getKlines(coin.symbol, coin.timeframe, 300, coin.marketType);
  const candles = raw.filter((c) => c.closeTime <= Date.now());
  const closes = candles.map((c) => c.close);
  const from = Math.max(0, candles.length - SWING_CHART_BARS);
  const long = coin.side === "long";
  const setup = coin.setup === "breakout" ? "Breakout" : "Pullback";
  return renderSignalChart({
    title: `${long ? "LONG" : "SHORT"} · ${pairLabel(coin.symbol)} — savdoga kirildi`,
    subtitle: `${FQ_PROFILES[coin.strategyId].label} · ${setup} · ${coin.htfTimeframe.toUpperCase()} trend ${coin.htfBias ?? "—"}`,
    side: long ? "long" : "short",
    candles: candles.slice(from),
    lines: [
      { values: calculateEMA(closes, 20).slice(from), color: CHART_COLORS.ema20, label: "EMA 20" },
      { values: calculateEMA(closes, 50).slice(from), color: CHART_COLORS.ema50, label: "EMA 50" },
    ],
    levels: [
      { price: coin.tp2, label: "TP2", color: CHART_COLORS.tp },
      { price: coin.tp1, label: "TP1", color: CHART_COLORS.tp },
      { price: coin.stopLoss, label: "STOP", color: CHART_COLORS.stop },
      { price: coin.entry, label: "KIRISH", color: CHART_COLORS.entry },
    ],
    signalTime: coin.signalTime ?? undefined,
    marker: `${long ? "LONG" : "SHORT"} ${coin.setup === "breakout" ? "BO" : "PB"}`,
    position: { entry: coin.entry, stopLoss: coin.stopLoss, target: coin.tp2, targetLabel: "TP2" },
    formatPrice: formatSignalPrice,
  });
}

/** FQ pipeline scans TELEGRAM_SIGNAL_MARKET → its Telegram topic (spot / futures). */
const fqTopic = () => marketTopic(env.TELEGRAM_SIGNAL_MARKET);

/** Rasm + matn; rasm chizish yoki sendPhoto xato bersa — oddiy matn (signal yo'qolmaydi). */
async function sendWithChart(symbol: string, text: string, chart: () => Promise<Buffer>, why: string | null = null): Promise<number> {
  const full = why ? `${text}\n\n${why}` : text;
  // Caption ≤ 1024 belgi: sig'masa — rasmda darajalar, "Nega kirildi" reply bo'lib keladi.
  const split = why !== null && visibleLength(full) > 1024;
  let image: Buffer | null = null;
  let messageId: number;
  try {
    image = await chart();
    messageId = await sendTelegramPhoto(image, split ? text : full, { topic: fqTopic() });
    if (split) await sendTelegramMessage(why!, { replyTo: messageId, topic: fqTopic() }).catch((e: unknown) => console.error("why reply:", e));
  } catch (error) {
    console.error(`Signal grafigi ${symbol}:`, error instanceof Error ? error.message : error);
    messageId = await sendTelegramMessage(full, { topic: fqTopic() });
  }
  return messageId;
}

const STATUS_MESSAGES: Partial<Record<SignalStatus, (r: number) => string>> = {
  tp1: () => "✅ <b>TP1 urildi</b> — 50% yopildi (+1R), stop BE ga surildi",
  tp2: (r) => `🎯 <b>TP2 urildi</b> — savdo yopildi, jami <b>+${r.toFixed(2)}R</b>`,
  be: (r) => `⚖️ <b>BE da yopildi</b> — jami <b>+${r.toFixed(2)}R</b>`,
  sl: (r) => `🛑 <b>Stop urildi</b> — <b>${r.toFixed(2)}R</b>`,
  expired: (r) => `⌛ <b>Muddat o'tdi</b> — yopilmadi, hozirgi natija ${r >= 0 ? "+" : ""}${r.toFixed(2)}R`,
};

function strategyLabel(strategy: string | null | undefined): string {
  return strategy === "smc_4h"
    ? "SMC 4H"
    : strategy === "smc_5m"
      ? "SMC 5M"
      : strategy === "smc_mtf"
        ? MTF_LABEL
        : (FQ_PROFILES[(strategy ?? "fq_v3") as FqStrategyId]?.label ?? String(strategy));
}

function buildStatusMessage(doc: FqSignalDoc, status: SignalStatus, resultR: number | null): string | null {
  const builder = STATUS_MESSAGES[status];
  if (!builder) return null;
  const head = `${doc.side === "long" ? "LONG" : "SHORT"} · ${escapeHtml(pairLabel(doc.symbol))} · ${escapeHtml(strategyLabel(doc.strategy))}`;
  return `${builder(resultR ?? 0)}\n<i>${head}</i>`;
}


// ───────────── Signal sikli ─────────────

function telegramActive(): boolean {
  return env.TELEGRAM_SIGNALS_ENABLED && isTelegramConfigured();
}

function isDuplicateKey(error: unknown): boolean {
  return typeof error === "object" && error !== null && (error as { code?: number }).code === 11000;
}

async function sentTodayCount(strategy: StrategyId): Promise<number> {
  const start = new Date();
  start.setUTCHours(0, 0, 0, 0);
  return FqSignal.countDocuments({
    ...strategyFilter(strategy),
    sentAt: { $gte: start },
    telegramMessageId: { $ne: null },
  });
}

/** Ochiq signallarni TP1/TP2/SL bo'yicha yangilaydi va o'zgarishni Telegramga reply qiladi. */
async function updateOpenSignals(errors: string[]): Promise<number> {
  const open = await FqSignal.find({
    status: { $in: ["open", "tp1"] },
    strategy: { $nin: [...LEGACY_STRATEGY_IDS] },
  }).limit(50);
  let updated = 0;

  for (const doc of open) {
    try {
      // SMC: savdo limit to'lgan shamdan keyin boshlanadi; FQ: signal shamidan keyin.
      const { interval, intervalMs } =
        doc.strategy === "smc_4h"
          ? { interval: SMC_INTERVAL, intervalMs: SMC_INTERVAL_MS }
          : doc.strategy === "smc_5m"
            ? { interval: CHECKER_INTERVAL, intervalMs: CHECKER_INTERVAL_MS }
            : doc.strategy === "smc_mtf"
              ? { interval: MTF_INTERVAL, intervalMs: MTF_INTERVAL_MS }
            : FQ_PROFILES[(doc.strategy ?? "fq_v3") as FqStrategyId];
      const start = (doc.filledAt ?? doc.signalTime).getTime() + intervalMs;
      const end = Math.min(Date.now(), start + SIGNAL_MAX_BARS * intervalMs);
      const candles = (
        await getKlinesRange(doc.symbol, interval, start, end, doc.marketType as "spot" | "futures")
      ).filter((c) => c.closeTime <= Date.now());

      const outcome = evaluateSignalOutcome(
        {
          side: doc.side as "long" | "short",
          entry: doc.entry,
          stopLoss: doc.stopLoss,
          tp1: doc.tp1!,
          tp2: doc.tp2!,
        },
        candles,
      );
      if (outcome.status === doc.status) continue;

      const previous = doc.status;
      doc.status = outcome.status;
      doc.resultR = outcome.resultR;
      doc.closedAt = outcome.closedAt ? new Date(outcome.closedAt) : null;
      await doc.save();
      updated += 1;

      if (doc.telegramMessageId && telegramActive()) {
        // TP1 va keyingi holat bitta siklda bo'lsa, ikkalasini ham xabar qilamiz.
        const statuses: SignalStatus[] =
          previous === "open" && outcome.tp1At !== null && outcome.status !== "tp1"
            ? ["tp1", outcome.status]
            : [outcome.status];
        for (const status of statuses) {
          const text = buildStatusMessage(doc, status, outcome.resultR);
          if (text) await sendTelegramMessage(text, { replyTo: doc.telegramMessageId, topic: marketTopic(doc.marketType) });
          // TP1 in a combined update is +1R on its own; the final status carries the total.
          const post = buildResultPost(doc, strategyLabel(doc.strategy), status, status === "tp1" ? 1 : outcome.resultR, messageLink(targetChatId(), doc.telegramMessageId));
          if (post) await sendResultPost(post);
        }
      }
    } catch (error) {
      errors.push(`${doc.symbol}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  return updated;
}

/** Yoqilgan swing profillari (har biri alohida strategiya, alohida limit). */
function enabledFqProfiles(): FqProfile[] {
  const list: FqProfile[] = [];
  if (env.FQ_1H_SIGNALS_ENABLED) list.push(FQ_PROFILES.fq_v3);
  if (env.FQ_4H_SIGNALS_ENABLED) list.push(FQ_PROFILES.fq_4h);
  return list;
}

/**
 * Swing 1H: kirish–stop orasidagi eng katta hajm tuguni (volume profile). Faqat fq_v3 da sinalgan.
 * null — tekshirilmaydi yoki ma'lumot olinmadi (signal o'tadi).
 */
async function stopNodeOf(profile: FqProfile, coin: FqScanCoin, errors: string[]): Promise<number | null> {
  if (profile.id !== "fq_v3" || !env.SIGNAL_QUALITY_FILTERS_ENABLED) return null;
  try {
    const candles = await getKlines(coin.symbol, coin.timeframe, 500, coin.marketType);
    const signalAt = new Date(coin.signalTime!).getTime();
    const t = candles.findIndex((c) => c.openTime === signalAt);
    return t + 1 < STOP_NODE_FILTER.bars ? null : stopNodeRatio(candles, t, coin.entry, coin.stopLoss);
  } catch (error) {
    errors.push(`Volume profile ${coin.symbol}: ${error instanceof Error ? error.message : String(error)}`);
    return null;
  }
}

/** Bitta FQ profili: skaner → yangi signallar → Telegram. */
async function runFqSignals(
  profile: FqProfile,
  errors: string[],
): Promise<{ scanned: number; newSignals: number; sent: number }> {
  const scan = await runFqScan(env.TELEGRAM_SIGNAL_MARKET, { fresh: true, strategy: profile.id });

  // Bozor rejimi (BTC / TOTAL3 / BTC.D) strategiyaga mos bo'lmagan tomondagi signallar olinmaydi.
  const regime = await getRegimeGate(profile.id, env.TELEGRAM_SIGNAL_MARKET, errors);
  const fresh = scan.coins.filter(
    (c) =>
      c.verdict === "enter" &&
      c.signalBarsAgo === 0 &&
      c.signalTime !== null &&
      c.side !== null &&
      regime.allows(c.side, c.symbol),
  );

  // Pine: pyramiding = 0 — shu strategiyada shu coinda ochiq signal bo'lsa yangisi olinmaydi.
  const openSymbols = new Set(
    (await FqSignal.find({ ...strategyFilter(profile.id), status: { $in: ["open", "tp1"] } }, { symbol: 1 })).map(
      (d) => d.symbol,
    ),
  );

  let newSignals = 0;
  let sent = 0;
  let dailyLeft = env.TELEGRAM_MAX_SIGNALS_PER_DAY - (await sentTodayCount(profile.id));

  for (const coin of fresh) {
    if (openSymbols.has(coin.symbol)) continue;
    // Yuqori TF tasdig'i (1D EMA50/200) — strategiyaga qoida bo'lsa.
    if (!(await mtfAllows(profile.id, coin.symbol, coin.side as "long" | "short", coin.marketType, errors))) continue;

    const stopNode = await stopNodeOf(profile, coin, errors);

    let doc: FqSignalDoc;
    try {
      doc = await FqSignal.create({
        stopNode,
        strategy: profile.id,
        symbol: coin.symbol,
        marketType: coin.marketType,
        side: coin.side as "long" | "short",
        setup: coin.setup,
        signalTime: new Date(coin.signalTime!),
        entry: coin.entry,
        stopLoss: coin.stopLoss,
        tp1: coin.tp1,
        tp2: coin.tp2,
        score: coin.score,
      });
    } catch (error) {
      if (isDuplicateKey(error)) continue; // allaqachon yuborilgan
      errors.push(`${profile.id} ${coin.symbol}: ${error instanceof Error ? error.message : String(error)}`);
      continue;
    }
    newSignals += 1;
    openSymbols.add(coin.symbol);

    // Stop oldida hajm tuguni yo'q — Telegram/Top'ga chiqmaydi, lekin natijasi bazada kuzatiladi.
    if (stopNode !== null && stopNode < STOP_NODE_FILTER.minRatio) continue;

    if (!telegramActive() || sent >= env.TELEGRAM_MAX_SIGNALS_PER_RUN || dailyLeft <= 0) continue;
    try {
      const messageId = await sendWithChart(coin.symbol, buildSignalMessage(coin, regime.summary), () => buildSwingSignalChart(coin), buildSignalWhy(coin));
      await FqSignal.updateOne({ _id: doc._id }, { telegramMessageId: messageId });
      sent += 1;
      dailyLeft -= 1;
    } catch (error) {
      errors.push(`Telegram ${profile.id} ${coin.symbol}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  return { scanned: scan.scanned, newSignals, sent };
}

/**
 * Har bir yoqilgan strategiya alohida tekshiriladi — qaysi biriga mos signal chiqsa,
 * o'sha strategiya nomi bilan botga yuboriladi. Bitta strategiyadagi xato boshqalarini to'xtatmaydi.
 */
export async function runSignalCycle(): Promise<SignalRunResult> {
  const errors: string[] = [];
  await syncIndexesOnce();

  const runs: { id: string; run: () => Promise<{ scanned: number; newSignals: number; sent: number }> }[] = [
    ...enabledFqProfiles().map((profile) => ({ id: profile.label, run: () => runFqSignals(profile, errors) })),
    ...(env.SMC_4H_SIGNALS_ENABLED ? [{ id: "SMC 4H", run: () => runSmcSignals(errors) }] : []),
    // 2026-12-10: faqat foyda berayotgan manbalar Telegramga yuboradi. Olib tashlandi (live 28.11–10.12):
    // SMC 5M (0/3, −3R), SMC MTF (−3.4R), haftalik Momentum savati (backtest kuchsiz, savat — oddiy signal emas).
    // Ochiq SMC/MTF signallari pastda (updatePending*) yopilguncha kuzatiladi.
    ...(env.CARRY_SIGNALS_ENABLED
      ? [
          {
            id: "Funding Carry",
            run: async () => {
              const r = await runCarryRebalance();
              return { scanned: 0, newSignals: r.rebalanced ? 1 : 0, sent: r.sent ? 1 : 0 };
            },
          },
        ]
      : []),
    ...(env.SWING_SIGNALS_ENABLED
      ? [
          {
            id: "Swing 4H",
            run: async () => {
              const r = await runSwingCycle(errors);
              return { scanned: r.scanned, newSignals: r.newSignals + r.updated, sent: r.sent };
            },
          },
        ]
      : []),
  ];

  let scanned = 0;
  let newSignals = 0;
  let sent = 0;
  for (const { id, run } of runs) {
    try {
      const result = await run();
      scanned += result.scanned;
      newSignals += result.newSignals;
      sent += result.sent;
    } catch (error) {
      errors.push(`${id}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  let updated = 0;
  try {
    updated += await updatePendingSmc(errors);
  } catch (error) {
    errors.push(`SMC pending: ${error instanceof Error ? error.message : String(error)}`);
  }
  try {
    updated += await updatePendingMtf(errors);
  } catch (error) {
    errors.push(`${MTF_LABEL} pending: ${error instanceof Error ? error.message : String(error)}`);
  }
  updated += await updateOpenSignals(errors);

  // Oxirida: manbalar yangi signallarini yuborib, holatlarini yangilab bo'lgach — Top kurator.
  try {
    const top = await runTopCycle(errors);
    sent += top.sent;
    updated += top.updated;
  } catch (error) {
    errors.push(`Top: ${error instanceof Error ? error.message : String(error)}`);
  }

  return {
    scanned,
    newSignals,
    sent,
    updated,
    errors,
    ranAt: new Date().toISOString(),
  };
}

// ───────────── Tarix ─────────────

function toRecord(doc: FqSignalDoc): SignalRecord {
  return {
    id: String(doc._id),
    strategy: (doc.strategy ?? "fq_v3") as StrategyId,
    symbol: doc.symbol,
    marketType: doc.marketType as SignalRecord["marketType"],
    side: doc.side as SignalRecord["side"],
    setup: (doc.setup ?? null) as SignalRecord["setup"],
    signalTime: doc.signalTime.toISOString(),
    entry: doc.entry,
    stopLoss: doc.stopLoss,
    tp1: doc.tp1 ?? null,
    tp2: doc.tp2 ?? null,
    score: doc.score ?? 0,
    status: doc.status as SignalStatus,
    resultR: doc.resultR ?? null,
    telegramSent: doc.telegramMessageId != null,
    sentAt: doc.sentAt.toISOString(),
    closedAt: doc.closedAt ? doc.closedAt.toISOString() : null,
  };
}

export async function getSignalHistory(
  limit: number = 100,
  strategy?: StrategyId,
): Promise<SignalsResponse> {
  const docs = await FqSignal.find(strategy ? strategyFilter(strategy) : { strategy: { $nin: [...LEGACY_STRATEGY_IDS] } }).sort({ signalTime: -1 }).limit(limit);
  const signals = docs.map(toRecord);
  const closed = signals.filter((s) => s.resultR !== null);
  const wins = closed.filter((s) => (s.resultR ?? 0) > 0).length;
  const totalR = closed.reduce((sum, s) => sum + (s.resultR ?? 0), 0);

  return {
    signals,
    stats: {
      total: signals.length,
      open: signals.filter((s) => s.status === "open" || s.status === "tp1").length,
      closed: closed.length,
      wins,
      losses: closed.length - wins,
      winRate: closed.length ? (wins / closed.length) * 100 : 0,
      totalR,
      avgR: closed.length ? totalR / closed.length : 0,
    },
    telegram: {
      configured: isTelegramConfigured(),
      enabled: env.TELEGRAM_SIGNALS_ENABLED,
    },
  };
}

export async function sendTestTelegramMessage(): Promise<void> {
  await sendTelegramMessage(
    [
      "🔔 <b>FQ Signals — test xabari</b>",
      "Bot ulangan. Signal chiqqanda shu yerga xabar keladi:",
      "• Swing 1H (FQ v3) — kirish, stop, TP1/TP2",
      "• Swing 4H (FQ v3 + Fib) — kirish, stop, TP1/TP2",
      "• SMC 4H — BOS + Fib 0.618 limit order (to'ldi / bekor xabari bilan)",
      "• SMC 5M — 4H trend + liquidity sweep + zona + 5m CHoCH/BOS, R:R ≥ 2 (6 qoida tekshiruvi)",
      "• SMC MTF — 4H trend → 1H FVG/OB + sweep → 5m CHoCH, retest limit (to'ldi / bekor xabari bilan)",
      "• Momentum portfeli — har dushanba long/short savat (market-neutral)",
      "Barcha signallar bozor rejimi (BTC / TOTAL3 / BTC.D) va yuqori timeframe bilan filtrlanadi.",
      "SMC signallarida model ehtimoli ko'rsatiladi; har signalda «Nega kirildi» izohi bor.",
      "Natijalar (TP/SL) asl xabarga reply sifatida keladi.",
    ].join("\n"),
  );
}
