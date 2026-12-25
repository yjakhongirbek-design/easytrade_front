/**
 * "Trendga qo'shilish" + volatillik rejimi backtesti (4H, 60 perp, swing-backtest keshidan).
 *   npx tsx lib/server/scripts/trend-join-backtest.ts
 * Trend: EMA50 > EMA200 va EMA50 o'smoqda (SHORT uchun teskari).
 * Kirish turlari:
 *   pull — trendda narx EMA20 ga tegib (low ≤ EMA20), EMA20 dan yuqorida yopiladi (EMA50 buzilmagan)
 *   hh20 — trendda 20 shamlik (3.3 kun) yuqori yorilishi
 *   brk84 — trendda 14 kunlik yuqori yorilishi (taqqoslash uchun)
 * Volatillik rejimi: ATR% ning oxirgi 540 sham (90 kun) ichidagi persentili — low <0.4, high >0.6.
 * Chiqish: SL slAtr×ATR, eng yaxshi narxdan trailAtr×ATR trailing, TP yo'q. Xarajat 0.08%/tomon + funding.
 */
import { readFile } from "node:fs/promises";
import path from "node:path";
import type { Candle } from "../types/index";
import { atrSeries, emaSeries } from "../services/swing/engine";

const UNIVERSE =
  "BTCUSDT,ETHUSDT,SOLUSDT,ZECUSDT,XRPUSDT,DOGEUSDT,BNBUSDT,NEARUSDT,ADAUSDT,LINKUSDT,AVAXUSDT,UNIUSDT,BCHUSDT,FILUSDT,AAVEUSDT,LTCUSDT,DOTUSDT,XLMUSDT,DASHUSDT,XMRUSDT,TRXUSDT,AXSUSDT,1000SHIBUSDT,HBARUSDT,CRVUSDT,ETCUSDT,SANDUSDT,DUSKUSDT,ZENUSDT,ATOMUSDT,GALAUSDT,CHZUSDT,ONEUSDT,ALGOUSDT,ENJUSDT,ONTUSDT,COTIUSDT,IOSTUSDT,GTCUSDT,DYDXUSDT,RLCUSDT,ARUSDT,ZILUSDT,BATUSDT,TRBUSDT,ROSEUSDT,OGNUSDT,COMPUSDT,VETUSDT,ALICEUSDT,MANAUSDT,STORJUSDT,SNXUSDT,ENSUSDT,RUNEUSDT,PEOPLEUSDT,LPTUSDT,RSRUSDT,EGLDUSDT,KAVAUSDT".split(
    ",",
  );
const SET_A = new Set(UNIVERSE.slice(0, 30));
const OOS = Date.UTC(2024, 6, 1);
const ROOT = path.join(process.cwd(), ".cache", "research");
const COST = 0.0008;
const MAX_OPEN = 10;

type Side = "LONG" | "SHORT";
type Entry = "pull" | "hh20" | "brk84";
type Vol = "all" | "low" | "mid" | "high" | "notHigh" | "notLow";
interface Cfg {
  entry: Entry;
  vol: Vol;
  slAtr: number;
  trailAtr: number;
  btcAlign: boolean;
  short: boolean;
  long?: boolean;
}
interface Trade {
  symbol: string;
  side: Side;
  entryT: number;
  exitT: number;
  r: number;
}
interface Data {
  symbol: string;
  c: Candle[];
  f: { t: number; r: number }[];
  atr: number[];
  e20: number[];
  e50: number[];
  e200: number[];
  volPct: number[];
}

function volPercentile(c: Candle[], atr: number[], win: number): number[] {
  const out = new Array<number>(c.length).fill(NaN);
  const ap = c.map((x, i) => atr[i]! / x.close);
  for (let i = win; i < c.length; i++) {
    const v = ap[i]!;
    if (!Number.isFinite(v)) continue;
    let below = 0;
    let n = 0;
    for (let k = i - win; k < i; k++) {
      const w = ap[k]!;
      if (!Number.isFinite(w)) continue;
      n++;
      if (w < v) below++;
    }
    out[i] = n ? below / n : NaN;
  }
  return out;
}

function trendAt(d: Data, i: number): Side | null {
  const e50 = d.e50[i]!;
  const e200 = d.e200[i]!;
  const prev = d.e50[i - 6]!;
  if (!Number.isFinite(e200) || !Number.isFinite(prev)) return null;
  if (e50 > e200 && e50 > prev) return "LONG";
  if (e50 < e200 && e50 < prev) return "SHORT";
  return null;
}

function volOk(p: number, v: Vol): boolean {
  if (!Number.isFinite(p)) return false;
  switch (v) {
    case "all":
      return true;
    case "low":
      return p < 0.4;
    case "mid":
      return p >= 0.4 && p <= 0.6;
    case "high":
      return p > 0.6;
    case "notHigh":
      return p <= 0.6;
    case "notLow":
      return p >= 0.4;
  }
}

function signal(d: Data, i: number, side: Side, entry: Entry): boolean {
  const c = d.c;
  const x = c[i]!;
  const L = side === "LONG";
  if (entry === "pull") {
    const e20 = d.e20[i]!;
    const e50 = d.e50[i]!;
    // oldingi sham EMA20 dan "toza" tomonda bo'lsin — bitta pullbackga bitta kirish
    const p = c[i - 1]!;
    if (L) return x.low <= e20 && x.close > e20 && x.low > e50 && p.low > d.e20[i - 1]!;
    return x.high >= e20 && x.close < e20 && x.high < e50 && p.high < d.e20[i - 1]!;
  }
  const lb = entry === "hh20" ? 20 : 84;
  let hi = -Infinity;
  let lo = Infinity;
  for (let k = i - lb; k < i; k++) {
    hi = Math.max(hi, c[k]!.high);
    lo = Math.min(lo, c[k]!.low);
  }
  const pc = c[i - 1]!.close;
  return L ? x.close > hi && pc <= hi : x.close < lo && pc >= lo;
}

function simulate(d: Data, btc: Data, btcIdx: Map<number, number>, cfg: Cfg): Trade[] {
  const { c, atr } = d;
  const trades: Trade[] = [];
  let pos: { side: Side; entry: number; stop: number; risk: number; best: number; t: number } | null = null;
  for (let i = 600; i < c.length; i++) {
    const x = c[i]!;
    if (pos) {
      const L = pos.side === "LONG";
      let exit: number | null = null;
      if (L && x.low <= pos.stop) exit = Math.min(pos.stop, x.open);
      if (!L && x.high >= pos.stop) exit = Math.max(pos.stop, x.open);
      if (exit !== null) {
        const gross = ((L ? exit - pos.entry : pos.entry - exit) / pos.risk);
        const riskPct = pos.risk / pos.entry;
        let f = 0;
        for (const z of d.f) if (z.t > pos.t && z.t <= x.closeTime) f += z.r;
        const fundR = (L ? -f : f) / riskPct;
        trades.push({ symbol: d.symbol, side: pos.side, entryT: pos.t, exitT: x.closeTime, r: gross - (2 * COST) / riskPct + fundR });
        pos = null;
      } else {
        pos.best = L ? Math.max(pos.best, x.high) : Math.min(pos.best, x.low);
        const tr = L ? pos.best - cfg.trailAtr * atr[i]! : pos.best + cfg.trailAtr * atr[i]!;
        pos.stop = L ? Math.max(pos.stop, tr) : Math.min(pos.stop, tr);
      }
      continue;
    }
    const side = trendAt(d, i);
    if (!side) continue;
    if (side === "SHORT" && !cfg.short) continue;
    if (side === "LONG" && cfg.long === false) continue;
    if (!volOk(d.volPct[i]!, cfg.vol)) continue;
    if (cfg.btcAlign) {
      const bi = btcIdx.get(x.openTime);
      if (bi === undefined || trendAt(btc, bi) !== side) continue;
    }
    if (!signal(d, i, side, cfg.entry)) continue;
    const risk = cfg.slAtr * atr[i]!;
    pos = {
      side,
      entry: x.close,
      risk,
      stop: side === "LONG" ? x.close - risk : x.close + risk,
      best: x.close,
      t: x.closeTime,
    };
  }
  return trades;
}

function portfolio(all: Trade[]): Trade[] {
  const sorted = [...all].sort((a, b) => a.entryT - b.entryT);
  const open: Trade[] = [];
  const taken: Trade[] = [];
  for (const t of sorted) {
    for (let k = open.length - 1; k >= 0; k--) if (open[k]!.exitT <= t.entryT) open.splice(k, 1);
    if (open.length >= MAX_OPEN) continue;
    open.push(t);
    taken.push(t);
  }
  return taken;
}

function stats(ts: Trade[]) {
  const s = [...ts].sort((a, b) => a.exitT - b.exitT);
  let eq = 0, peak = 0, dd = 0, gw = 0, gl = 0;
  for (const t of s) {
    eq += t.r;
    peak = Math.max(peak, eq);
    dd = Math.max(dd, peak - eq);
    if (t.r > 0) gw += t.r;
    else gl -= t.r;
  }
  return { n: s.length, wr: s.length ? (s.filter((t) => t.r > 0).length / s.length) * 100 : 0, avg: s.length ? eq / s.length : 0, total: eq, pf: gl ? gw / gl : 0, dd };
}

async function main() {
  const data: Data[] = [];
  for (const symbol of UNIVERSE) {
    const c = JSON.parse(await readFile(path.join(ROOT, "4h", `${symbol}.json`), "utf8")) as Candle[];
    let f: { t: number; r: number }[] = [];
    try {
      f = JSON.parse(await readFile(path.join(ROOT, "funding", `${symbol}.json`), "utf8"));
    } catch {
      /* funding yo'q */
    }
    const atr = atrSeries(c, 14);
    data.push({ symbol, c, f, atr, e20: emaSeries(c, 20), e50: emaSeries(c, 50), e200: emaSeries(c, 200), volPct: volPercentile(c, atr, 540) });
  }
  const btc = data[0]!;
  const btcIdx = new Map(btc.c.map((x, i) => [x.openTime, i]));
  console.log(`coinlar ${data.length}, oxirgi sham ${new Date(btc.c.at(-1)!.closeTime).toISOString().slice(0, 10)}`);

  const variants: Cfg[] = [];
  if (process.argv[2] === "short") {
    for (const entry of ["pull", "hh20", "brk84"] as Entry[])
      for (const vol of ["all", "low", "notHigh"] as Vol[])
        for (const [slAtr, trailAtr] of [[2, 4], [3, 5]] as const) variants.push({ entry, vol, slAtr, trailAtr, btcAlign: false, short: true, long: false });
  } else
  for (const entry of ["pull", "hh20", "brk84"] as Entry[])
    for (const vol of ["all", "low", "mid", "high", "notHigh", "notLow"] as Vol[])
      for (const btcAlign of [false, true])
        for (const [slAtr, trailAtr] of [[2, 4], [3, 5]] as const) variants.push({ entry, vol, slAtr, trailAtr, btcAlign, short: true });

  const sgn = (x: number, d = 3) => `${x >= 0 ? "+" : ""}${x.toFixed(d)}`;
  console.log("variant                          | portfel n  total  PF   DD  WR | A-IS   A-OOS  B-IS   B-OOS | L / S avg   | 2022 2023 2024 2025 2026");
  for (const cfg of variants) {
    const raw = data.flatMap((d) => simulate(d, btc, btcIdx, cfg));
    const pf = portfolio(raw);
    const P = stats(pf);
    const isA = (t: Trade) => SET_A.has(t.symbol);
    const buckets = [
      raw.filter((t) => isA(t) && t.entryT < OOS),
      raw.filter((t) => isA(t) && t.entryT >= OOS),
      raw.filter((t) => !isA(t) && t.entryT < OOS),
      raw.filter((t) => !isA(t) && t.entryT >= OOS),
    ].map((b) => sgn(stats(b).avg));
    const years = [2022, 2023, 2024, 2025, 2026].map((y) => sgn(stats(pf.filter((t) => new Date(t.entryT).getUTCFullYear() === y)).total, 0).padStart(4));
    const name = `${cfg.long === false ? "S " : ""}${cfg.entry} vol=${cfg.vol} sl${cfg.slAtr}/tr${cfg.trailAtr}${cfg.btcAlign ? " btc" : ""}`;
    console.log(
      `${name.padEnd(33)}| ${String(P.n).padStart(5)} ${sgn(P.total, 0).padStart(5)}R ${P.pf.toFixed(2)} ${P.dd.toFixed(0).padStart(3)} ${P.wr.toFixed(0)}% | ${buckets.join(" ")} | L ${sgn(stats(raw.filter((t) => t.side === "LONG" && t.entryT < OOS)).avg, 2)}/${sgn(stats(raw.filter((t) => t.side === "LONG" && t.entryT >= OOS)).avg, 2)} S ${sgn(stats(raw.filter((t) => t.side === "SHORT" && t.entryT < OOS)).avg, 2)}/${sgn(stats(raw.filter((t) => t.side === "SHORT" && t.entryT >= OOS)).avg, 2)} | ${years.join(" ")}`,
    );
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
