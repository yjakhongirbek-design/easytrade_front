/**
 * Swing strategiya (4H, o'rta muddat: bir necha kundan haftalargacha) — sof mantiq, backtest va live bir xil.
 *
 * Kirish: 4H sham oxirgi `lookbackBars` (84 = 14 kun) shamning eng yuqorisidan YUQORIDA yopilsa — LONG
 *   (eng pastidan PASTDA — SHORT). Faqat birinchi yorilish (oldingi sham hali daraja ichida).
 * SL: kirish − `slAtr` (3) × ATR(14).
 * Chiqish: `tp1R` (1.5R) da pozitsiyaning yarmi yopiladi; qolgani keng ATR trailing (eng yaxshi narxdan
 *   `trailAtr` = 5 × ATR) bilan trend tugaguncha yuradi. Erta breakeven va time stop yo'q.
 *
 * Backtest (2026-12-10, `npm run backtest:swing`): 60 ta 2022-01 dan beri savdodagi Binance perp, 4H,
 *   0.08%/tomon xarajat + haqiqiy funding, IS 2022-01..2024-06 / OOS 2024-07..2026-12.
 *   A (top 30) IS +0.08R / OOS +0.14R, B (31–60) IS +0.16R / OOS +0.09R har savdoga; LONG va SHORT ikkalasi +.
 *   Portfel (max 10 ochiq): 2114 savdo, +162R, PF 1.16, maxDD 55R; yillar 2022..2026: +22 +24 +52 +28 +36R.
 *   Plato: lookback 63/84/126, trail 5–7 ATR, TP1 variantlari, 2× xarajat — hammasi +.
 *   Yo'qotadigan variantlar: 7 kunlik (L42) tor stop'lar (2–2.5 ATR) — ~0R; faqat LONG — IS'da minus.
 *   Ogohlantirish: survivorship (faqat hozir savdodagi coinlar). WR ~35% — ketma-ket SL lar normal.
 */
import type { Candle } from "../../types/index";

export type SwingSide = "LONG" | "SHORT";

export interface SwingConfig {
  lookbackBars: number;
  atrLen: number;
  slAtr: number;
  trailAtr: number;
  tp1R: number;
  tp1Frac: number;
  /** Trailing TP1 dan keyin boshlanadimi (aks holda kirishdan boshlab). */
  trailAfterTp1: boolean;
  /** 0 = trend filtri yo'q. Aks holda LONG faqat close > EMA, SHORT faqat close < EMA. */
  trendEma: number;
  allowShort: boolean;
  /** Bir vaqtda ochiq pozitsiyalar chegarasi (portfel). */
  maxOpen: number;
  /** Bir tomon xarajati (taker + slippage), kasr. */
  costPerSide: number;
  /** Breakout shami hajmi / oldingi `lookbackBars` o'rtacha hajmi ≥ shu (0 = filtr yo'q). */
  minVolRatio: number;
  /** Siqilish: (lookback high − low) / ATR ≤ shu (0 = filtr yo'q). */
  maxRangeAtr: number;
  /** Bitta savdoga kapital riski, % (Telegram xabari uchun; max 10 ochiq → jami ≤ 5%). */
  riskPct: number;
}

export const SWING_CONFIG: SwingConfig = {
  lookbackBars: 84,
  atrLen: 14,
  slAtr: 3,
  trailAtr: 5,
  tp1R: 1.5,
  tp1Frac: 0.5,
  trailAfterTp1: false,
  trendEma: 0,
  allowShort: true,
  maxOpen: 10,
  costPerSide: 0.0008,
  minVolRatio: 0,
  maxRangeAtr: 0,
  riskPct: 0.5,
};

export function atrSeries(c: Candle[], len: number): number[] {
  const out = new Array<number>(c.length).fill(NaN);
  // Wilder: birinchi qiymat — 1..len TR o'rtachasi, keyin silliqlash.
  let sum = 0;
  let atr = NaN;
  for (let i = 1; i < c.length; i++) {
    const tr = Math.max(c[i]!.high - c[i]!.low, Math.abs(c[i]!.high - c[i - 1]!.close), Math.abs(c[i]!.low - c[i - 1]!.close));
    if (i <= len) {
      sum += tr;
      if (i === len) out[i] = atr = sum / len;
      continue;
    }
    atr = (atr * (len - 1) + tr) / len;
    out[i] = atr;
  }
  return out;
}

export function emaSeries(c: Candle[], len: number): number[] {
  const out = new Array<number>(c.length).fill(NaN);
  if (len <= 0) return out;
  const k = 2 / (len + 1);
  let e = NaN;
  for (let i = 0; i < c.length; i++) {
    e = Number.isNaN(e) ? c[i]!.close : c[i]!.close * k + e * (1 - k);
    if (i >= len - 1) out[i] = e;
  }
  return out;
}

export interface SwingEntry {
  side: SwingSide;
  /** Signal shami indeksi (yopilgan). */
  index: number;
  entry: number;
  stop: number;
  tp1: number;
  atr: number;
  /** Yorilgan daraja (7 kunlik high/low). */
  level: number;
}

/** `i`-sham (yopilgan) da breakout bormi. Indikatorlar oldindan hisoblangan bo'lishi kerak. */
export function detectBreakout(
  c: Candle[],
  i: number,
  atr: number[],
  ema: number[],
  cfg: SwingConfig = SWING_CONFIG,
): SwingEntry | null {
  if (i < cfg.lookbackBars || !(atr[i]! > 0)) return null;
  let hi = -Infinity;
  let lo = Infinity;
  let vol = 0;
  for (let j = i - cfg.lookbackBars; j < i; j++) {
    hi = Math.max(hi, c[j]!.high);
    lo = Math.min(lo, c[j]!.low);
    vol += c[j]!.volume;
  }
  const close = c[i]!.close;
  const prev = c[i - 1]!.close;
  const a = atr[i]!;
  if (cfg.minVolRatio > 0 && !(c[i]!.volume >= cfg.minVolRatio * (vol / cfg.lookbackBars))) return null;
  if (cfg.maxRangeAtr > 0 && (hi - lo) / a > cfg.maxRangeAtr) return null;
  const trendOk = (side: SwingSide) =>
    cfg.trendEma <= 0 || (Number.isFinite(ema[i]!) && (side === "LONG" ? close > ema[i]! : close < ema[i]!));
  // Faqat birinchi yorilish: oldingi sham hali daraja ichida yopilgan.
  if (close > hi && prev <= hi && trendOk("LONG")) {
    const stop = close - cfg.slAtr * a;
    return { side: "LONG", index: i, entry: close, stop, tp1: close + cfg.tp1R * (close - stop), atr: a, level: hi };
  }
  if (cfg.allowShort && close < lo && prev >= lo && trendOk("SHORT")) {
    const stop = close + cfg.slAtr * a;
    return { side: "SHORT", index: i, entry: close, stop, tp1: close - cfg.tp1R * (stop - close), atr: a, level: lo };
  }
  return null;
}

/** Ochiq pozitsiya holati (live'da Mongo'da saqlanadi). */
export interface SwingPosition {
  side: SwingSide;
  entry: number;
  /** Boshlang'ich SL — 1R shu bo'yicha. */
  initialStop: number;
  stop: number;
  tp1: number;
  tp1Hit: boolean;
  /** Kirishdan beri eng yaxshi narx (LONG — eng yuqori, SHORT — eng past). */
  best: number;
  /** Shu paytgacha yopilgan qism bo'yicha yig'ilgan R (xarajatsiz). */
  realizedR: number;
  /** Ochiq qolgan ulush (1 → 1 − tp1Frac → 0). */
  remaining: number;
}

export type SwingEvent =
  | { type: "tp1"; price: number; r: number }
  | { type: "stop"; price: number; r: number; totalR: number; reason: "sl" | "trail" };

export function openPosition(e: SwingEntry): SwingPosition {
  return {
    side: e.side,
    entry: e.entry,
    initialStop: e.stop,
    stop: e.stop,
    tp1: e.tp1,
    tp1Hit: false,
    best: e.entry,
    realizedR: 0,
    remaining: 1,
  };
}

const rOf = (p: SwingPosition, price: number) =>
  ((p.side === "LONG" ? price - p.entry : p.entry - price) / Math.abs(p.entry - p.initialStop));

/**
 * Bitta yopilgan sham bo'yicha pozitsiyani yangilaydi (joyida o'zgartiradi). Konservativ tartib:
 * avval SL (sham ichida qaysi biri oldin bo'lganini bilmaymiz), keyin TP1, oxirida trailing yangilanadi
 * (yangi stop KEYINGI shamdan amal qiladi).
 */
export function stepPosition(p: SwingPosition, bar: Candle, atr: number, cfg: SwingConfig = SWING_CONFIG): SwingEvent[] {
  const events: SwingEvent[] = [];
  if (p.remaining <= 0) return events;
  const long = p.side === "LONG";

  const stopHit = long ? bar.low <= p.stop : bar.high >= p.stop;
  if (stopHit) {
    // Gap bo'lsa — ochilish narxida.
    const price = long ? Math.min(bar.open, p.stop) : Math.max(bar.open, p.stop);
    p.realizedR += p.remaining * rOf(p, price);
    p.remaining = 0;
    events.push({ type: "stop", price, r: rOf(p, price), totalR: p.realizedR, reason: p.stop === p.initialStop ? "sl" : "trail" });
    return events;
  }

  if (!p.tp1Hit && (long ? bar.high >= p.tp1 : bar.low <= p.tp1)) {
    const price = long ? Math.max(bar.open, p.tp1) : Math.min(bar.open, p.tp1);
    const frac = Math.min(cfg.tp1Frac, p.remaining);
    p.realizedR += frac * rOf(p, price);
    p.remaining -= frac;
    p.tp1Hit = true;
    events.push({ type: "tp1", price, r: rOf(p, price) });
    if (p.remaining <= 1e-9) {
      p.remaining = 0;
      events.push({ type: "stop", price, r: rOf(p, price), totalR: p.realizedR, reason: "trail" });
      return events;
    }
  }

  p.best = long ? Math.max(p.best, bar.high) : Math.min(p.best, bar.low);
  if (Number.isFinite(atr) && atr > 0 && (!cfg.trailAfterTp1 || p.tp1Hit)) {
    const trail = long ? p.best - cfg.trailAtr * atr : p.best + cfg.trailAtr * atr;
    p.stop = long ? Math.max(p.stop, trail) : Math.min(p.stop, trail);
  }
  return events;
}

/** Ikki tomon xarajati R da (narxga nisbatan). */
export const costR = (p: Pick<SwingPosition, "entry" | "initialStop">, cfg: SwingConfig = SWING_CONFIG) =>
  (2 * cfg.costPerSide * p.entry) / Math.abs(p.entry - p.initialStop);

// ───────────── Trend pullback SHORT (paper) ─────────────
/**
 * Downtrendga qo'shilish: EMA50 < EMA200 va EMA50 6 sham ichida pasaygan. 4H sham EMA20 ga tegadi
 * (high ≥ EMA20), lekin EMA20 dan PASTDA yopiladi va EMA50 ni buzmaydi (high < EMA50); oldingi sham
 * EMA20 dan to'liq pastda edi (bitta pullback — bitta kirish). Volatillik yuqori emas: ATR% oxirgi
 * 540 sham (90 kun) ichidagi persentili ≤ 0.6. SL 3 ATR, eng yaxshi narxdan 5 ATR trailing, TP yo'q.
 *
 * Backtest (2026-12-19, `npx tsx lib/server/scripts/trend-join-backtest.ts short`): 60 perp, 4H,
 *   2022-01..2026-12, 0.08%/tomon + funding, max 10 ochiq: 1289 savdo, +194R, PF 1.34, maxDD 66R, WR 40%;
 *   yillar +43/+40/+41/+29/+41R; A/B × IS/OOS hammasi +. LONG tomoni (xuddi shu qoidalar) har ikki davrda −.
 *   Volatillik filtri ozgina yordam beradi (filtrsiz +185R); asosiy edge — tomon (altlar USDT ga nisbatan qadrsizlanadi).
 */
export const PULLBACK_SHORT_CONFIG: SwingConfig = {
  ...SWING_CONFIG,
  slAtr: 3,
  trailAtr: 5,
  tp1R: 0, // TP yo'q — tp1 narxi 0, hech qachon tegmaydi
  allowShort: true,
};
export const PULLBACK_VOL_WINDOW = 540;
export const PULLBACK_MAX_VOL_PCT = 0.6;

/** ATR/close ning oldingi `win` sham ichidagi persentili (0..1), `i` uchun. */
export function volPercentileAt(c: Candle[], atr: number[], i: number, win = PULLBACK_VOL_WINDOW): number {
  if (i < win || !(atr[i]! > 0)) return NaN;
  const v = atr[i]! / c[i]!.close;
  let below = 0;
  let n = 0;
  for (let k = i - win; k < i; k++) {
    const w = atr[k]! / c[k]!.close;
    if (!Number.isFinite(w)) continue;
    n++;
    if (w < v) below++;
  }
  return n ? below / n : NaN;
}

export interface PullbackSeries {
  atr: number[];
  e20: number[];
  e50: number[];
  e200: number[];
}

export function pullbackSeries(c: Candle[], cfg: SwingConfig = PULLBACK_SHORT_CONFIG): PullbackSeries {
  return { atr: atrSeries(c, cfg.atrLen), e20: emaSeries(c, 20), e50: emaSeries(c, 50), e200: emaSeries(c, 200) };
}

/** `i`-sham (yopilgan) da trend pullback SHORT bormi. */
export function detectPullbackShort(
  c: Candle[],
  i: number,
  s: PullbackSeries,
  cfg: SwingConfig = PULLBACK_SHORT_CONFIG,
): SwingEntry | null {
  if (i < 7) return null;
  const x = c[i]!;
  const p = c[i - 1]!;
  const { atr, e20, e50, e200 } = s;
  if (!(atr[i]! > 0) || !Number.isFinite(e200[i]!) || !Number.isFinite(e50[i - 6]!)) return null;
  if (!(e50[i]! < e200[i]! && e50[i]! < e50[i - 6]!)) return null;
  if (!(x.high >= e20[i]! && x.close < e20[i]! && x.high < e50[i]! && p.high < e20[i - 1]!)) return null;
  const vp = volPercentileAt(c, atr, i);
  if (!Number.isFinite(vp) || vp > PULLBACK_MAX_VOL_PCT) return null;
  const a = atr[i]!;
  return { side: "SHORT", index: i, entry: x.close, stop: x.close + cfg.slAtr * a, tp1: 0, atr: a, level: e20[i]! };
}
