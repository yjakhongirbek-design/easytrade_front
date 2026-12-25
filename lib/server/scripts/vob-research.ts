/**
 * "Zonadan qaytish" (vob_reversal) research: runs ONLY this strategy on cached candles, every 15m step,
 * same snapshot + same trade lifecycle (TP1 50% → BE → trailing, costs) as the engine, and compares variants.
 *
 *   npx tsx lib/server/scripts/vob-research.ts                      # CORE_20 + holdout, 180 days, all variants
 *   npx tsx lib/server/scripts/vob-research.ts --days 365 --only base,zone
 *   npx tsx lib/server/scripts/vob-research.ts --factors            # factor splits for the base variant
 *
 * One open/pending trade per symbol, maxPerSymbolPerDay respected. No engine filters (quality gate, risk layer):
 * this measures the raw strategy; confirm the winner with `npm run backtest:new -- --strategy vob_reversal`.
 */
import { snapshotAt, replayPlan } from "../backtest/engine-backtest";
import type { SymbolHistory } from "../backtest/engine-data";
import { CORE_20, loadCandles } from "../backtest/live-strategies";
import { ENGINE_CONFIG, type EngineConfig } from "../signal-engine/config";
import { computeIndicators } from "../signal-engine/indicators";
import { netR } from "../signal-engine/lifecycle";
import { vobFunnel, vobReversal } from "../signal-engine/strategies/vob-reversal";
import type { FactorValue } from "../signal-engine/types";

const arg = (n: string) => {
  const i = process.argv.indexOf(`--${n}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
};
const HOLDOUT = ["ENAUSDT", "HYPEUSDT", "ONDOUSDT", "OPUSDT", "1000PEPEUSDT", "WLFIUSDT", "XMRUSDT", "ZECUSDT", "ARBUSDT", "TIAUSDT", "INJUSDT", "WIFUSDT"];
const days = Number(arg("days") ?? 180);
const M15 = 900_000;
const DAY = 86_400_000;

type P = EngineConfig["strategies"]["vob_reversal"];
const VARIANTS: Record<string, Partial<P>> = {
  base: {},
  zone: { sweepMode: "zone" },
  htf1: { minHtfTfs: 1 },
  htf3: { minHtfTfs: 3 },
  ch5m: { chochTf: "5m" },
  noDisc: { requireDiscount: false },
  rr15: { minRR: 1.5 },
  rr25: { minRR: 2.5 },
  dBlock: { dailyFilter: "block" },
  tp1Htf: { tp1AnyTf: false },
  mid: { entryMode: "mid" },
  touch1: { maxPriorTouches: 1 },
  slSweep: { slMode: "sweep" },
  zoneSlSweep: { sweepMode: "zone", slMode: "sweep" },
};

/** Round 2 (--round 2): entry type + the user's "trade with the trend" idea (HH → pullback → HL → long). */
const ROUND2: Record<string, Partial<P>> = {
  rev_mkt: { entryMode: "market" },
  rev_zone_mkt: { sweepMode: "zone", entryMode: "market" },
  trend: { mode: "trend" },
  trend_mkt: { mode: "trend", entryMode: "market" },
  trend_zone: { mode: "trend", sweepMode: "zone" },
  trend_zone_mkt: { mode: "trend", sweepMode: "zone", entryMode: "market" },
  trend_htf1: { mode: "trend", minHtfTfs: 1 },
  trend_htf1_mkt: { mode: "trend", minHtfTfs: 1, entryMode: "market" },
  trend_htf1_zone_mkt: { mode: "trend", minHtfTfs: 1, sweepMode: "zone", entryMode: "market" },
  trend_seq_mkt: { mode: "trend", trendNeedSeq: true, entryMode: "market", minHtfTfs: 1 },
  trend_shallow_mkt: { mode: "trend", maxDepth: 0.5, entryMode: "market", minHtfTfs: 1 },
  trend_tpzone_mkt: { mode: "trend", trendTp: "zone", entryMode: "market", minHtfTfs: 1 },
};

/** Round 4 (--round 4): the filters the round-3 factor splits agreed on (daily trend, heavy zone, TP1 ≤ 3R). */
const B4: Partial<P> = { tp1AnyTf: false, expiryMin: 480 };
const ROUND4: Record<string, Partial<P>> = {
  r_x8h: { ...B4 },
  r_dblock_sh15: { ...B4, dailyFilter: "block", minSharePct: 15 },
  r_dblock_sh15_tp3: { ...B4, dailyFilter: "block", minSharePct: 15, maxTp1R: 3 },
  r_dreq_sh15: { ...B4, dailyFilter: "require", minSharePct: 15 },
  r_dblock_sh25: { ...B4, dailyFilter: "block", minSharePct: 25 },
  r_dblock: { ...B4, dailyFilter: "block" },
  r_sh15: { ...B4, minSharePct: 15 },
  t_rr2_x8h: { mode: "trend", trendMinRR: 2, expiryMin: 480 },
  t_rr2_x8h_sh15: { mode: "trend", trendMinRR: 2, expiryMin: 480, minSharePct: 15 },
  t_x8h_sh15: { mode: "trend", expiryMin: 480, minSharePct: 15 },
  t_x8h_dblock: { mode: "trend", expiryMin: 480, dailyFilter: "block" },
};

/** Round 3 (--round 3): fill rate (expiry), HTF-only TP blockers, combined with trend. */
const ROUND3: Record<string, Partial<P>> = {
  tp1Htf_x8h: { tp1AnyTf: false, expiryMin: 480 },
  tp1Htf_x12h: { tp1AnyTf: false, expiryMin: 720 },
  tp1Htf_zone: { tp1AnyTf: false, sweepMode: "zone" },
  trend_tp1Htf: { mode: "trend", tp1AnyTf: false },
  trend_x8h: { mode: "trend", expiryMin: 480 },
  trend_zone_x8h: { mode: "trend", sweepMode: "zone", expiryMin: 480 },
  trend_htf1_x8h: { mode: "trend", minHtfTfs: 1, expiryMin: 480 },
  trend_rr2_x8h: { mode: "trend", trendMinRR: 2, expiryMin: 480 },
};

interface Row {
  symbol: string;
  t: number;
  dir: string;
  r: number | null;
  status: string;
  f: Record<string, FactorValue>;
}

function withVariant(v: Partial<P>): EngineConfig {
  return { ...ENGINE_CONFIG, strategies: { ...ENGINE_CONFIG.strategies, vob_reversal: { ...ENGINE_CONFIG.strategies.vob_reversal, ...v } } };
}

function run(hs: SymbolHistory[], cfg: EngineConfig, start: number, end: number): Row[] {
  const p = cfg.strategies.vob_reversal;
  const rows: Row[] = [];
  for (const h of hs) {
    let busyUntil = 0;
    const perDay = new Map<number, number>();
    for (let t = Math.ceil(start / M15) * M15; t <= end; t += M15) {
      if (t < busyUntil) continue;
      const snap = snapshotAt(h, [], t, cfg);
      if (!snap) continue;
      const ind = computeIndicators(snap, cfg);
      const sig = vobReversal.evaluate(h.symbol, { data: snap, ind, regime: "RANGE", cfg });
      if (!sig || sig.stopLoss === null || sig.tp1 === null || sig.tp2 === null) continue;
      const day = Math.floor(t / DAY);
      if ((perDay.get(day) ?? 0) >= (p.maxPerSymbolPerDay ?? 99)) continue;
      perDay.set(day, (perDay.get(day) ?? 0) + 1);
      const st = replayPlan(
        {
          direction: sig.direction, entryZoneLow: sig.entryZoneLow, entryZoneHigh: sig.entryZoneHigh,
          stopLoss: sig.stopLoss, tp1: sig.tp1, tp2: sig.tp2, createdAt: t, expiresAt: sig.expiresAt,
          invalidation: sig.invalidation, atr15m: ind.m15.atr.at(-1) ?? null, strategy: sig.strategy,
        },
        h,
        cfg,
      );
      busyUntil = st.closedAt ?? sig.expiresAt;
      rows.push({ symbol: h.symbol, t, dir: sig.direction, r: netR(st), status: st.status, f: sig.factors });
    }
  }
  return rows;
}

const fmt = (x: number, d = 2) => (Number.isFinite(x) ? x.toFixed(d) : "—");
function line(name: string, rows: Row[], mid: number): string {
  const f = rows.filter((r) => r.r !== null);
  const rs = f.map((r) => r.r!);
  const sum = rs.reduce((a, b) => a + b, 0);
  const gw = rs.filter((x) => x > 0).reduce((a, b) => a + b, 0);
  const gl = -rs.filter((x) => x < 0).reduce((a, b) => a + b, 0);
  const h1 = f.filter((r) => r.t < mid).reduce((a, r) => a + r.r!, 0);
  const h2 = f.filter((r) => r.t >= mid).reduce((a, r) => a + r.r!, 0);
  const n1 = f.filter((r) => r.t < mid).length;
  const n2 = f.length - n1;
  let peak = 0;
  let cum = 0;
  let dd = 0;
  for (const r of [...f].sort((a, b) => a.t - b.t)) {
    cum += r.r!;
    peak = Math.max(peak, cum);
    dd = Math.max(dd, peak - cum);
  }
  const st: Record<string, number> = {};
  for (const r of rows) st[r.status] = (st[r.status] ?? 0) + 1;
  return `${name.padEnd(22)}${String(rows.length).padStart(5)}${String(f.length).padStart(6)}${`${fmt((rs.filter((x) => x > 0).length / Math.max(1, rs.length)) * 100, 0)}%`.padStart(6)}${fmt(sum / Math.max(1, rs.length), 3).padStart(8)}${fmt(sum, 1).padStart(8)}${fmt(gl > 0 ? gw / gl : Infinity).padStart(6)}${fmt(dd, 1).padStart(7)}   h1 ${fmt(n1 ? h1 / n1 : NaN, 3)} (${n1})  h2 ${fmt(n2 ? h2 / n2 : NaN, 3)} (${n2})  ${JSON.stringify(st)}`;
}
const HEAD = `${"".padEnd(22)}${"sig".padStart(5)}${"fill".padStart(6)}${"win".padStart(6)}${"avgR".padStart(8)}${"sumR".padStart(8)}${"PF".padStart(6)}${"maxDD".padStart(7)}`;

async function load(symbols: string[], start: number, end: number): Promise<SymbolHistory[]> {
  const warm = 270 * 4 * 3_600_000;
  const out: SymbolHistory[] = [];
  for (const symbol of symbols) {
    try {
      const [c4h, c1h, c15m, c5m] = [
        await loadCandles(symbol, "4h", start - warm, end),
        await loadCandles(symbol, "1h", start - warm, end),
        await loadCandles(symbol, "15m", start - warm, end),
        await loadCandles(symbol, "5m", start - DAY, end),
      ];
      if (c15m.length < 500) continue;
      out.push({ symbol, c4h, c1h, c15m, c5m, oi: [], funding: [] });
    } catch (e) {
      console.log(`  ${symbol} skipped: ${e instanceof Error ? e.message : e}`);
    }
  }
  return out;
}

async function main(): Promise<void> {
  // --offset N: shift the window N days back (out-of-sample check on a period never used for selection).
  const end = Math.floor(Date.now() / M15) * M15 - (2 + Number(arg("offset") ?? 0)) * DAY; // room for the last trades to finish
  const start = end - days * DAY;
  const mid = (start + end) / 2;
  const sets = { core: await load(CORE_20, start, end), holdout: await load(HOLDOUT, start, end) };
  console.log(`vob_reversal research: ${days}d ${new Date(start).toISOString().slice(0, 10)} → ${new Date(end).toISOString().slice(0, 10)}, core ${sets.core.length} / holdout ${sets.holdout.length} coins, net of ${ENGINE_CONFIG.backtest.roundTripCostPct}% cost`);
  const only = arg("only")?.split(",");
  const results: Record<string, Record<string, Row[]>> = {};
  const grid = ({ "2": ROUND2, "3": ROUND3, "4": ROUND4 } as Record<string, Record<string, Partial<P>>>)[arg("round") ?? ""] ?? VARIANTS;
  for (const [name, v] of Object.entries(grid)) {
    if (only && !only.includes(name)) continue;
    const cfg = withVariant(v);
    const t0 = Date.now();
    for (const k of Object.keys(vobFunnel)) delete vobFunnel[k];
    results[name] = { core: run(sets.core, cfg, start, end), holdout: run(sets.holdout, cfg, start, end) };
    console.log(`\n[${name}] ${JSON.stringify(v)}  (${((Date.now() - t0) / 1000).toFixed(0)}s)  funnel ${JSON.stringify(Object.fromEntries(Object.entries(vobFunnel).sort()))}\n${HEAD}`);
    for (const set of ["core", "holdout"] as const) {
      const rows = results[name]![set]!;
      console.log(line(set, rows, mid));
      console.log(line(`  ${set} long`, rows.filter((r) => r.dir === "long"), mid));
      console.log(line(`  ${set} short`, rows.filter((r) => r.dir === "short"), mid));
    }
  }
  const fk = arg("factors-of") ?? "base";
  if (process.argv.includes("--factors") && results[fk]) {
    const all = [...results[fk]!.core!, ...results[fk]!.holdout!];
    const split = (label: string, key: (r: Row) => string) => {
      const g: Record<string, Row[]> = {};
      for (const r of all) (g[key(r)] ??= []).push(r);
      console.log(`\nby ${label}\n${HEAD}`);
      for (const [k, rows] of Object.entries(g).sort()) console.log(line(`  ${k}`, rows, mid));
    };
    split("zone tf", (r) => String(r.f.vob_zone_tf));
    split("htf count", (r) => String(r.f.vob_htf));
    split("daily", (r) => String(r.f.vob_daily));
    split("touches", (r) => String(r.f.vob_touches));
    split("swept pivot", (r) => String(r.f.vob_swept_pivot));
    split("rr1", (r) => { const x = Number(r.f.vob_rr1); return x < 2.5 ? "2–2.5" : x < 3 ? "2.5–3" : x < 4 ? "3–4" : "4+"; });
    split("risk atr", (r) => { const x = Number(r.f.vob_risk_atr); return x < 1 ? "<1" : x < 2 ? "1–2" : x < 3 ? "2–3" : "3+"; });
    split("share", (r) => { const x = Number(r.f.vob_share); return x < 15 ? "<15" : x < 30 ? "15–30" : "30+"; });
    split("mode depth", (r) => { const x = r.f.vob_depth; if (x === null || x === undefined) return "none"; const v = Number(x); return v < 0.38 ? "<.38" : v < 0.5 ? ".38–.5" : ".5–.62"; });
    split("range pos", (r) => { const x = r.f.vob_range_pos; if (x === null) return "none"; const v = Math.abs(Number(x) - (r.dir === "long" ? 0 : 1)); return v < 0.25 ? "deep" : v < 0.5 ? "mid" : "other"; });
    split("status", (r) => r.status);
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
