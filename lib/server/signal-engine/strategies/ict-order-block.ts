/**
 * 9. ICT Order Block (Dec 2026). Chosen by `scripts/ict-research.ts`: plain OBs, S/R bounce/flip, breakers and OTE all
 * lost after costs on every coin; the one ingredient that kept helping was a LIQUIDITY SWEEP before the break, with
 * an FVG in the displacement and the 4H trend behind it. On 15m (long described; short is the mirror):
 *   1. BOS: the last closed bar closes above the last confirmed 15m pivot high (k = pivotK), for the first time.
 *   2. Leg origin = lowest low between that pivot and the break; displacement (leg height) ≥ minDispAtr × ATR(15m).
 *   3. Sweep: the origin took out the previous pivot low and a bar closed back above it (liquidity grab).
 *   4. FVG: at least one bullish 3-candle gap inside the leg.
 *   5. 4H trend: close above EMA200 and EMA50 rising (same as the research `h4 with`).
 *   6. OB = last bearish candle at/just before the origin. LIMIT order at its high (proximal edge), valid expiryMin.
 * SL = min(OB low, origin) − slBufferAtr × ATR. TP1 = tp1R, TP2 = tp2R (research: 3R fixed was best).
 * Runs as a resting limit: `limitOrder: true` skips the anti-late "price ran past the zone" check.
 */
import type { Candle } from "../../types/index";
import { last } from "../indicators";
import type { Direction, Signal, Strategy, StrategyInput } from "../types";
import { buildEntry, round, sign } from "./helpers";

interface Pivot {
  i: number;
  price: number;
}

/** Pivots with k bars each side, confirmed by bar `upTo` (index i + k ≤ upTo). */
export function pivots15(c: Candle[], k: number, from: number, upTo: number): { hi: Pivot[]; lo: Pivot[] } {
  const hi: Pivot[] = [];
  const lo: Pivot[] = [];
  for (let i = Math.max(k, from); i + k <= upTo; i++) {
    let h = true;
    let l = true;
    for (let j = 1; j <= k && (h || l); j++) {
      if (c[i - j]!.high >= c[i]!.high || c[i + j]!.high > c[i]!.high) h = false;
      if (c[i - j]!.low <= c[i]!.low || c[i + j]!.low < c[i]!.low) l = false;
    }
    if (h) hi.push({ i, price: c[i]!.high });
    if (l) lo.push({ i, price: c[i]!.low });
  }
  return { hi, lo };
}

function evaluate(_symbol: string, input: StrategyInput): Signal | null {
  const { data, ind, cfg } = input;
  const p = cfg.strategies.ict_order_block;
  const c = data.c15m;
  const n = c.length;
  if (n < p.lookbackBars + 10) return null;
  const t = n - 1;
  const atr = last(ind.m15.atr);
  if (!(atr > 0)) return null;
  const cur = c[t]!;
  if (p.sessionUtc) {
    const h = new Date(cur.closeTime).getUTCHours();
    if (h < p.sessionUtc[0] || h >= p.sessionUtc[1]) return null;
  }

  // 4H trend: close vs EMA200, EMA50 slope over 5 bars.
  const h4 = data.c4h;
  const e50 = ind.h4.emaFast;
  const e200 = ind.h4.emaSlow;
  const m = h4.length - 1;
  if (m < 6 || !Number.isFinite(e200[m]!) || !Number.isFinite(e50[m - 5]!)) return null;
  const above = h4[m]!.close > e200[m]! ? 1 : -1;
  const rising = e50[m]! > e50[m - 5]! ? 1 : -1;
  const trend = above === rising ? above : 0;
  if (trend === 0) return null;
  const d: Direction = trend === 1 ? "long" : "short";
  const s = sign(d);

  const { hi, lo } = pivots15(c, p.pivotK, t - p.lookbackBars, t);
  const piv = (s === 1 ? hi : lo).at(-1);
  if (!piv) return null;
  const lvl = piv.price;
  // 1. Fresh first break of that pivot.
  if (!(s * (cur.close - lvl) > 0 && s * (c[t - 1]!.close - lvl) <= 0)) return null;
  for (let i = piv.i + 1; i < t - 1; i++) if (s * (c[i]!.close - lvl) > 0) return null;

  // 2. Leg origin and displacement.
  let j = piv.i;
  for (let i = piv.i; i <= t; i++) if (s === 1 ? c[i]!.low < c[j]!.low : c[i]!.high > c[j]!.high) j = i;
  const origin = s === 1 ? c[j]!.low : c[j]!.high;
  let legExt = s === 1 ? -Infinity : Infinity;
  for (let i = j; i <= t; i++) legExt = s === 1 ? Math.max(legExt, c[i]!.high) : Math.min(legExt, c[i]!.low);
  const disp = Math.abs(legExt - origin) / atr;
  if (disp < p.minDispAtr) return null;

  // 3. Sweep of the previous opposite pivot.
  const oppAll = (s === 1 ? lo : hi).filter((x) => x.i < j);
  const opp = oppAll.at(-1);
  if (!opp) return null;
  // "equal": the swept pivot has an older twin within eqTolAtr (EQL/EQH); the sweep must clear the more extreme one.
  let sweptLevel = opp.price;
  if (p.sweepMode === "equal") {
    const twin = oppAll.slice(0, -1).reverse().find((x) => Math.abs(x.price - opp.price) <= p.eqTolAtr * atr);
    if (!twin) return null;
    sweptLevel = s === 1 ? Math.min(twin.price, opp.price) : Math.max(twin.price, opp.price);
  }
  const tookIt = s * (origin - sweptLevel) < 0;
  const closedBack = s * (c[j]!.close - opp.price) > 0 || (j + 1 <= t && s * (c[j + 1]!.close - opp.price) > 0);
  if (!(tookIt && closedBack)) return null;

  // 4. FVG inside the leg (lastFvgEdge = proximal edge of the newest one: its far side from the origin).
  let fvgs = 0;
  let lastFvgEdge: number | null = null;
  for (let i = j + 1; i + 1 <= t; i++) {
    if (s === 1 ? c[i + 1]!.low > c[i - 1]!.high : c[i + 1]!.high < c[i - 1]!.low) {
      fvgs++;
      lastFvgEdge = s === 1 ? c[i + 1]!.low : c[i + 1]!.high;
    }
  }
  if (fvgs === 0) return null;

  // 6. Order block.
  let ob = j;
  for (let i = j; i >= Math.max(piv.i - 2, j - 4); i--) {
    if (s === 1 ? c[i]!.close < c[i]!.open : c[i]!.close > c[i]!.open) {
      ob = i;
      break;
    }
  }
  const obC = c[ob]!;
  const edge = p.entryMode === "fvg" && lastFvgEdge !== null ? lastFvgEdge : s === 1 ? obC.high : obC.low;
  const stop = s === 1 ? Math.min(obC.low, origin) - p.slBufferAtr * atr : Math.max(obC.high, origin) + p.slBufferAtr * atr;
  const risk = Math.abs(edge - stop);
  if (risk < p.minRiskAtr * atr || risk > p.maxRiskAtr * atr) return null;
  if (s * (cur.close - edge) <= 0) return null; // must be a resting limit behind price
  const zone: [number, number] = s === 1 ? [edge - p.zoneAtr * atr, edge] : [edge, edge + p.zoneAtr * atr];
  const distAtr = Math.abs(cur.close - edge) / atr;
  const swept = Math.abs(origin - opp.price) / atr;
  // Research factors (recorded only, no gate): sweep-bar volume vs SMA20, OI change around the sweep, UTC hour.
  let volSum = 0;
  let volN = 0;
  for (let i = Math.max(0, j - 20); i < j; i++) {
    volSum += c[i]!.volume;
    volN++;
  }
  const sweepVol = volN > 0 && volSum > 0 ? c[j]!.volume / (volSum / volN) : null;
  const oiAt = (time: number): number | null => {
    const pts = data.oi;
    let lo = 0;
    let hi = pts.length - 1;
    let best = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (pts[mid]!.time <= time) {
        best = mid;
        lo = mid + 1;
      } else hi = mid - 1;
    }
    return best >= 0 && time - pts[best]!.time <= 15 * 60_000 ? pts[best]!.oi : null;
  };
  const oiPct = (a: number, b: number): number | null => {
    const x = oiAt(a);
    const y = oiAt(b);
    return x && y ? ((y - x) / x) * 100 : null;
  };
  const sweepOi = oiPct(c[j]!.openTime - 1, (c[j + 1] ?? c[j]!).closeTime);
  const legOi = oiPct(c[j]!.openTime - 1, cur.closeTime);

  // Targets: fixed R, or the nearest older swing beyond the leg extreme (draw on liquidity).
  let tp1 = edge + s * p.tp1R * risk;
  let tp2 = edge + s * p.tp2R * risk;
  let liqRR: number | null = null;
  if (p.targetMode === "liquidity") {
    const far = pivots15(c, p.pivotK, t - p.liqLookbackBars, t);
    const beyond = (s === 1 ? far.hi : far.lo).filter((x) => x.i < piv.i && s * (x.price - legExt) > 0);
    if (!beyond.length) return null;
    const target = beyond.reduce((a, b) => (s * (b.price - a.price) < 0 ? b : a)).price;
    liqRR = Math.abs(target - edge) / risk;
    if (liqRR < p.minLiqRR) return null;
    tp2 = target;
    tp1 = edge + (target - edge) / 2;
  }

  const sig = buildEntry({
    input,
    strategy: "ict_order_block",
    direction: d,
    zone,
    stopLoss: stop,
    tp1,
    tp2,
    confidence: p.baseConfidence + Math.min(p.dispBonusMax, Math.max(0, (disp - p.minDispAtr) * p.dispBonusPerAtr)),
    invalidation: null,
    reasons: [
      `4H trend ${d === "long" ? "up" : "down"} (EMA200 + EMA50 slope)`,
      `Swept ${d === "long" ? "sell-side" : "buy-side"} liquidity (${swept.toFixed(2)} ATR past the swing), then BOS`,
      `Displacement ${disp.toFixed(1)} ATR with ${fvgs} FVG — limit at the order block`,
    ],
    factors: {
      ob_disp_atr: round(disp, 2),
      ob_fvgs: fvgs,
      ob_sweep_atr: round(swept, 3),
      ob_dist_atr: round(distAtr, 2),
      ob_risk_atr: round(risk / atr, 2),
      ob_leg_bars: t - j,
      ob_liq_rr: liqRR === null ? null : round(liqRR, 2),
      ob_sweep_vol: sweepVol === null ? null : round(sweepVol, 2),
      ob_sweep_oi: sweepOi === null ? null : round(sweepOi, 3),
      ob_leg_oi: legOi === null ? null : round(legOi, 3),
      ob_hour: new Date(cur.closeTime).getUTCHours(),
    },
  });
  if (sig) sig.expiresAt = cur.closeTime + p.expiryMin * 60_000;
  return sig;
}

export const ictOrderBlock: Strategy = { name: "ict_order_block", evaluate };
