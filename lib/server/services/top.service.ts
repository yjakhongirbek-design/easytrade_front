/**
 * "⭐ Top signallar": mavjud manbalardan (FQ 1H/4H, SMC 4H, Swing 4H; Engine — faqat konfluens uchun)
 * kuniga 1–3 ta eng kuchli signalni tanlab, grafik bilan alohida Telegram topic'iga yuboradi va natijasini
 * o'sha signalga javob qilib xabar beradi. Tanlash qoidalari — top/score.ts (replay bilan tekshirilgan).
 */
import { env } from "../config/env";
import { EngineSignal } from "../models/EngineSignal";
import { FqSignal } from "../models/FqSignal";
import { SwingSignal } from "../models/SwingSignal";
import { TopSignal, type TopSignalDoc } from "../models/TopSignal";
import { getKlines } from "./binance.service";
import { CHART_COLORS, renderSignalChart } from "./chart-image.service";
import { calculateEMA } from "./indicators.service";
import { isTelegramConfigured, sendTelegramMessage, sendTelegramPhoto } from "./telegram.service";
import {
  engineOutcome,
  fqOutcome,
  fromEngine,
  fromFq,
  fromSwing,
  swingOutcome,
  type EngineLike,
  type FqLike,
  type SwingLike,
  type TopOutcome,
} from "./top/candidates";
import { TOP_CONFIG, type TopSource } from "./top/config";
import { buildTopCaption, buildTopEventText, coinName, entryMid, fmtPrice, type TopEvent } from "./top/format";
import { pickTop, scoreCandidate, type Scored, type TopCandidate } from "./top/score";

const cfg = TOP_CONFIG;
const DONE = ["closed", "cancelled"];

/** Oxirgi 24 soatdagi Telegramga chiqqan manba signallari (konfluens oynasi). */
async function loadCandidates(now: number): Promise<TopCandidate[]> {
  const since = new Date(now - cfg.confluenceMs);
  const [fq, engine, swing] = await Promise.all([
    FqSignal.find({ sentAt: { $gte: since }, telegramMessageId: { $ne: null } }).lean(),
    EngineSignal.find({ createdAt: { $gte: since }, sent: true, kind: "entry", telegramMessageId: { $ne: null } }).lean(),
    SwingSignal.find({ createdAt: { $gte: since }, strategy: { $ne: "pullback_short" } }).lean(),
  ]);
  const out: TopCandidate[] = [];
  for (const d of fq as unknown as FqLike[]) {
    const c = fromFq(d);
    if (c) out.push(c);
  }
  for (const d of engine as unknown as EngineLike[]) out.push(fromEngine(d));
  for (const d of swing as unknown as SwingLike[]) out.push(fromSwing(d));
  return out.sort((a, b) => a.at - b.at);
}

async function sourceOutcome(source: TopSource, id: string): Promise<TopOutcome | null> {
  if (source === "engine") {
    const d = await EngineSignal.findById(id).lean();
    return d ? engineOutcome(d as unknown as EngineLike) : null;
  }
  if (source === "swing4h") {
    const d = await SwingSignal.findById(id).lean();
    return d ? swingOutcome(d as unknown as SwingLike) : null;
  }
  const d = await FqSignal.findById(id).lean();
  return d ? fqOutcome(d as unknown as FqLike) : null;
}

const CHART_BARS = 120;

async function buildChart(s: Scored): Promise<Buffer> {
  const raw = await getKlines(s.symbol, s.timeframe, 300, s.market);
  const candles = raw.filter((c) => c.closeTime <= Date.now());
  const closes = candles.map((c) => c.close);
  const from = Math.max(0, candles.length - CHART_BARS);
  const long = s.side === "long";
  const entry = entryMid(s);
  const target = s.tp2 ?? s.tp;
  return renderSignalChart({
    title: `${long ? "LONG" : "SHORT"} · ${coinName(s.symbol)}/USDT · ${s.timeframe.toUpperCase()}`,
    subtitle: "⭐ Top signal",
    side: s.side,
    candles: candles.slice(from),
    lines: [
      { values: calculateEMA(closes, 20).slice(from), color: CHART_COLORS.ema20, label: "EMA 20" },
      { values: calculateEMA(closes, 50).slice(from), color: CHART_COLORS.ema50, label: "EMA 50" },
    ],
    levels: [
      ...(s.tp2 ? [{ price: s.tp2, label: "TP2", color: CHART_COLORS.tp }] : []),
      { price: s.tp, label: s.tp2 ? "TP1" : "TP", color: CHART_COLORS.tp },
      { price: s.stop, label: "SL", color: CHART_COLORS.stop },
      { price: entry, label: "KIRISH", color: CHART_COLORS.entry },
    ],
    position: { entry, stopLoss: s.stop, target, targetLabel: s.tp2 ? "TP2" : "TP" },
    formatPrice: fmtPrice,
  });
}

/** Rasm bilan; grafik chizilmasa — matn (signal yo'qolmaydi). */
async function sendTop(s: Scored): Promise<number> {
  const caption = buildTopCaption(s);
  let chart: Buffer | null = null;
  try {
    chart = await buildChart(s);
  } catch (error) {
    console.error(`Top grafik ${s.symbol}:`, error instanceof Error ? error.message : error);
  }
  if (chart) {
    try {
      return await sendTelegramPhoto(chart, caption, { topic: "top" });
    } catch (error) {
      console.error(`Top sendPhoto ${s.symbol}:`, error instanceof Error ? error.message : error);
    }
  }
  return sendTelegramMessage(caption, { topic: "top" });
}

/** Yuborilgan Top signallarning holatini manba hujjatidan o'qib, o'zgarganda javob yozadi. */
async function trackOpen(errors: string[]): Promise<number> {
  const open = await TopSignal.find({ progress: { $nin: DONE } }).lean<TopSignalDoc[]>();
  let updated = 0;
  for (const t of open) {
    try {
      const o = await sourceOutcome(t.source as TopSource, t.sourceId);
      if (!o || o.progress === t.progress) continue;
      let event: TopEvent | null = null;
      if (o.progress === "closed") event = "closed";
      else if (o.progress === "cancelled") event = "cancelled";
      else if (o.progress === "tp1") event = "tp1";
      else if (o.progress === "open" && t.progress === "waiting") event = "filled";
      if (event && t.telegramMessageId) {
        await sendTelegramMessage(buildTopEventText(event, t.symbol, o.resultR), { topic: "top", replyTo: t.telegramMessageId });
      }
      await TopSignal.updateOne(
        { _id: t._id },
        { progress: o.progress, resultR: o.resultR, ...(DONE.includes(o.progress) ? { closedAt: new Date() } : {}) },
      );
      updated += 1;
    } catch (error) {
      errors.push(`Top kuzatuv ${t.symbol}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  return updated;
}

export async function runTopCycle(errors: string[], now: number = Date.now()): Promise<{ sent: number; updated: number }> {
  if (!env.TOP_SIGNALS_ENABLED || !isTelegramConfigured()) return { sent: 0, updated: 0 };
  const updated = await trackOpen(errors);

  const candidates = await loadCandidates(now);
  const dayStart = new Date(Math.floor(now / 86_400_000) * 86_400_000);
  const recent = await TopSignal.find({ createdAt: { $gte: new Date(Math.min(dayStart.getTime(), now - cfg.symbolCooldownMs)) } }).lean<TopSignalDoc[]>();
  const openRows = await TopSignal.find({ progress: { $nin: DONE } }).lean<TopSignalDoc[]>();
  const taken = new Set(recent.map((t) => `${t.source}:${t.sourceId}`));

  const fresh = candidates
    .filter((c) => now - c.at <= cfg.freshMs && !taken.has(`${c.source}:${c.sourceId}`))
    .map((c) => scoreCandidate(c, candidates.filter((o) => o !== c)));
  const picked = pickTop(fresh, {
    now,
    sentToday: recent.filter((t) => t.createdAt >= dayStart).length,
    recentSymbols: new Set(recent.filter((t) => now - t.createdAt.getTime() < cfg.symbolCooldownMs).map((t) => t.symbol)),
    openSides: openRows.map((t) => t.side as "long" | "short"),
  });

  let sent = 0;
  for (const s of picked) {
    const o = await sourceOutcome(s.source, s.sourceId);
    if (o && DONE.includes(o.progress)) continue; // allaqachon yopilgan — kech
    let id;
    try {
      const doc = await TopSignal.create({
        source: s.source,
        sourceId: s.sourceId,
        symbol: s.symbol,
        side: s.side,
        timeframe: s.timeframe,
        score: s.score,
        confirmedBy: s.confirmedBy,
        entry: entryMid(s),
        stop: s.stop,
        tp: s.tp,
        progress: o?.progress ?? "open",
      });
      id = doc._id;
    } catch {
      continue; // parallel cron allaqachon oldi (unique source+sourceId)
    }
    try {
      const messageId = await sendTop(s);
      await TopSignal.updateOne({ _id: id }, { telegramMessageId: messageId });
      sent += 1;
    } catch (error) {
      await TopSignal.deleteOne({ _id: id });
      errors.push(`Top yuborish ${s.symbol}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  return { sent, updated };
}
