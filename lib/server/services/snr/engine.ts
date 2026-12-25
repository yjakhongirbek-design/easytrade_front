/**
 * Malaysian SNR (sof mantiq, backtest va live bir xil).
 *
 * Darajalar sham TANASIDAN (yopilish narxlari chizig'idan), soyadan emas:
 * - A-level (resistance): yopilishlar chizig'idagi cho'qqi — close[j] > close[j−1] va close[j] > close[j+1].
 * - V-level (support): yopilishlar chizig'idagi chuqurlik.
 * Fresh: daraja hosil bo'lgach narx undan kamida `minAwayAtr` × ATR uzoqlashgan va hali soya bilan tegilmagan.
 * Kirish: fresh darajaga BIRINCHI tegishda limit (A — SHORT, V — LONG). Tegilgan daraja "unfresh" bo'ladi.
 * SL: darajadan `slAtr` × ATR narida. Chiqish — swing engine'dagi kabi (TP1 + trailing yoki fiks RR).
 */
import type { Candle } from "../../types/index";
import type { SwingEntry, SwingSide } from "../swing/engine";

export interface SnrConfig {
  /** Daraja hosil bo'lgach narx shuncha ATR uzoqlashishi shart (aks holda shovqin). */
  minAwayAtr: number;
  /** SL darajadan shuncha ATR narida. */
  slAtr: number;
  /** Daraja shuncha shamdan keyin eskiradi. */
  maxAgeBars: number;
  /** 0 = yo'q; aks holda LONG faqat close > EMA, SHORT faqat close < EMA (tegishdan oldingi sham). */
  trendEma: number;
  /** Kirish riski (R) shundan kichik bo'lsa (ATR ulushi) — o'tkaziladi. */
  tp1R: number;
}

export const SNR_CONFIG: SnrConfig = {
  minAwayAtr: 2,
  slAtr: 1,
  maxAgeBars: 300,
  trendEma: 0,
  tp1R: 2,
};

export interface SnrLevel {
  side: SwingSide; // kirish tomoni: A-level → SHORT, V-level → LONG
  price: number;
  /** Daraja shami indeksi (j). */
  formedAt: number;
  /** Hosil bo'lgandagi ATR. */
  atr: number;
  /** Darajadan eng uzoq ketgan masofa (narx). */
  away: number;
  fresh: boolean;
}

/**
 * `i`-sham yopilgach yangi daraja tasdiqlanadimi (j = i − 1 yopilishlar cho'qqisi/chuqurligi).
 */
export function confirmLevel(c: Candle[], i: number, atr: number[]): SnrLevel | null {
  const j = i - 1;
  if (j < 1 || !(atr[j]! > 0)) return null;
  const a = c[j - 1]!.close;
  const b = c[j]!.close;
  const d = c[i]!.close;
  if (b > a && b > d) return { side: "SHORT", price: b, formedAt: j, atr: atr[j]!, away: 0, fresh: true };
  if (b < a && b < d) return { side: "LONG", price: b, formedAt: j, atr: atr[j]!, away: 0, fresh: true };
  return null;
}

/**
 * Bitta sham bo'yicha darajalarni yangilaydi va birinchi to'g'ri tegishni qaytaradi (ko'pi bilan bitta kirish).
 * Tartib: tegish oldingi holat bo'yicha tekshiriladi (shu shamdagi uzoqlashish hisobga olinmaydi).
 */
export function touchLevels(
  levels: SnrLevel[],
  c: Candle[],
  i: number,
  atr: number[],
  ema: number[],
  cfg: SnrConfig = SNR_CONFIG,
): SwingEntry | null {
  const bar = c[i]!;
  let entry: SwingEntry | null = null;
  let bestDist = Infinity;
  const prevClose = c[i - 1]?.close ?? bar.open;
  for (const L of levels) {
    if (!L.fresh) continue;
    if (i - L.formedAt > cfg.maxAgeBars) {
      L.fresh = false;
      continue;
    }
    if (L.formedAt >= i - 1) continue; // hali tasdiqlanayotgan sham
    const short = L.side === "SHORT";
    const touched = short ? bar.high >= L.price : bar.low <= L.price;
    if (touched) {
      L.fresh = false;
      const ready = L.away >= cfg.minAwayAtr * L.atr;
      // Gap bilan daraja ortida ochilsa — limit to'ldirilmaydi deb hisoblaymiz (konservativ).
      const gapped = short ? bar.open > L.price : bar.open < L.price;
      const trendOk =
        cfg.trendEma <= 0 ||
        (Number.isFinite(ema[i - 1]!) && (short ? prevClose < ema[i - 1]! : prevClose > ema[i - 1]!));
      const dist = Math.abs(prevClose - L.price);
      if (ready && !gapped && trendOk && dist < bestDist) {
        const a = atr[i - 1]! > 0 ? atr[i - 1]! : L.atr;
        const stop = short ? L.price + cfg.slAtr * a : L.price - cfg.slAtr * a;
        const risk = Math.abs(L.price - stop);
        entry = {
          side: L.side,
          index: i,
          entry: L.price,
          stop,
          tp1: short ? L.price - cfg.tp1R * risk : L.price + cfg.tp1R * risk,
          atr: a,
          level: L.price,
        };
        bestDist = dist;
      }
      continue;
    }
    L.away = Math.max(L.away, short ? L.price - bar.low : bar.high - L.price);
  }
  return entry;
}

/** Eskirgan/ishlatilgan darajalarni tozalash (xotira uchun). */
export const pruneLevels = (levels: SnrLevel[]) => levels.filter((l) => l.fresh);
