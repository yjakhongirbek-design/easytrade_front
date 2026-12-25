/**
 * ICT / SMC research: Order Block, "strong" OB, FVG, OTE, Breaker, S/R flip & bounce, killzone sweep (Silver Bullet).
 * Offline: reads only the candle cache (.cache/backtest/<SYM>-<tf>.json), no network.
 *
 *   npx tsx lib/server/scripts/ict-research.ts                    # CORE_20, 15m + 1h
 *   npx tsx lib/server/scripts/ict-research.ts --holdout          # 9 coins never used for selection
 *   npx tsx lib/server/scripts/ict-research.ts --tf 1h --factors ob   # factor table for one concept
 *
 * One pass generates EVENTS (a limit order: entry, SL, tags). The simulator then plays a filter + TP R on them:
 * limit fill within `expiry` bars (cancelled if TP is hit first), SL before TP on the same bar, fill bar checks
 * SL only, max hold then exit at close, one order/position per symbol, 0.12% round-trip cost in R.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import type { Candle } from "../types/index";

const CACHE = path.join(process.cwd(), ".cache", "backtest");
const COST = 0.0012;
const MAX_COST_R = Number(process.argv.includes("--nocap") ? Infinity : 0.25);
const CORE_20 = [
  "BTCUSDT", "ETHUSDT", "SOLUSDT", "XRPUSDT", "BNBUSDT", "DOGEUSDT", "ADAUSDT", "LINKUSDT", "AVAXUSDT", "DOTUSDT",
  "LTCUSDT", "BCHUSDT", "NEARUSDT", "UNIUSDT", "AAVEUSDT", "ATOMUSDT", "FILUSDT", "ETCUSDT", "SUIUSDT", "TRXUSDT",
];
const HOLDOUT = ["ENAUSDT", "HYPEUSDT", "ONDOUSDT", "OPUSDT", "1000PEPEUSDT", "TRUMPUSDT", "WLFIUSDT", "XMRUSDT", "ZECUSDT"];

const arg = (n: string) => {
  const i = process.argv.indexOf(`--${n}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
};

// ---------- indicators ----------
function ema(v: number[], p: number): number[] {
  const out = new Array<number>(v.length).fill(NaN);
  const k = 2 / (p + 1);
  let e = NaN;
  for (let i = 0; i < v.length; i++) {
    if (i === p - 1) {
      let s = 0;
      for (let j = 0; j < p; j++) s += v[j]!;
      e = s / p;
    } else if (i >= p) e = v[i]! * k + e * (1 - k);
    out[i] = e;
  }
  return out;
}
function atrS(c: Candle[], p = 14): number[] {
  const out = new Array<number>(c.length).fill(NaN);
  let a = NaN;
  for (let i = 1; i < c.length; i++) {
    const tr = Math.max(c[i]!.high - c[i]!.low, Math.abs(c[i]!.high - c[i - 1]!.close), Math.abs(c[i]!.low - c[i - 1]!.close));
    if (i < p) a = Number.isNaN(a) ? tr : a + tr;
    else if (i === p) a = (a + tr) / p;
    else a = (a * (p - 1) + tr) / p;
    if (i >= p) out[i] = a;
  }
  return out;
}
function smaS(v: number[], p: number): number[] {
  const out = new Array<number>(v.length).fill(NaN);
  let s = 0;
  for (let i = 0; i < v.length; i++) {
    s += v[i]!;
    if (i >= p) s -= v[i - p]!;
    if (i >= p - 1) out[i] = s / p;
  }
  return out;
}
/** Pivot highs/lows with k bars each side; `conf` = index where it becomes known (i + k). */
interface Pivot { i: number; conf: number; price: number }
function pivots(c: Candle[], k: number): { hi: Pivot[]; lo: Pivot[] } {
  const hi: Pivot[] = [];
  const lo: Pivot[] = [];
  for (let i = k; i < c.length - k; i++) {
    let h = true;
    let l = true;
    for (let j = 1; j <= k && (h || l); j++) {
      if (c[i - j]!.high >= c[i]!.high || c[i + j]!.high > c[i]!.high) h = false;
      if (c[i - j]!.low <= c[i]!.low || c[i + j]!.low < c[i]!.low) l = false;
    }
    if (h) hi.push({ i, conf: i + k, price: c[i]!.high });
    if (l) lo.push({ i, conf: i + k, price: c[i]!.low });
  }
  return { hi, lo };
}

// ---------- data ----------
interface Series {
  sym: string;
  tf: string;
  c: Candle[];
  atr: number[];
  volSma: number[];
  /** HTF trend at each bar: +1 / −1 / 0 (4h close vs EMA200 and EMA50 slope agree). */
  h4: number[];
  /** 1h close vs EMA200: +1 / −1. */
  h1: number[];
  /** Premium/discount: position of close in the last 96-bar range of this TF (0 = low, 1 = high). */
  pd: number[];
}
function load(sym: string, tf: string): Candle[] {
  return JSON.parse(readFileSync(path.join(CACHE, `${sym}-${tf}.json`), "utf8")) as Candle[];
}
function alignTrend(c: Candle[], htf: Candle[], mode: "h4" | "h1"): number[] {
  const cl = htf.map((x) => x.close);
  const e200 = ema(cl, 200);
  const e50 = ema(cl, 50);
  const out = new Array<number>(c.length).fill(0);
  let h = -1;
  for (let i = 0; i < c.length; i++) {
    while (h + 1 < htf.length && htf[h + 1]!.closeTime <= c[i]!.closeTime) h++;
    if (h < 205 || Number.isNaN(e200[h]!)) continue;
    const above = cl[h]! > e200[h]! ? 1 : -1;
    if (mode === "h1") out[i] = above;
    else {
      const slope = e50[h]! > e50[h - 5]! ? 1 : -1;
      out[i] = above === slope ? above : 0;
    }
  }
  return out;
}
function series(sym: string, tf: string): Series | null {
  try {
    const c = load(sym, tf);
    const h4 = load(sym, "4h");
    const h1 = tf === "1h" ? c : load(sym, "1h");
    const pd = new Array<number>(c.length).fill(NaN);
    for (let i = 96; i < c.length; i++) {
      let hi = -Infinity;
      let lo = Infinity;
      for (let j = i - 95; j <= i; j++) {
        hi = Math.max(hi, c[j]!.high);
        lo = Math.min(lo, c[j]!.low);
      }
      pd[i] = hi > lo ? (c[i]!.close - lo) / (hi - lo) : 0.5;
    }
    return {
      sym, tf, c, atr: atrS(c), volSma: smaS(c.map((x) => x.volume), 20),
      h4: alignTrend(c, h4, "h4"), h1: alignTrend(c, h1, "h1"), pd,
    };
  } catch {
    return null;
  }
}

// ---------- events ----------
type Dir = 1 | -1;
interface Ev {
  sym: string;
  concept: string;
  /** Order is live from bar i+1. */
  i: number;
  t: number;
  dir: Dir;
  entry: number;
  sl: number;
  tags: Record<string, number | string | boolean>;
}

/**
 * Structure walk shared by OB / FVG / OTE / Breaker: BOS = close beyond the last confirmed pivot.
 * For each BOS we know the leg origin (extreme between the broken pivot and the break bar).
 */
function structureEvents(s: Series, k: number, out: Ev[]): void {
  const { c, atr } = s;
  const { hi, lo } = pivots(c, k);
  let hp = 0;
  let lp = 0;
  let lastHi: Pivot | null = null;
  let lastLo: Pivot | null = null;
  let prevLo: Pivot | null = null; // the swing low before lastLo (sweep check)
  let prevHi: Pivot | null = null;
  let brokenHi = -1;
  let brokenLo = -1;
  let lastBos: Dir | 0 = 0;
  // Live OBs for the breaker concept: bullish OB that later gets closed through → bearish breaker.
  const liveObs: { dir: Dir; top: number; bot: number; born: number }[] = [];

  for (let i = 250; i < c.length - 1; i++) {
    while (hp < hi.length && hi[hp]!.conf <= i) { prevHi = lastHi; lastHi = hi[hp++]!; }
    while (lp < lo.length && lo[lp]!.conf <= i) { prevLo = lastLo; lastLo = lo[lp++]!; }
    const a = atr[i]!;
    if (!(a > 0)) continue;
    const bar = c[i]!;

    // Breakers: an OB closed through → retest from the other side.
    for (let q = liveObs.length - 1; q >= 0; q--) {
      const ob = liveObs[q]!;
      if (i - ob.born > 300) { liveObs.splice(q, 1); continue; }
      const broken = ob.dir === 1 ? bar.close < ob.bot : bar.close > ob.top;
      if (!broken) continue;
      liveObs.splice(q, 1);
      const d = -ob.dir as Dir;
      const entry = d === -1 ? ob.bot : ob.top; // bearish breaker: sell the retest of the old OB bottom
      const sl = d === -1 ? ob.top + 0.1 * a : ob.bot - 0.1 * a;
      out.push(tagged(s, { sym: s.sym, concept: "breaker", i, t: bar.closeTime, dir: d, entry, sl, tags: {} }));
    }

    for (const d of [1, -1] as Dir[]) {
      const piv = d === 1 ? lastHi : lastLo;
      if (!piv) continue;
      if ((d === 1 ? brokenHi : brokenLo) === piv.i) continue;
      const lvl = piv.price;
      const fresh = d === 1 ? bar.close > lvl && c[i - 1]!.close <= lvl : bar.close < lvl && c[i - 1]!.close >= lvl;
      if (!fresh) continue;
      if (d === 1) brokenHi = piv.i;
      else brokenLo = piv.i;
      const choch = lastBos !== 0 && lastBos !== d;
      lastBos = d;

      // Leg origin j: extreme against the move between the pivot and the break.
      let j = piv.i;
      for (let m = piv.i; m <= i; m++) if (d === 1 ? c[m]!.low < c[j]!.low : c[m]!.high > c[j]!.high) j = m;
      const origin = d === 1 ? c[j]!.low : c[j]!.high;
      let legExt = d === 1 ? -Infinity : Infinity;
      for (let m = j; m <= i; m++) legExt = d === 1 ? Math.max(legExt, c[m]!.high) : Math.min(legExt, c[m]!.low);
      const leg = Math.abs(legExt - origin);
      const disp = leg / a;
      if (disp < 1) continue;

      // OB = last opposite-colour candle at/before j (within 4 bars), else j itself.
      let ob = j;
      for (let m = j; m >= Math.max(piv.i - 2, j - 4); m--) {
        if (d === 1 ? c[m]!.close < c[m]!.open : c[m]!.close > c[m]!.open) { ob = m; break; }
      }
      const obC = c[ob]!;
      // FVGs in the leg (3-candle gaps in the move direction), newest first.
      const fvgs: { top: number; bot: number; m: number }[] = [];
      for (let m = j + 1; m + 1 <= i; m++) {
        if (d === 1 && c[m + 1]!.low > c[m - 1]!.high) fvgs.push({ top: c[m + 1]!.low, bot: c[m - 1]!.high, m });
        if (d === -1 && c[m + 1]!.high < c[m - 1]!.low) fvgs.push({ top: c[m - 1]!.low, bot: c[m + 1]!.high, m });
      }
      // Sweep: leg origin took the previous swing on that side (liquidity grab before the break).
      const sideSwing = d === 1 ? (lastLo && lastLo.i <= j ? (lastLo.i === j ? prevLo : lastLo) : prevLo) : lastHi && lastHi.i <= j ? (lastHi.i === j ? prevHi : lastHi) : prevHi;
      const swept = !!sideSwing && (d === 1 ? origin < sideSwing.price : origin > sideSwing.price) && (d === 1 ? c[j]!.close > sideSwing.price || c[j + 1]?.close! > sideSwing.price : c[j]!.close < sideSwing.price || c[j + 1]?.close! < sideSwing.price);
      const vol = s.volSma[i]! > 0 ? bar.volume / s.volSma[i]! : NaN;
      // Already mitigated: did any bar after the OB+1 trade back into the OB before the break?
      let mitigated = false;
      for (let m = ob + 2; m <= i; m++) if (d === 1 ? c[m]!.low <= obC.high : c[m]!.high >= obC.low) mitigated = true;
      const base = { disp: round(disp), choch, swept, fvg: fvgs.length > 0, nfvg: fvgs.length, vol: round(vol), legBars: i - j, mitigated };

      // OB, entry at proximal edge and at the mean threshold (50%).
      const obTop = Math.max(obC.high, obC.low);
      const obBot = Math.min(obC.high, obC.low);
      const obSl = d === 1 ? Math.min(obBot, origin) - 0.1 * a : Math.max(obTop, origin) + 0.1 * a;
      out.push(tagged(s, { sym: s.sym, concept: "ob", i, t: bar.closeTime, dir: d, entry: d === 1 ? obTop : obBot, sl: obSl, tags: { ...base, mode: "edge" } }));
      out.push(tagged(s, { sym: s.sym, concept: "ob", i, t: bar.closeTime, dir: d, entry: (obTop + obBot) / 2, sl: obSl, tags: { ...base, mode: "mean" } }));
      liveObs.push({ dir: d, top: obTop, bot: obBot, born: i });

      // FVG: newest gap in the leg, proximal edge and consequent encroachment.
      const f = fvgs.at(-1);
      if (f) {
        const sl = d === 1 ? origin - 0.1 * a : origin + 0.1 * a;
        out.push(tagged(s, { sym: s.sym, concept: "fvg", i, t: bar.closeTime, dir: d, entry: d === 1 ? f.top : f.bot, sl, tags: { ...base, mode: "edge" } }));
        out.push(tagged(s, { sym: s.sym, concept: "fvg", i, t: bar.closeTime, dir: d, entry: (f.top + f.bot) / 2, sl, tags: { ...base, mode: "ce" } }));
      }
      // OTE 0.705 of the leg.
      const ote = legExt - d * 0.705 * leg;
      out.push(tagged(s, { sym: s.sym, concept: "ote", i, t: bar.closeTime, dir: d, entry: ote, sl: d === 1 ? origin - 0.1 * a : origin + 0.1 * a, tags: { ...base, mode: "705" } }));
    }
  }
}

/** Horizontal S/R from pivot clusters (≥ minTouches within tol·ATR over `look` bars): flip (break + retest) and bounce. */
function srEvents(s: Series, k: number, out: Ev[]): void {
  const { c, atr } = s;
  const { hi, lo } = pivots(c, k);
  const piv = [...hi.map((p) => ({ ...p, side: 1 })), ...lo.map((p) => ({ ...p, side: -1 }))].sort((x, y) => x.conf - y.conf);
  const look = 300;
  let q = 0;
  const known: (Pivot & { side: number })[] = [];
  const used = new Map<string, number>();
  for (let i = 250; i < c.length - 1; i++) {
    while (q < piv.length && piv[q]!.conf <= i) known.push(piv[q++]!);
    while (known.length && known[0]!.i < i - look) known.shift();
    const a = atr[i]!;
    if (!(a > 0) || known.length < 3) continue;
    const bar = c[i]!;
    const prev = c[i - 1]!;
    const tol = 0.3 * a;
    // Candidate levels near current price only (cheap).
    for (const p of known) {
      if (Math.abs(p.price - bar.close) > 3 * a) continue;
      let touches = 0;
      let sum = 0;
      for (const o of known) if (Math.abs(o.price - p.price) <= tol) { touches++; sum += o.price; }
      if (touches < 3) continue;
      const lvl = sum / touches;
      const key = `${Math.round(lvl / tol)}`;
      if ((used.get(key) ?? -1e9) > i - 24) continue;
      // Flip: fresh close through the level with volume → limit retest at the level.
      for (const d of [1, -1] as Dir[]) {
        const brk = d === 1 ? bar.close > lvl + 0.1 * a && prev.close <= lvl : bar.close < lvl - 0.1 * a && prev.close >= lvl;
        if (brk) {
          used.set(key, i);
          out.push(tagged(s, { sym: s.sym, concept: "sr_flip", i, t: bar.closeTime, dir: d, entry: lvl + d * 0.1 * a, sl: lvl - d * 0.7 * a,
            tags: { touches, vol: round(s.volSma[i]! > 0 ? bar.volume / s.volSma[i]! : NaN), mode: "retest" } }));
        }
        // Bounce: wick through/into the level, close back on the right side with a rejection wick.
        const range = bar.high - bar.low;
        const wick = d === 1 ? Math.min(bar.open, bar.close) - bar.low : bar.high - Math.max(bar.open, bar.close);
        const touched = d === 1 ? bar.low <= lvl + 0.1 * a && bar.close > lvl : bar.high >= lvl - 0.1 * a && bar.close < lvl;
        const approached = d === 1 ? prev.close > lvl : prev.close < lvl;
        if (touched && approached && range > 0 && wick / range >= 0.5) {
          used.set(key, i);
          const ext = d === 1 ? bar.low : bar.high;
          out.push(tagged(s, { sym: s.sym, concept: "sr_bounce", i, t: bar.closeTime, dir: d, entry: bar.close, sl: ext - d * 0.2 * a,
            tags: { touches, vol: round(s.volSma[i]! > 0 ? bar.volume / s.volSma[i]! : NaN), mode: "close" } }));
        }
      }
    }
  }
}

/**
 * Killzone sweep → MSS → FVG ("Silver Bullet"-style), intraday TFs only.
 * Liquidity = Asian range (00–07 UTC) and previous day high/low. Killzones: London 07–10, NY 12–16 UTC.
 * A bar sweeps a level (wick beyond, close back inside) inside a killzone; within 8 bars a close beyond the
 * opposite extreme of the 4 bars before the sweep = MSS; newest FVG of that move → limit at its edge, SL past the sweep.
 */
function killzoneEvents(s: Series, out: Ev[]): void {
  const { c, atr } = s;
  const day = (t: number) => Math.floor(t / 86_400_000);
  const pdh = new Map<number, { h: number; l: number }>();
  const asia = new Map<number, { h: number; l: number }>();
  for (const x of c) {
    const d = day(x.openTime);
    const r = pdh.get(d) ?? { h: -Infinity, l: Infinity };
    r.h = Math.max(r.h, x.high); r.l = Math.min(r.l, x.low); pdh.set(d, r);
    const hr = new Date(x.openTime).getUTCHours();
    if (hr < 7) {
      const a = asia.get(d) ?? { h: -Infinity, l: Infinity };
      a.h = Math.max(a.h, x.high); a.l = Math.min(a.l, x.low); asia.set(d, a);
    }
  }
  const pending: { dir: Dir; sweepI: number; ext: number; ref: number; src: string; kz: string }[] = [];
  for (let i = 250; i < c.length - 1; i++) {
    const bar = c[i]!;
    const a = atr[i]!;
    if (!(a > 0)) continue;
    const hr = new Date(bar.openTime).getUTCHours();
    const kz = hr >= 7 && hr < 10 ? "london" : hr >= 12 && hr < 16 ? "ny" : "";
    const d0 = day(bar.openTime);
    if (kz) {
      const lv: [string, number, number][] = [];
      const as = asia.get(d0);
      if (as) lv.push(["asia", as.h, as.l]);
      const pd = pdh.get(d0 - 1);
      if (pd) lv.push(["pd", pd.h, pd.l]);
      for (const [src, h, l] of lv) {
        // short setup: sweep of a high
        if (bar.high > h && bar.close < h) {
          let ref = Infinity;
          for (let m = i - 4; m < i; m++) ref = Math.min(ref, c[m]!.low);
          pending.push({ dir: -1, sweepI: i, ext: bar.high, ref, src, kz });
        }
        if (bar.low < l && bar.close > l) {
          let ref = -Infinity;
          for (let m = i - 4; m < i; m++) ref = Math.max(ref, c[m]!.high);
          pending.push({ dir: 1, sweepI: i, ext: bar.low, ref, src, kz });
        }
      }
    }
    for (let q = pending.length - 1; q >= 0; q--) {
      const p = pending[q]!;
      if (i - p.sweepI > 8 || (p.dir === -1 ? bar.high > p.ext : bar.low < p.ext)) { pending.splice(q, 1); continue; }
      if (i === p.sweepI) continue;
      const mss = p.dir === -1 ? bar.close < p.ref : bar.close > p.ref;
      if (!mss) continue;
      pending.splice(q, 1);
      let f: { top: number; bot: number } | null = null;
      for (let m = p.sweepI + 1; m + 1 <= i; m++) {
        if (p.dir === 1 && c[m + 1]!.low > c[m - 1]!.high) f = { top: c[m + 1]!.low, bot: c[m - 1]!.high };
        if (p.dir === -1 && c[m + 1]!.high < c[m - 1]!.low) f = { top: c[m - 1]!.low, bot: c[m + 1]!.high };
      }
      const sl = p.ext - p.dir * 0.1 * a;
      const base = { src: p.src, kz: p.kz, fvg: !!f };
      if (f) out.push(tagged(s, { sym: s.sym, concept: "kz_sweep", i, t: bar.closeTime, dir: p.dir, entry: p.dir === 1 ? f.top : f.bot, sl, tags: { ...base, mode: "fvg" } }));
      out.push(tagged(s, { sym: s.sym, concept: "kz_sweep", i, t: bar.closeTime, dir: p.dir, entry: bar.close, sl, tags: { ...base, mode: "market" } }));
    }
  }
}

function round(x: number, d = 2): number {
  return Number.isFinite(x) ? Number(x.toFixed(d)) : NaN;
}
/** Adds the shared context tags: trend alignment, premium/discount, risk in ATR, hour. */
function tagged(s: Series, e: Ev): Ev {
  const a = s.atr[e.i]!;
  const h4 = s.h4[e.i]!;
  const h1 = s.h1[e.i]!;
  const pd = s.pd[e.i]!;
  e.tags.h4 = h4 === 0 ? "flat" : h4 === e.dir ? "with" : "against";
  e.tags.h1 = h1 === e.dir ? "with" : "against";
  e.tags.pdOk = e.dir === 1 ? pd < 0.5 : pd > 0.5; // long in discount / short in premium (at signal time)
  e.tags.riskAtr = round(Math.abs(e.entry - e.sl) / a);
  e.tags.dist = round(Math.abs(s.c[e.i]!.close - e.entry) / a); // how far price must come back to fill
  e.tags.hour = new Date(s.c[e.i]!.closeTime).getUTCHours();
  return e;
}

// ---------- simulator ----------
interface Trade { sym: string; t: number; dir: Dir; r: number; tags: Ev["tags"]; concept: string }
interface SimOpt { tpR: number; expiry: number; maxHold: number }
function simulate(evs: Ev[], bySym: Map<string, Series>, o: SimOpt): Trade[] {
  const trades: Trade[] = [];
  const busyUntil = new Map<string, number>();
  for (const e of evs) {
    const s = bySym.get(e.sym)!;
    if ((busyUntil.get(e.sym) ?? -1) >= e.i) continue;
    const risk = Math.abs(e.entry - e.sl);
    const a = s.atr[e.i]!;
    if (!(risk > 0.2 * a) || risk > 4 * a) continue;
    if ((COST * e.entry) / risk > MAX_COST_R) continue; // engine antiLate.maxCostR
    const d = e.dir;
    const tp = e.entry + d * o.tpR * risk;
    // Entry must be on the right side of the current close (a limit, not a chase).
    if (d * (s.c[e.i]!.close - e.entry) < 0) continue;
    const c = s.c;
    let fill = -1;
    let end = e.i;
    for (let m = e.i + 1; m < c.length && m <= e.i + o.expiry; m++) {
      end = m;
      const b = c[m]!;
      if (d === 1 ? b.high >= tp : b.low <= tp) break; // ran away first (checked before fill: conservative)
      if (d === 1 ? b.low <= e.entry : b.high >= e.entry) { fill = m; break; }
    }
    if (fill < 0) { busyUntil.set(e.sym, end); continue; }
    let r = NaN;
    let m = fill;
    if (d === 1 ? c[fill]!.low <= e.sl : c[fill]!.high >= e.sl) r = -1;
    else {
      for (m = fill + 1; m < c.length && m <= fill + o.maxHold; m++) {
        const b = c[m]!;
        if (d === 1 ? b.low <= e.sl : b.high >= e.sl) { r = -1; break; }
        if (d === 1 ? b.high >= tp : b.low <= tp) { r = o.tpR; break; }
      }
      if (Number.isNaN(r)) {
        m = Math.min(m, c.length - 1);
        r = (d * (c[m]!.close - e.entry)) / risk;
      }
    }
    busyUntil.set(e.sym, m);
    trades.push({ sym: e.sym, t: e.t, dir: d, r: r - (COST * e.entry) / risk, tags: e.tags, concept: e.concept });
  }
  return trades;
}

interface Sum { n: number; win: number; avg: number; sum: number; pf: number; h1: number; h2: number; coins: string; dd: number }
function summarize(tr: Trade[], split: number): Sum {
  const n = tr.length;
  let gp = 0, gl = 0, sum = 0, w = 0, eq = 0, peak = 0, dd = 0;
  const a1: number[] = [];
  const a2: number[] = [];
  const bySym = new Map<string, number>();
  for (const t of [...tr].sort((x, y) => x.t - y.t)) {
    sum += t.r;
    if (t.r > 0) { gp += t.r; w++; } else gl -= t.r;
    (t.t < split ? a1 : a2).push(t.r);
    bySym.set(t.sym, (bySym.get(t.sym) ?? 0) + t.r);
    eq += t.r; peak = Math.max(peak, eq); dd = Math.max(dd, peak - eq);
  }
  const avg = (x: number[]) => (x.length ? x.reduce((p, q) => p + q, 0) / x.length : NaN);
  const pos = [...bySym.values()].filter((v) => v > 0).length;
  return { n, win: n ? (100 * w) / n : NaN, avg: n ? sum / n : NaN, sum, pf: gl > 0 ? gp / gl : Infinity, h1: avg(a1), h2: avg(a2), coins: `${pos}/${bySym.size}`, dd };
}
const f = (x: number, d = 2) => (Number.isFinite(x) ? x.toFixed(d) : "—");
const HEAD = `${"variant".padEnd(44)}${"n".padStart(6)}${"win%".padStart(7)}${"avgR".padStart(8)}${"sumR".padStart(8)}${"PF".padStart(6)}${"H1".padStart(7)}${"H2".padStart(7)}${"coins+".padStart(8)}${"maxDD".padStart(7)}`;
const row = (name: string, s: Sum) =>
  `${name.padEnd(44)}${String(s.n).padStart(6)}${f(s.win, 1).padStart(7)}${f(s.avg, 3).padStart(8)}${f(s.sum, 1).padStart(8)}${f(s.pf).padStart(6)}${f(s.h1, 3).padStart(7)}${f(s.h2, 3).padStart(7)}${s.coins.padStart(8)}${f(s.dd, 1).padStart(7)}`;

// ---------- variants ----------
type Pred = (e: Ev) => boolean;
const FILTERS: Record<string, Pred> = {
  all: () => true,
  "h4 with": (e) => e.tags.h4 === "with",
  "h1 with": (e) => e.tags.h1 === "with",
  "h4+h1 with": (e) => e.tags.h4 === "with" && e.tags.h1 === "with",
  "pd ok": (e) => e.tags.pdOk === true,
  "h4 with + pd": (e) => e.tags.h4 === "with" && e.tags.pdOk === true,
};
const STRONG: Record<string, Pred> = {
  "": () => true,
  " +fvg": (e) => e.tags.fvg === true,
  " +sweep": (e) => e.tags.swept === true,
  " +fvg+sweep": (e) => e.tags.fvg === true && e.tags.swept === true,
  " +unmitig": (e) => e.tags.mitigated === false,
  " +disp≥2": (e) => (e.tags.disp as number) >= 2,
  " +choch": (e) => e.tags.choch === true,
  " +bos(cont)": (e) => e.tags.choch === false,
  " STRONG": (e) => e.tags.fvg === true && e.tags.mitigated === false && (e.tags.disp as number) >= 2,
};

async function main(): Promise<void> {
  const holdout = process.argv.includes("--holdout");
  const syms = arg("symbols")?.split(",") ?? (holdout ? HOLDOUT : CORE_20);
  const tfs = arg("tf")?.split(",") ?? ["15m", "1h"];
  const factorsFor = arg("factors");
  const onlyConcept = arg("concept");
  const tpList = (arg("tp") ?? "1.5,2,3").split(",").map(Number);

  for (const tf of tfs) {
    const bySym = new Map<string, Series>();
    for (const sym of syms) {
      const s = series(sym, tf);
      if (s) bySym.set(sym, s);
    }
    const evs: Ev[] = [];
    for (const s of bySym.values()) {
      structureEvents(s, tf === "15m" ? 3 : 3, evs);
      srEvents(s, tf === "15m" ? 5 : 4, evs);
      if (tf === "15m") killzoneEvents(s, evs);
    }
    evs.sort((x, y) => x.t - y.t);
    const ts = evs.map((e) => e.t);
    const split = ts.length ? (ts[0]! + ts.at(-1)!) / 2 : 0;
    const expiry = tf === "15m" ? 32 : 24; // 8h / 1 day
    const maxHold = tf === "15m" ? 96 : 72; // 24h / 3 days
    const first = bySym.values().next().value as Series | undefined;
    console.log(`\n================ ${tf} · ${bySym.size} coins · ${evs.length} events · ${first ? new Date(first.c[250]!.closeTime).toISOString().slice(0, 10) : ""} → ${first ? new Date(first.c.at(-1)!.closeTime).toISOString().slice(0, 10) : ""} · expiry ${expiry} bars, hold ${maxHold} · cost ${COST * 100}% ================`);

    if (process.argv.includes("--matrix")) {
      const M: [string, (e: Ev) => boolean][] = [];
      const base = (e: Ev) => e.tags.h4 === "with" && e.tags.swept === true && e.tags.fvg === true;
      for (const [c, m] of [["ob", "edge"], ["ob", "mean"], ["fvg", "edge"], ["fvg", "ce"], ["ote", "705"]]) {
        M.push([`${c}/${m} sweep+fvg h4`, (e) => e.concept === c && e.tags.mode === m && base(e)]);
        M.push([`${c}/${m} sweep+fvg h4 pd`, (e) => e.concept === c && e.tags.mode === m && base(e) && e.tags.pdOk === true]);
        M.push([`${c}/${m} fvg h4 (no sweep)`, (e) => e.concept === c && e.tags.mode === m && e.tags.h4 === "with" && e.tags.fvg === true && e.tags.swept === false]);
      }
      M.push(["kz_sweep/fvg h4", (e) => e.concept === "kz_sweep" && e.tags.mode === "fvg" && e.tags.h4 === "with"]);
      console.log(HEAD);
      for (const [name, p] of M) for (const tpR of tpList) {
        const tr = simulate(evs.filter(p), bySym, { tpR, expiry, maxHold });
        if (tr.length) console.log(row(`${name} tp${tpR}`, summarize(tr, split)));
      }
      continue;
    }
    const concepts = [...new Set(evs.map((e) => `${e.concept}|${e.tags.mode}`))].filter((k) => !onlyConcept || k.startsWith(onlyConcept));
    const results: { name: string; s: Sum }[] = [];
    for (const key of concepts) {
      const [concept, mode] = key.split("|");
      const subset = evs.filter((e) => e.concept === concept && String(e.tags.mode) === mode);
      const strongSet = ["ob", "fvg", "ote"].includes(concept!) ? STRONG : { "": STRONG[""]! };
      for (const [sn, sp] of Object.entries(strongSet)) {
        for (const [fn, fp] of Object.entries(FILTERS)) {
          const ev = subset.filter((e) => sp(e) && fp(e));
          for (const tpR of tpList) {
            const tr = simulate(ev, bySym, { tpR, expiry, maxHold });
            if (tr.length < 40) continue;
            results.push({ name: `${concept}/${mode}${sn} · ${fn} · tp${tpR}`, s: summarize(tr, split) });
          }
        }
      }
    }
    // Rank: robust = both halves positive, then avgR. Print top 30 robust + the plain baselines.
    const robust = results.filter((r) => r.s.h1 > 0 && r.s.h2 > 0 && r.s.n >= 60).sort((a, b) => b.s.avg - a.s.avg);
    console.log(`\nBaselines (each concept, no filter, tp2)\n${HEAD}`);
    for (const r of results.filter((r) => /^[a-z_]+\/[a-z0-9]+ · all · tp2$/.test(r.name))) console.log(row(r.name, r.s));
    console.log(`\nRobust (both halves > 0, n ≥ 60): ${robust.length} of ${results.length} variants — top 40 by avgR\n${HEAD}`);
    for (const r of robust.slice(0, 40)) console.log(row(r.name, r.s));

    if (factorsFor) {
      const [concept, mode] = factorsFor.split("/");
      const ev = evs.filter((e) => e.concept === concept && (!mode || String(e.tags.mode) === mode));
      const tr = simulate(ev, bySym, { tpR: Number(arg("ftp") ?? 2), expiry, maxHold });
      console.log(`\nFactor table: ${factorsFor} tp${arg("ftp") ?? 2} (${tr.length} trades)\n${HEAD}`);
      const keys = [...new Set(tr.flatMap((t) => Object.keys(t.tags)))];
      for (const k of keys) {
        const groups = new Map<string, Trade[]>();
        for (const t of tr) {
          let v = t.tags[k];
          if (typeof v === "number") {
            v = k === "hour" ? `${Math.floor(v / 4) * 4}-${Math.floor(v / 4) * 4 + 3}h` : k === "riskAtr" || k === "dist" || k === "disp" || k === "vol" ? (v < 0.75 ? "<0.75" : v < 1.5 ? "0.75-1.5" : v < 3 ? "1.5-3" : "≥3") : String(v);
          }
          const g = String(v);
          if (!groups.has(g)) groups.set(g, []);
          groups.get(g)!.push(t);
        }
        if (groups.size > 8) continue;
        for (const [g, rows] of [...groups.entries()].sort()) if (rows.length >= 20) console.log(row(`  ${k}=${g}`, summarize(rows, split)));
      }
      console.log(row("  long", summarize(tr.filter((t) => t.dir === 1), split)));
      console.log(row("  short", summarize(tr.filter((t) => t.dir === -1), split)));
    }
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
