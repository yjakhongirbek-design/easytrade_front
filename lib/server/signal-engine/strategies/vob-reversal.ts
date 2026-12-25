/**
 * 10. "Zonadan qaytish" — Volumetric Order Block Reversal (Dec 2026, user's strategy).
 *
 * The zone comes from a HIGHER timeframe, the entry from a LOWER one with confirmation (long described; short mirror):
 *   1. Zone: an active bullish volumetric OB on 1D / 4H / 1H (zones/vob.ts) that overlaps zones on ≥ minHtfTfs of
 *      1D/4H/1H (zones/confluence.ts) — a "strong zone"; tested < maxPriorTouches times before; in the 4H range's
 *      discount half (requireDiscount).
 *   2. Liquidity: within the last sweepLookback 15m bars the reversal low traded into the zone AND took out the
 *      previous confirmed 15m pivot low (sweepMode "pivot") — then closed back (no close below the zone).
 *   3. Confirmation: a bullish CHoCH on the chochTf by a CLOSED candle (wick-only breaks never count).
 *   4. Entry: LIMIT at the small OB of the CHoCH leg (last bearish candle at the reversal low), resting behind price.
 *   5. SL below the zone / sweep low − slBufferAtr × ATR(15m). TP1 = nearest opposing zone (any TF),
 *      TP2 = the next HTF opposing zone (or tp2R). Skipped when TP1 is < minRR away.
 *   Daily trend (close vs EMA20 + daily structure) only moves confidence, or blocks with dailyFilter "block".
 */
import type { Candle } from "../../types/index";
import { dailyFrom4h, readStructure } from "../analyst/structure";
import { calculateEMA } from "../../services/indicators.service";
import { last } from "../indicators";
import type { Direction, Signal, Strategy, StrategyInput } from "../types";
import { confluenceTfs, HTF } from "../zones/confluence";
import { detectVolumetricOBs, type Zone, type ZoneTf } from "../zones/vob";
import { pivots15 } from "./ict-order-block";
import { buildEntry, round, sign } from "./helpers";

const memo = new Map<string, Zone[]>();

/** Rejection funnel (research only: scripts/vob-research.ts prints it). */
export const vobFunnel: Record<string, number> = {};
const rej = (k: string): null => {
  vobFunnel[k] = (vobFunnel[k] ?? 0) + 1;
  return null;
};

function zonesMemo(symbol: string, tf: ZoneTf, c: Candle[], pivot: number, maxPerSide: number): Zone[] {
  const key = `${symbol}:${tf}:${pivot}:${maxPerSide}:${c.length}:${c.at(-1)?.openTime ?? 0}`;
  const hit = memo.get(key);
  if (hit) return hit;
  const z = detectVolumetricOBs(c, tf, { pivot, maxPerSide });
  if (memo.size > 4_000) memo.clear();
  memo.set(key, z);
  return z;
}

export interface VobContext {
  zones: Zone[];
  daily: Candle[];
  /** +1 / −1 / 0: daily close vs EMA20 agreeing with daily structure. */
  dailyTrend: 1 | -1 | 0;
  dailyEma20: number;
  /** 4H range from the last confirmed swing high / low. */
  rangeHigh: number | null;
  rangeLow: number | null;
}

/** Zones of every TF + daily trend + 4H range for one snapshot (shared by the strategy and the Telegram card). */
export function vobContext(input: StrategyInput): VobContext {
  const { data, cfg } = input;
  const p = cfg.strategies.vob_reversal;
  const daily = dailyFrom4h(data.c4h);
  const zones = [
    ...zonesMemo(data.symbol, "1d", daily, p.pivots.d1, p.maxZonesPerSide),
    ...zonesMemo(data.symbol, "4h", data.c4h, p.pivots.h4, p.maxZonesPerSide),
    ...zonesMemo(data.symbol, "1h", data.c1h, p.pivots.h1, p.maxZonesPerSide),
    ...zonesMemo(data.symbol, "15m", data.c15m, p.pivots.m15, p.maxZonesPerSide),
  ];
  const closes = daily.map((c) => c.close);
  const ema20 = closes.length >= 20 ? last(calculateEMA(closes, 20)) : NaN;
  const dStruct = daily.length > 10 ? readStructure(daily, p.pivots.d1, 0.5) : null;
  const above = Number.isFinite(ema20) && daily.length ? (daily.at(-1)!.close > ema20 ? 1 : -1) : 0;
  const st = dStruct?.state ?? 0;
  const dailyTrend = (above !== 0 && above === st ? above : 0) as 1 | -1 | 0;
  const h4s = readStructure(data.c4h, p.pivots.h4, 0.5);
  return { zones, daily, dailyTrend, dailyEma20: ema20, rangeHigh: h4s.lastHigh, rangeLow: h4s.lastLow };
}

function evaluate(_symbol: string, input: StrategyInput): Signal | null {
  const { data, ind, cfg } = input;
  const p = cfg.strategies.vob_reversal;
  const c = data.c15m;
  const n = c.length;
  if (n < 60 || data.c4h.length < 60 || data.c1h.length < 60) return null;
  const t = n - 1;
  const atr = last(ind.m15.atr);
  const atr1h = last(ind.h1.atr);
  if (!(atr > 0) || !(atr1h > 0)) return null;

  // 3. Fresh CHoCH by a closed candle (checked first: cheapest filter, and it fixes the direction).
  let d: Direction;
  if (p.chochTf === "5m") {
    const s5 = readStructure(data.c5m, p.chochPivot5m, 0);
    if (s5.eventAge === null || s5.eventAge > 2 || (s5.event !== "choch_up" && s5.event !== "choch_down")) return null;
    rej("0_choch");
    d = s5.event === "choch_up" ? "long" : "short";
  } else {
    const s15 = readStructure(c, p.pivots.m15, 0);
    if (s15.eventAge !== 0 || (s15.event !== "choch_up" && s15.event !== "choch_down")) return null;
    rej("0_choch");
    d = s15.event === "choch_up" ? "long" : "short";
  }
  const s = sign(d);
  const cur = c[t]!;

  // Reversal extreme (sweep bar) in the last sweepLookback bars, before the CHoCH bar.
  let j = t - 1;
  for (let i = Math.max(1, t - p.sweepLookback); i < t; i++) if (s === 1 ? c[i]!.low < c[j]!.low : c[i]!.high > c[j]!.high) j = i;
  const ext = s === 1 ? c[j]!.low : c[j]!.high;

  // TREND mode: only with the 4H trend (structure state + close vs EMA50), after a pullback of the last 1H leg.
  const trend = p.mode === "trend";
  let legHi: number | null = null;
  let legLo: number | null = null;
  let depth: number | null = null;
  if (trend) {
    const h4 = data.c4h;
    const st4 = readStructure(h4, p.pivots.h4, 0.5);
    const e50 = ind.h4.emaFast.at(-1)!;
    if (st4.state !== s || !(s * (h4.at(-1)!.close - e50) > 0)) return rej("t_trend");
    if (p.trendNeedSeq && st4.sequence !== s) return rej("t_seq");
    // Last 1H impulse before the sweep: extreme (HH for long) and its origin (HL).
    const h1 = data.c1h;
    let end = h1.length - 1;
    while (end > 0 && h1[end]!.openTime > c[j]!.openTime) end--;
    let xi = end;
    for (let i = Math.max(0, end - p.legLookback1h); i <= end; i++) if (s === 1 ? h1[i]!.high > h1[xi]!.high : h1[i]!.low < h1[xi]!.low) xi = i;
    let oi = xi;
    for (let i = Math.max(0, xi - p.legLookback1h); i <= xi; i++) if (s === 1 ? h1[i]!.low < h1[oi]!.low : h1[i]!.high > h1[oi]!.high) oi = i;
    legHi = s === 1 ? h1[xi]!.high : h1[xi]!.low; // the leg's far end (HH / LL)
    legLo = s === 1 ? h1[oi]!.low : h1[oi]!.high; // the leg's origin (HL / LH)
    const legH = Math.abs(legHi - legLo);
    if (!(legH > p.minLegAtr1h * atr1h)) return rej("t_leg");
    depth = (s * (legHi - ext)) / legH;
    if (depth < p.minDepth || depth > p.maxDepth) return rej("t_depth");
  }

  const ctx = vobContext(input);
  const tol = p.confTolAtr1h * atr1h;
  const side = s === 1 ? "bull" : "bear";

  // 1. Strong HTF zone the reversal extreme traded into (closes never beyond its far edge since).
  let best: { z: Zone; tfs: ZoneTf[]; htf: number } | null = null;
  for (const z of ctx.zones) {
    if (z.side !== side || !HTF.includes(z.tf)) continue;
    const entered = s === 1 ? ext <= z.top + tol * 0.25 : ext >= z.bottom - tol * 0.25;
    const notThrough = s === 1 ? ext >= z.bottom - p.maxPierceAtr * atr : ext <= z.top + p.maxPierceAtr * atr;
    if (!entered || !notThrough) continue;
    let held = true;
    for (let i = j; i <= t && held; i++) held = s === 1 ? c[i]!.close >= z.bottom : c[i]!.close <= z.top;
    if (!held) continue;
    const tfs = confluenceTfs(z, ctx.zones, tol);
    const htf = tfs.filter((x) => HTF.includes(x)).length;
    if (htf < p.minHtfTfs) continue;
    if (!best || htf > best.htf || (htf === best.htf && z.volume > best.z.volume)) best = { z, tfs, htf };
  }
  if (!best) return rej("1_no_strong_zone");
  const zone = best.z;
  if (zone.sharePct < p.minSharePct) return rej("1_light_zone");

  // Touch count before this visit.
  const visitStart = c[Math.max(0, j - p.sweepLookback)]!.openTime;
  const priorTouches = zone.lastTouchAt !== null && zone.lastTouchAt >= visitStart ? zone.touches - 1 : zone.touches;
  if (priorTouches >= p.maxPriorTouches) return rej("2_touched");

  // Premium / discount of the 4H range.
  let rangePos: number | null = null;
  if (ctx.rangeHigh !== null && ctx.rangeLow !== null && ctx.rangeHigh > ctx.rangeLow) {
    rangePos = (ext - ctx.rangeLow) / (ctx.rangeHigh - ctx.rangeLow);
    if (!trend && p.requireDiscount && (s === 1 ? rangePos > 0.5 : rangePos < 0.5)) return rej("3_not_discount");
  }

  // 2. Liquidity sweep of the previous 15m pivot (confirmed before the sweep bar), closed back.
  const { hi, lo } = pivots15(c, p.pivots.m15, t - p.sweepPivotLookback, j - 1);
  const prevPiv = (s === 1 ? lo : hi).filter((x) => x.i < j).at(-1) ?? null;
  const closedBack = (k: number) => k <= t && prevPiv !== null && s * (c[k]!.close - prevPiv.price) > 0;
  const sweptPivot = prevPiv !== null && s * (ext - prevPiv.price) < 0 && (closedBack(j) || closedBack(j + 1));
  if (p.sweepMode === "pivot" && !sweptPivot) return rej("4_no_sweep");

  // 4. Small OB of the CHoCH leg: last opposite candle at/just before the reversal extreme.
  let ob = j;
  for (let i = j; i >= Math.max(0, j - 3); i--) {
    if (s === 1 ? c[i]!.close < c[i]!.open : c[i]!.close > c[i]!.open) {
      ob = i;
      break;
    }
  }
  const obC = c[ob]!;
  const market = p.entryMode === "market";
  const edge = market ? cur.close : p.entryMode === "mid" ? (obC.high + obC.low) / 2 : s === 1 ? obC.high : obC.low;
  if (!market && s * (cur.close - edge) <= 0) return rej("5_not_behind"); // must rest behind price
  const anchor = p.slMode === "sweep" ? ext : s === 1 ? Math.min(zone.bottom, ext) : Math.max(zone.top, ext);
  const stop = anchor - s * p.slBufferAtr * atr;
  const risk = Math.abs(edge - stop);
  if (risk < p.minRiskAtr * atr || risk > p.maxRiskAtr * atr) return rej(risk < p.minRiskAtr * atr ? "6_risk_small" : "6_risk_big");

  // 5. Targets from opposing zones.
  const opp = ctx.zones
    .filter((z) => z.side !== side && (p.tp1AnyTf || HTF.includes(z.tf)))
    .map((z) => ({ z, lvl: s === 1 ? z.bottom : z.top }))
    .filter((x) => s * (x.lvl - edge) > 0.25 * risk)
    .sort((a, b) => s * (a.lvl - b.lvl));
  const first = opp[0] ?? null;
  let tp1 = first ? first.lvl : edge + s * p.openSkyR * risk;
  // Trend mode: TP1 just before the leg's extreme (the old HH / LL, where the liquidity rests).
  if (trend && p.trendTp === "leg" && legHi !== null) tp1 = legHi - s * 0.1 * atr;
  const rr1 = (s * (tp1 - edge)) / risk;
  if (rr1 < (trend ? p.trendMinRR : p.minRR)) return rej("7_rr");
  if (rr1 > p.maxTp1R) tp1 = edge + s * p.maxTp1R * risk;
  const nextHtf = ctx.zones
    .filter((z) => z.side !== side && HTF.includes(z.tf))
    .map((z) => (s === 1 ? z.bottom : z.top))
    .filter((lvl) => s * (lvl - tp1) > 0.5 * risk)
    .sort((a, b) => s * (a - b))[0];
  const tp2 = nextHtf ?? tp1 + s * Math.max(1, p.tp2R - Math.abs(tp1 - edge) / risk) * risk;

  const dAlign = ctx.dailyTrend === s ? 1 : ctx.dailyTrend === -s ? -1 : 0;
  if (p.dailyFilter === "block" && dAlign === -1) return rej("8_daily");
  if (p.dailyFilter === "require" && dAlign !== 1) return rej("8_daily");

  const confidence =
    p.baseConfidence +
    p.perExtraTf * (best.htf - p.minHtfTfs) +
    (dAlign === 1 ? p.dailyBonus : dAlign === -1 ? -p.dailyPenalty : 0) +
    (zone.sharePct >= p.heavySharePct ? p.heavyBonus : 0);

  const fmtZ = (z: Zone) => `${z.tf.toUpperCase()} ${round(z.bottom, 6)}–${round(z.top, 6)}`;
  const dir = d === "long" ? "bullish" : "bearish";
  const sig = buildEntry({
    input,
    strategy: "vob_reversal",
    direction: d,
    zone: s === 1 ? [edge - p.zoneAtr * atr, edge] : [edge, edge + p.zoneAtr * atr],
    stopLoss: stop,
    tp1,
    tp2,
    confidence,
    invalidation: null,
    reasons: [
      `Kuchli zona ${fmtZ(zone)} (${best.tfs.map((x) => x.toUpperCase()).join("+")}, hajm ulushi ${zone.sharePct.toFixed(0)}%)`,
      `Likvidlik olindi${sweptPivot ? " (oldingi 15m " + (s === 1 ? "low" : "high") + " yorildi)" : ""}, sham zonada yopildi`,
      trend
        ? `4H trend ${d === "long" ? "yuqoriga (HH/HL)" : "pastga (LH/LL)"}: oxirgi oyoqning ${depth !== null ? Math.round(depth * 100) : "?"}% qaytishi tugadi`
        : `Zona ${d === "long" ? "discount" : "premium"} hududida`,
      `${p.chochTf} ${dir} CHoCH (sham yopilishi bilan) → ${market ? "darhol kirish" : "kichik OB retestiga limit"}`,
      `1D trend: ${dAlign === 1 ? "bir tomonda ✅" : dAlign === -1 ? "qarshi ⚠️ (kichik hajm)" : "neytral"}`,
    ],
    factors: {
      vob_zone_tf: zone.tf,
      vob_zone_top: zone.top,
      vob_zone_bottom: zone.bottom,
      vob_tfs: best.tfs.join("+"),
      vob_htf: best.htf,
      vob_share: round(zone.sharePct, 1),
      vob_buy_pct: zone.volume > 0 ? round((zone.buyVol / zone.volume) * 100, 1) : null,
      vob_touches: priorTouches,
      vob_swept_pivot: sweptPivot,
      vob_range_pos: rangePos === null ? null : round(rangePos, 2),
      vob_daily: dAlign,
      vob_choch_tf: p.chochTf,
      vob_mode: p.mode,
      vob_depth: depth === null ? null : round(depth, 2),
      vob_leg_origin: legLo,
      vob_rr1: round(Math.abs(tp1 - edge) / risk, 2),
      vob_risk_atr: round(risk / atr, 2),
      vob_dist_atr: round(Math.abs(cur.close - edge) / atr, 2),
    },
  });
  if (sig) {
    sig.expiresAt = cur.closeTime + p.expiryMin * 60_000;
    sig.factors.vob_card = JSON.stringify(vobCard(input, ctx, cur.close));
    sig.factors.vob_discount = rangePos === null ? null : s === 1 ? rangePos <= 0.5 : rangePos >= 0.5;
  }
  return sig;
}

/** Per-TF state + nearest zones, stored on the signal for the Telegram card / chart (compact, rounded). */
export interface VobCard {
  tfs: { tf: string; label: string; state: number; close: number; ema20: number | null; ema50: number | null }[];
  zones: { tf: string; side: "bull" | "bear"; b: number; t: number; sh: number; vol: number; buy: number }[];
}

export function vobCard(input: StrategyInput, ctx: VobContext, price: number): VobCard {
  const { data, cfg } = input;
  const p = cfg.strategies.vob_reversal;
  const rows: [string, Candle[], number][] = [["1d", ctx.daily, p.pivots.d1], ["4h", data.c4h, p.pivots.h4], ["1h", data.c1h, p.pivots.h1], ["15m", data.c15m, p.pivots.m15]];
  const tfs = rows.map(([tf, c, piv]) => {
    const closes = c.map((x) => x.close);
    const e = (n: number) => (closes.length >= n ? round(last(calculateEMA(closes, n)), 8) : null);
    const st = readStructure(c, piv, 0.5);
    return { tf, label: st.label, state: st.state, close: closes.at(-1) ?? NaN, ema20: e(20), ema50: e(50) };
  });
  const zones: VobCard["zones"] = [];
  for (const tf of ["1d", "4h", "1h", "15m"] as ZoneTf[]) {
    const own = ctx.zones.filter((z) => z.tf === tf);
    const below = own.filter((z) => z.side === "bull" && z.bottom < price).sort((a, b) => b.top - a.top).slice(0, 2);
    const above = own.filter((z) => z.side === "bear" && z.top > price).sort((a, b) => a.bottom - b.bottom).slice(0, 2);
    for (const z of [...below, ...above]) {
      zones.push({ tf, side: z.side, b: round(z.bottom, 8), t: round(z.top, 8), sh: round(z.sharePct, 0), vol: round(z.volume, 0), buy: z.volume > 0 ? round((z.buyVol / z.volume) * 100, 0) : 50 });
    }
  }
  return { tfs, zones };
}

export const vobReversal: Strategy = { name: "vob_reversal", evaluate };

/** Clears the zone memo (tests). */
export function resetVobMemo(): void {
  memo.clear();
}
