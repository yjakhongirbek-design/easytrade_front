/**
 * Volumetric Order Blocks (LuxAlgo "Price Action Concepts" style), pure, closed candles only.
 *
 * On one timeframe:
 *   - swings are confirmed pivots (`pivot` bars each side, usable from bar index + pivot + 1: no look-ahead);
 *   - a close above the last unbroken swing high = bullish break (BOS or CHoCH). The bullish OB is the candle with
 *     the lowest low between that swing and the break (the origin of the up-leg); box = its [low, high].
 *     Bearish is the mirror (highest high between the swing low and the break);
 *   - volume = the OB candle + the next 2 candles; buy/sell split from taker-buy volume (close > open fallback);
 *   - a close beyond the far edge (below bottom for bullish) mitigates the zone (it disappears);
 *   - touches = separate visits: a bar trades into the box after a bar that was fully outside it.
 * `sharePct` = the zone's volume / all ACTIVE zones' volume on this timeframe (the "(56%)" label).
 */
import type { Candle } from "../../types/index";
import { findSwings } from "../indicators";

export type ZoneTf = "1d" | "4h" | "1h" | "15m" | "5m";
export type ZoneSide = "bull" | "bear";

export interface Zone {
  tf: ZoneTf;
  side: ZoneSide;
  top: number;
  bottom: number;
  mid: number;
  volume: number;
  buyVol: number;
  sellVol: number;
  /** % of all active zones' volume on this TF. */
  sharePct: number;
  /** Index of the OB candle and of the break that created it (in the input array). */
  obIndex: number;
  breakIndex: number;
  /** "bos" = break with the prior state, "choch" = against it. */
  breakKind: "bos" | "choch";
  formedAt: number;
  /** Visits after formation (bars that traded into the box coming from outside). */
  touches: number;
  /** Close time of the last visit (null = never retested). */
  lastTouchAt: number | null;
}

export interface DetectOpts {
  pivot: number;
  /** Max active zones kept per side (newest first), like the indicator's "show last N". */
  maxPerSide?: number;
}

function volumeOf(c: Candle[], i: number): { volume: number; buyVol: number } {
  let volume = 0;
  let buyVol = 0;
  for (let k = i; k <= Math.min(c.length - 1, i + 2); k++) {
    const x = c[k]!;
    volume += x.volume;
    buyVol += x.takerBuyVolume ?? (x.close >= x.open ? x.volume : 0);
  }
  return { volume, buyVol };
}

/** All zones still active at the last candle (unmitigated), newest first per side. */
export function detectVolumetricOBs(c: Candle[], tf: ZoneTf, opts: DetectOpts): Zone[] {
  const { pivot } = opts;
  const maxPerSide = opts.maxPerSide ?? 6;
  const n = c.length;
  if (n < pivot * 2 + 3) return [];
  const { highs, lows } = findSwings(c, pivot);
  let hi = 0;
  let lo = 0;
  let curHigh: { index: number; price: number } | null = null;
  let curLow: { index: number; price: number } | null = null;
  let highBroken = false;
  let lowBroken = false;
  let state = 0;
  const zones: Zone[] = [];
  const alive: Zone[] = [];
  // Per zone: was the previous bar fully outside the box? (touch = outside → inside transition)
  const outside = new Map<Zone, boolean>();

  for (let i = 0; i < n; i++) {
    const bar = c[i]!;
    // Mitigation + touches for zones formed before this bar.
    for (let z = alive.length - 1; z >= 0; z--) {
      const zone = alive[z]!;
      if (zone.breakIndex >= i) continue;
      const mitigated = zone.side === "bull" ? bar.close < zone.bottom : bar.close > zone.top;
      if (mitigated) {
        alive.splice(z, 1);
        outside.delete(zone);
        continue;
      }
      const inside = zone.side === "bull" ? bar.low <= zone.top : bar.high >= zone.bottom;
      if (inside && outside.get(zone)) {
        zone.touches += 1;
        zone.lastTouchAt = bar.closeTime;
      }
      outside.set(zone, !inside);
    }

    while (hi < highs.length && highs[hi]!.index + pivot < i) {
      curHigh = highs[hi]!;
      highBroken = false;
      hi += 1;
    }
    while (lo < lows.length && lows[lo]!.index + pivot < i) {
      curLow = lows[lo]!;
      lowBroken = false;
      lo += 1;
    }
    if (curHigh && !highBroken && bar.close > curHigh.price) {
      let j = curHigh.index;
      for (let k = curHigh.index; k <= i; k++) if (c[k]!.low < c[j]!.low) j = k;
      const ob = c[j]!;
      const v = volumeOf(c, j);
      const zone: Zone = {
        tf, side: "bull", top: ob.high, bottom: ob.low, mid: (ob.high + ob.low) / 2,
        volume: v.volume, buyVol: v.buyVol, sellVol: v.volume - v.buyVol, sharePct: 0,
        obIndex: j, breakIndex: i, breakKind: state === -1 ? "choch" : "bos", formedAt: bar.closeTime,
        touches: 0, lastTouchAt: null,
      };
      zones.push(zone);
      alive.push(zone);
      outside.set(zone, bar.low > zone.top);
      state = 1;
      highBroken = true;
    }
    if (curLow && !lowBroken && bar.close < curLow.price) {
      let j = curLow.index;
      for (let k = curLow.index; k <= i; k++) if (c[k]!.high > c[j]!.high) j = k;
      const ob = c[j]!;
      const v = volumeOf(c, j);
      const zone: Zone = {
        tf, side: "bear", top: ob.high, bottom: ob.low, mid: (ob.high + ob.low) / 2,
        volume: v.volume, buyVol: v.buyVol, sellVol: v.volume - v.buyVol, sharePct: 0,
        obIndex: j, breakIndex: i, breakKind: state === 1 ? "choch" : "bos", formedAt: bar.closeTime,
        touches: 0, lastTouchAt: null,
      };
      zones.push(zone);
      alive.push(zone);
      outside.set(zone, bar.high < zone.bottom);
      state = -1;
      lowBroken = true;
    }
  }

  const bull = alive.filter((z) => z.side === "bull").sort((a, b) => b.breakIndex - a.breakIndex).slice(0, maxPerSide);
  const bear = alive.filter((z) => z.side === "bear").sort((a, b) => b.breakIndex - a.breakIndex).slice(0, maxPerSide);
  const out = [...bull, ...bear];
  const total = out.reduce((s, z) => s + z.volume, 0);
  for (const z of out) z.sharePct = total > 0 ? (z.volume / total) * 100 : 0;
  return out;
}
