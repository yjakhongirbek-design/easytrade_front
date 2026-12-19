import type { Candle } from "../../types/index";

/**
 * Volume profile filtri (Swing 1H): kirish va stop orasida katta hajm tuguni bo'lsin — stop "himoyalangan".
 * Backtest (42 coin, 2 yil, 0.14% xarajat, `scripts/ema-structure-backtest.ts`, VP=2):
 * −0.074R → −0.040R / savdo, ikkala coin to'plami va ikkala yilda yaxshiroq, lekin farq statistik kafolatli emas.
 */
export const STOP_NODE_FILTER = {
  /** Profil oynasi: 14 kun (1H shamlar). */
  bars: 336,
  /** Kirish–stop orasidagi eng katta tugun POC hajmining kamida shuncha ulushi bo'lsin. */
  minRatio: 0.7,
} as const;

export interface VolumeProfile {
  poc: number;
  vah: number;
  val: number;
  lo: number;
  step: number;
  vol: number[];
}

/** `t` shamgacha (u ham) oxirgi `n` sham; sham hajmi uning diapazoniga teng taqsimlanadi, value area 70%. */
export function volumeProfile(candles: Candle[], t: number, n: number, bins = 60): VolumeProfile {
  const win = candles.slice(Math.max(0, t - n + 1), t + 1);
  const lo = Math.min(...win.map((c) => c.low));
  const hi = Math.max(...win.map((c) => c.high));
  const step = (hi - lo) / bins || 1;
  const vol = new Array<number>(bins).fill(0);
  const bin = (p: number) => Math.min(bins - 1, Math.max(0, Math.floor((p - lo) / step)));
  for (const c of win) {
    const a = bin(c.low);
    const b = bin(c.high);
    for (let k = a; k <= b; k++) vol[k]! += c.volume / (b - a + 1);
  }
  const p = vol.indexOf(Math.max(...vol));
  const total = vol.reduce((x, y) => x + y, 0);
  let a = p;
  let b = p;
  let sum = vol[p]!;
  while (sum < total * 0.7 && (a > 0 || b < bins - 1)) {
    if (b >= bins - 1 || (a > 0 && vol[a - 1]! >= vol[b + 1]!)) sum += vol[--a]!;
    else sum += vol[++b]!;
  }
  return { poc: lo + (p + 0.5) * step, val: lo + a * step, vah: lo + (b + 1) * step, lo, step, vol };
}

/** Ikki narx orasidagi eng katta hajm tuguni, POC ga nisbatan (0–1). */
export function maxNodeRatio(profile: VolumeProfile, from: number, to: number): number {
  const top = Math.max(...profile.vol);
  if (!(top > 0)) return 0;
  const a = Math.min(from, to);
  const b = Math.max(from, to);
  const inside = profile.vol.filter((_, k) => {
    const mid = profile.lo + (k + 0.5) * profile.step;
    return mid >= a && mid <= b;
  });
  return Math.max(0, ...inside) / top;
}

/** Kirishdan 0.1R narida va stopgacha bo'lgan oraliqdagi eng katta tugun. */
export function stopNodeRatio(
  candles: Candle[],
  t: number,
  entry: number,
  stopLoss: number,
  bars: number = STOP_NODE_FILTER.bars,
): number {
  return maxNodeRatio(volumeProfile(candles, t, bars), entry + 0.1 * (stopLoss - entry), stopLoss);
}
