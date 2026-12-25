import { fmtPrice } from "../../signal-engine/telegram-format";
import { PULLBACK_SHORT_CONFIG, SWING_CONFIG, type SwingEntry, type SwingEvent } from "./engine";

const H4 = 4 * 3_600_000;

const coin = (symbol: string) => (symbol.endsWith("USDT") ? symbol.slice(0, -4) : symbol);
const pctMove = (from: number, to: number) => `${to >= from ? "+" : ""}${(((to - from) / from) * 100).toFixed(2)}%`;
const r2 = (x: number) => `${x >= 0 ? "+" : ""}${x.toFixed(2)}R`;

/** Oxirgi YOPILGAN 4H shamning ochilish vaqti. */
export function lastClosedBar(now: number): number {
  return Math.floor(now / H4) * H4 - H4;
}

// ───────────── Telegram matnlari (sof) ─────────────

export function buildSwingEntryMessage(symbol: string, e: SwingEntry, cfg = SWING_CONFIG): string {
  const long = e.side === "LONG";
  const slPct = Math.abs(e.entry - e.stop) / e.entry;
  const sizePct = cfg.riskPct / slPct; // % kapital: (risk%/100) / SL masofasi × 100
  const days = Math.round((cfg.lookbackBars * 4) / 24);
  return [
    `${long ? "🟢" : "🔴"} <b>SWING 4H · ${e.side} #${coin(symbol)}</b>`,
    `<i>${days} kunlik eng ${long ? "yuqori" : "past"} narx (${fmtPrice(e.level)}) yorildi — 4H sham ${long ? "tepada" : "pastda"} yopildi.</i>`,
    "",
    `Kirish: <code>${fmtPrice(e.entry)}</code> (bozor narxi)`,
    `SL: <code>${fmtPrice(e.stop)}</code> (${pctMove(e.entry, e.stop)}) · ${cfg.slAtr} ATR`,
    `TP1: <code>${fmtPrice(e.tp1)}</code> (${pctMove(e.entry, e.tp1)}) · ${cfg.tp1R}R — pozitsiyaning ${Math.round(cfg.tp1Frac * 100)}% yopiladi`,
    `Qolgani: trailing stop (eng yaxshi narxdan ${cfg.trailAtr} ATR) — trend tugaguncha ushlanadi. Yangi stop shu xabarga javob bo'lib keladi.`,
    "",
    `Risk: kapitalning ${cfg.riskPct}% → pozitsiya ≈ kapitalning ${sizePct.toFixed(0)}% (notional). Bir vaqtda ko'pi bilan ${cfg.maxOpen} ta.`,
    `<i>Backtest 2022–2026 (60 coin): WR ~35%, o'rtacha +0.1R, har yili plyus. Ko'p savdo SL da yopiladi — foyda katta trendlardan keladi.</i>`,
  ].join("\n");
}

export function buildPullbackShortEntryMessage(symbol: string, e: SwingEntry, cfg = PULLBACK_SHORT_CONFIG): string {
  const slPct = Math.abs(e.entry - e.stop) / e.entry;
  const sizePct = cfg.riskPct / slPct;
  return [
    `🔴 <b>TREND SHORT 4H #${coin(symbol)}</b>`,
    `<i>Downtrend (EMA50 &lt; EMA200, pasaymoqda): narx EMA20 (${fmtPrice(e.level)}) ga qaytdi va pastda yopildi. Volatillik yuqori emas.</i>`,
    "",
    `Kirish: <code>${fmtPrice(e.entry)}</code> (bozor narxi)`,
    `SL: <code>${fmtPrice(e.stop)}</code> (${pctMove(e.entry, e.stop)}) · ${cfg.slAtr} ATR`,
    `TP yo'q: trailing stop (eng past narxdan ${cfg.trailAtr} ATR) — trend tugaguncha ushlanadi. Yangi stop shu xabarga javob bo'lib keladi.`,
    "",
    `Risk: kapitalning ${cfg.riskPct}% → pozitsiya ≈ kapitalning ${sizePct.toFixed(0)}% (notional). Bir vaqtda ko'pi bilan ${cfg.maxOpen} ta.`,
    `<i>Backtest 2022–2026 (60 coin): WR ~40%, PF 1.34, har yili plyus.</i>`,
  ].join("\n");
}

export function buildSwingEventMessage(symbol: string, side: string, ev: SwingEvent | { type: "trail"; stop: number; lockedR: number }, netR?: number): string {
  const tag = `#${coin(symbol)} ${side}`;
  if (ev.type === "tp1") {
    return `✅ <b>TP1</b> ${tag}: ${fmtPrice(ev.price)} (${r2(ev.r)}) — ${Math.round(SWING_CONFIG.tp1Frac * 100)}% yopildi. Qolgani trailing stop bilan davom etadi.`;
  }
  if (ev.type === "trail") {
    return `🔁 <b>Stopni ko'chiring</b> ${tag}: yangi stop <code>${fmtPrice(ev.stop)}</code> (qolgan qism uchun ${r2(ev.lockedR)} qulflangan).`;
  }
  const emoji = (netR ?? ev.totalR) > 0 ? "🏁" : "❌";
  const why = ev.reason === "sl" ? "SL" : "trailing stop";
  return `${emoji} <b>Yopildi</b> ${tag}: ${why} ${fmtPrice(ev.price)}. Natija: <b>${r2(netR ?? ev.totalR)}</b> (xarajat bilan).`;
}
