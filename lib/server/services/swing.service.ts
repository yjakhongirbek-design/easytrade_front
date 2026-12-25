import { env } from "../config/env";
import { SwingScan, SwingSignal, type SwingSignalDoc } from "../models/SwingSignal";
import type { Candle } from "../types/index";
import { getAll24hrTickers, getCryptoFuturesSymbols, getKlines } from "./binance.service";
import { isScannableSymbol, runPool } from "./fq-scanner.service";
import {
  PULLBACK_SHORT_CONFIG,
  SWING_CONFIG,
  atrSeries,
  costR,
  detectBreakout,
  detectPullbackShort,
  emaSeries,
  pullbackSeries,
  stepPosition,
  type SwingConfig,
  type SwingEntry,
  type SwingEvent,
  type SwingPosition,
} from "./swing/engine";
import { buildPullbackShortEntryMessage, buildSwingEntryMessage, buildSwingEventMessage, lastClosedBar } from "./swing/format";
import { isTelegramConfigured, sendResultPost, sendTelegramMessage } from "./telegram.service";

/** 24 soatlik hajm bo'yicha shuncha coin skanlanadi. */
const UNIVERSE_SIZE = 40;
/** 1500 ta 4H sham ≈ 250 kun: yangi, hali "o'rnashmagan" coinlar chiqib ketadi (backtest — eski coinlar). */
const BARS = 1500;
/** Trailing stop shuncha R ga siljigandagina Telegramga yangilanish yuboriladi (spam bo'lmasin). */
const STOP_NOTIFY_R = 0.5;

// ───────────── Live sikl ─────────────

function toPosition(d: SwingSignalDoc): SwingPosition {
  return {
    side: d.side as SwingPosition["side"],
    entry: d.entry,
    initialStop: d.initialStop,
    stop: d.stop,
    tp1: d.tp1,
    tp1Hit: d.tp1Hit,
    best: d.best,
    realizedR: d.realizedR,
    remaining: d.remaining,
  };
}

type Strategy = "breakout" | "pullback_short";
const strategyOf = (d: Pick<SwingSignalDoc, "strategy">): Strategy => (d.strategy === "pullback_short" ? "pullback_short" : "breakout");
const configOf = (s: Strategy): SwingConfig => (s === "pullback_short" ? PULLBACK_SHORT_CONFIG : SWING_CONFIG);

const telegramOn = (s: Strategy) =>
  (s === "pullback_short" ? env.PULLBACK_SHORT_TELEGRAM_ENABLED : env.SWING_TELEGRAM_ENABLED) &&
  isTelegramConfigured({ topic: "futures" });

async function notify(doc: SwingSignalDoc, text: string, errors: string[]): Promise<void> {
  if (!telegramOn(strategyOf(doc))) return;
  try {
    await sendTelegramMessage(text, { topic: "futures", replyTo: doc.telegramMessageId });
  } catch (error) {
    errors.push(`Swing TG ${doc.symbol}: ${error instanceof Error ? error.message : String(error)}`);
  }
}

/** Ochiq pozitsiyani yangi yopilgan shamlar bo'yicha yuritadi. Yopilsa true. */
async function advance(doc: SwingSignalDoc, candles: Candle[], errors: string[]): Promise<boolean> {
  const strategy = strategyOf(doc);
  const cfg = configOf(strategy);
  const atr = atrSeries(candles, cfg.atrLen);
  const p = toPosition(doc);
  const from = doc.lastBarTime.getTime();
  let notifiedStop = doc.notifiedStop;
  let lastBar = from;
  let closed: Extract<SwingEvent, { type: "stop" }> | null = null;
  const messages: string[] = [];
  const results: string[] = [];

  for (let i = 0; i < candles.length && !closed; i++) {
    const bar = candles[i]!;
    if (bar.openTime <= from) continue;
    lastBar = bar.openTime;
    for (const ev of stepPosition(p, bar, atr[i]!, cfg)) {
      if (ev.type === "tp1") {
        const text = buildSwingEventMessage(doc.symbol, doc.side, ev);
        messages.push(text);
        results.push(text);
      } else {
        closed = ev;
      }
    }
  }

  const risk = Math.abs(p.entry - p.initialStop);
  if (!closed) {
    const moved = (p.side === "LONG" ? p.stop - notifiedStop : notifiedStop - p.stop) / risk;
    if (moved >= STOP_NOTIFY_R) {
      const lockedR = (p.side === "LONG" ? p.stop - p.entry : p.entry - p.stop) / risk;
      messages.push(buildSwingEventMessage(doc.symbol, doc.side, { type: "trail", stop: p.stop, lockedR }));
      notifiedStop = p.stop;
    }
  }

  const netR = closed ? p.realizedR - costR(p, cfg) : null;
  await SwingSignal.updateOne(
    { _id: doc._id },
    {
      stop: p.stop,
      tp1Hit: p.tp1Hit,
      best: p.best,
      realizedR: p.realizedR,
      remaining: p.remaining,
      lastBarTime: new Date(lastBar),
      notifiedStop,
      ...(closed
        ? { status: "closed", exitPrice: closed.price, exitReason: closed.reason, resultR: netR, closedAt: new Date() }
        : {}),
    },
  );

  if (closed) {
    const text = buildSwingEventMessage(doc.symbol, doc.side, closed, netR!);
    messages.push(text);
    if (netR! > 0) results.push(text);
  }
  for (const m of messages) await notify(doc, m, errors);
  if (telegramOn(strategy)) for (const m of results) await sendResultPost(m);
  return closed !== null;
}

async function universe(): Promise<string[]> {
  const [tickers, crypto] = await Promise.all([getAll24hrTickers("futures"), getCryptoFuturesSymbols()]);
  return tickers
    .filter((t) => isScannableSymbol(t.symbol) && crypto.has(t.symbol))
    .sort((a, b) => b.quoteVolume - a.quoteVolume)
    .slice(0, UNIVERSE_SIZE)
    .map((t) => t.symbol);
}

export interface SwingRunResult {
  scanned: number;
  newSignals: number;
  sent: number;
  updated: number;
}

/**
 * Har 4H yopilishidan keyingi birinchi chaqiruvda ishlaydi (5 daqiqalik cron): ochiq pozitsiyalarni
 * yangilaydi, keyin top 40 coinda yangi breakout qidiradi. Qolgan chaqiruvlarda hech narsa qilmaydi.
 */
export async function runSwingCycle(errors: string[], now: number = Date.now()): Promise<SwingRunResult> {
  const barTime = new Date(lastClosedBar(now));
  try {
    await SwingScan.create({ barTime });
  } catch (error) {
    if ((error as { code?: number }).code === 11000) return { scanned: 0, newSignals: 0, sent: 0, updated: 0 };
    throw error;
  }

  try {
    const open = await SwingSignal.find({ status: "open" });
    const symbols = [...new Set([...open.map((d) => d.symbol), ...(await universe())])];
    const data = new Map<string, Candle[]>();
    await runPool(symbols, 6, async (s) => {
      try {
        data.set(s, (await getKlines(s, "4h", BARS, "futures")).filter((c) => c.closeTime <= now));
      } catch (error) {
        errors.push(`Swing ${s}: ${error instanceof Error ? error.message : String(error)}`);
      }
      return null;
    });

    let updated = 0;
    const busy = new Set<string>();
    for (const doc of open) {
      const candles = data.get(doc.symbol);
      busy.add(doc.symbol); // yopilgan sham — xuddi backtestdagidek, shu shamda qayta kirilmaydi
      if (!candles?.length) continue;
      if (await advance(doc, candles, errors)) updated += 1;
    }

    let newSignals = 0;
    let sent = 0;
    const scans: { strategy: Strategy; detect: (c: Candle[], i: number) => SwingEntry | null }[] = [
      {
        strategy: "breakout",
        detect: (c, i) => detectBreakout(c, i, atrSeries(c, SWING_CONFIG.atrLen), emaSeries(c, SWING_CONFIG.trendEma)),
      },
      ...(env.PULLBACK_SHORT_ENABLED
        ? [{ strategy: "pullback_short" as const, detect: (c: Candle[], i: number) => detectPullbackShort(c, i, pullbackSeries(c)) }]
        : []),
    ];
    for (const { strategy, detect } of scans) {
      const cfg = configOf(strategy);
      // Har strategiyaning o'z limiti; eski hujjatlarda strategy yo'q → breakout.
      let openCount = await SwingSignal.countDocuments(
        strategy === "breakout" ? { status: "open", strategy: { $ne: "pullback_short" } } : { status: "open", strategy },
      );
      for (const s of symbols) {
        if (openCount >= cfg.maxOpen) break;
        const c = data.get(s);
        // Bitta coinda bitta ochiq pozitsiya (ikkala strategiya bo'yicha): (symbol, barTime) unikal.
        if (busy.has(s) || !c || c.length < BARS - 1 || c.at(-1)!.openTime !== barTime.getTime()) continue;
        const e = detect(c, c.length - 1);
        if (!e) continue;
        let doc;
        try {
          doc = await SwingSignal.create({
            symbol: s,
            strategy,
            side: e.side,
            barTime,
            level: e.level,
            atr: e.atr,
            entry: e.entry,
            initialStop: e.stop,
            stop: e.stop,
            tp1: e.tp1,
            best: e.entry,
            lastBarTime: barTime,
            notifiedStop: e.stop,
          });
        } catch (error) {
          if ((error as { code?: number }).code === 11000) continue;
          throw error;
        }
        busy.add(s);
        openCount += 1;
        newSignals += 1;
        if (!telegramOn(strategy)) continue;
        try {
          const text = strategy === "pullback_short" ? buildPullbackShortEntryMessage(s, e) : buildSwingEntryMessage(s, e);
          const id = await sendTelegramMessage(text, { topic: "futures" });
          await SwingSignal.updateOne({ _id: doc._id }, { telegramMessageId: id });
          sent += 1;
        } catch (error) {
          errors.push(`Swing TG ${s}: ${error instanceof Error ? error.message : String(error)}`);
        }
      }
    }
    return { scanned: symbols.length, newSignals, sent, updated };
  } catch (error) {
    // Keyingi cron qayta urinsin.
    await SwingScan.deleteOne({ barTime }).catch(() => undefined);
    throw error;
  }
}
