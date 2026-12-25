/**
 * FQ v3 (1H): "struktura hali qarshi tomonda, narx EMA50 ni ozgina buzdi" holatlari stopga ko'proq tushadimi?
 *   npx tsx lib/server/scripts/ema-structure-backtest.ts                         # tarix, live filtrlari bilan
 *   npx tsx --env-file=.env.local lib/server/scripts/ema-structure-backtest.ts live   # prod signallar (faqat o'qiydi)
 */
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { backtestFq, summarize, type BacktestTrade } from "../backtest/fq-backtest";
import { FQ_SWING_CONFIG, computeFqSeries } from "../services/fq-strategy/engine";
import { maxNodeRatio, volumeProfile } from "../services/fq-strategy/volume-profile";
import { calculateEMA } from "../services/indicators.service";
import { computeRegime, regimeAllows, regimeAt } from "../services/market-regime/engine";
import { MAX_KLINES_PER_REQUEST, getKlinesRange } from "../services/binance.service";
import type { Candle } from "../types/index";

const H = 3_600_000;
const STEP: Record<string, number> = { "1h": H, "4h": 4 * H, "1d": 24 * H };
const CACHE = path.join(process.cwd(), ".cache", "backtest");
const CORE = "BTC ETH SOL XRP BNB DOGE ADA LINK AVAX DOT LTC BCH NEAR UNI AAVE ATOM FIL ETC SUI TRX".split(" ").map((s) => `${s}USDT`);
const OOS = "APT ARB OP INJ TIA SEI ICP HBAR XLM ALGO VET SAND AXS GALA CRV LDO RUNE STX IMX GRT 1000SHIB 1000PEPE".split(" ").map((s) => `${s}USDT`);

/** VP=1 — EMA/struktura belgilari o'rniga volume profile belgilari. */
const VP = process.env.VP === "1" || process.env.VP === "2" || process.env.VP === "3";
/** VP=2 — faqat "kirish va stop orasida katta tugun yo'q" belgisi: oyna × chegara to'ri, stop kengligi nazorati. */
const GRID = process.env.VP === "2" || process.env.VP === "3";
/** VP=3 — profil qat'iy oynada emas, oynadagi eng past va eng baland nuqta orasida ("low dan high ga" tortish). */
const SWING = process.env.VP === "3";

type Side = "long" | "short";
type Flags = Record<string, boolean>;

/** Filtr nomzodlari: true = signal "yomon" deb taxmin qilinadi. */
function vpFlags(candles: Candle[], t: number, side: Side, atr: number): Flags {
  const d = side === "long" ? 1 : -1, close = candles[t]!.close;
  const sw = candles.slice(t - 9, t + 1);
  const anchor = d === 1 ? Math.min(...sw.map((c) => c.low)) - 0.3 * atr : Math.max(...sw.map((c) => c.high)) + 0.3 * atr;
  const risk = Math.max(Math.abs(close - anchor), 0.8 * atr);
  const out: Flags = {};
  if (SWING) {
    for (const n of [168, 336, 480]) {
      let lo = Math.max(0, t - n + 1), hi = lo;
      for (let i = lo; i <= t; i++) { if (candles[i]!.low < candles[lo]!.low) lo = i; if (candles[i]!.high > candles[hi]!.high) hi = i; }
      const a = Math.min(lo, hi), b = Math.max(lo, hi);
      for (const [tag, end] of [["low-high", b], ["low-high+hozirgacha", t]] as const) {
        const m = maxNodeRatio(volumeProfile(candles, end, end - a + 1), close - d * 0.1 * risk, close - d * risk);
        for (const thr of [0.5, 0.7, 0.9]) out[`${tag} ${n}/${thr}`] = m < thr;
      }
    }
    out["336/0.7"] = maxNodeRatio(volumeProfile(candles, t, 336), close - d * 0.1 * risk, close - d * risk) < 0.7;
    return out;
  }
  if (GRID) {
    for (const n of [168, 336, 480]) {
      const v = volumeProfile(candles, t, n);
      const m = maxNodeRatio(v, close - d * 0.1 * risk, close - d * risk);
      for (const thr of [0.5, 0.6, 0.7, 0.8, 0.9]) out[`${n}/${thr}`] = m < thr;
    }
    out["keng stop >2ATR"] = risk > 2 * atr;
    out["o'rta stop 1.3-2ATR"] = risk > 1.3 * atr && risk <= 2 * atr;
    out["tor stop <=1.3ATR"] = risk <= 1.3 * atr;
    return out;
  }
  for (const [tag, n] of [["7k", 168], ["14k", 336]] as const) {
    const v = volumeProfile(candles, t, n);
    const node = (x: number, y: number) => maxNodeRatio(v, x, y);
    out[`vp${tag} POC qarshi tomonda`] = d * (close - v.poc) < 0;
    out[`vp${tag} value area ichida`] = close > v.val && close < v.vah;
    out[`vp${tag} POC TP1 yo'lida`] = d * (v.poc - close) > 0 && d * (v.poc - close) <= risk;
    out[`vp${tag} TP1 yo'lida katta tugun`] = node(close + d * 0.1 * risk, close + d * risk) >= 0.7;
    out[`vp${tag} stop oldida tugun yo'q`] = node(close - d * 0.1 * risk, close - d * risk) < 0.7;
  }
  return out;
}

/** Har sham uchun belgilar; faqat shu sham yopilganda ma'lum bo'lgan ma'lumot. */
function flagger(candles: Candle[]): (t: number, side: Side) => Flags {
  const s = computeFqSeries(candles, FQ_SWING_CONFIG);
  const L = 5, R = 3;
  // [oldingi high, oxirgi high, oldingi low, oxirgi low] — tasdiqlangan pivotlar
  const piv: number[][] = [];
  let cur = [NaN, NaN, NaN, NaN];
  for (let t = 0; t < candles.length; t++) {
    const p = t - R;
    if (p >= L) {
      const win = candles.slice(p - L, t + 1);
      if (win.every((c, i) => i === L || c.high < candles[p]!.high)) cur = [cur[1]!, candles[p]!.high, cur[2]!, cur[3]!];
      if (win.every((c, i) => i === L || c.low > candles[p]!.low)) cur = [cur[0]!, cur[1]!, cur[3]!, candles[p]!.low];
    }
    piv.push(cur);
  }
  return (t, side) => {
    const d = side === "long" ? 1 : -1;
    const e20 = s.emaFast[t]!, e50 = s.emaMid[t]!, atr = s.atr[t]!, close = candles[t]!.close;
    const [h0, h1, l0, l1] = piv[t]! as [number, number, number, number];
    let opp = 0;
    for (let i = Math.max(0, t - 24); i < t; i++) if (d * (candles[i]!.close - s.emaMid[i]!) < 0) opp++;
    const emaAgainst = d * (e20 - e50) < 0;
    const slight = d * (close - e50) < 0.3 * atr;
    const structAgainst = s.structure[t]?.bias === (d === 1 ? "bear" : "bull");
    if (VP) return vpFlags(candles, t, side, atr);
    return {
      emaAgainst,
      slope50Against: d * (e50 - (s.emaMid[t - 10] ?? e50)) < 0,
      slightBreak: slight,
      freshBreak: opp >= 12,
      structAgainst,
      pivotsAgainst: d === -1 ? h1 > h0 && l1 > l0 : h1 < h0 && l1 < l0,
      "ema+slight": emaAgainst && slight,
      "ema+struct": emaAgainst && structAgainst,
      "ema+fresh": emaAgainst && opp >= 12,
    };
  };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
let slot = 0;
/** Umumiy tezlik chegarasi (~150 so'rov/daq) va Binance limitida kutib qayta urinish. */
const kl: typeof getKlinesRange = async (...args) => {
  for (let attempt = 0; ; attempt++) {
    const at = Math.max(Date.now(), slot);
    slot = at + 400;
    await sleep(at - Date.now());
    try { return await getKlinesRange(...args); } catch (e) {
      const m = /~(\d+)s/.exec(e instanceof Error ? e.message : "");
      if (!m || attempt >= 5) throw e;
      slot = Math.max(slot, Date.now() + (Number(m[1]) + 5) * 1000);
    }
  }
};

async function load(symbol: string, tf: string, start: number, end: number): Promise<Candle[]> {
  const file = path.join(CACHE, `${symbol}-${tf}.json`);
  const step = STEP[tf]!;
  let cached: Candle[] = [];
  try { cached = JSON.parse(await readFile(file, "utf8")) as Candle[]; } catch { /* kesh yo'q */ }
  const out = cached.length && cached[0]!.openTime <= start + step ? [...cached] : [];
  let cursor = out.length ? out.at(-1)!.openTime + step : start;
  while (cursor < end - step) {
    const page = await kl(symbol, tf, cursor, end, "futures");
    if (!page.length) break;
    out.push(...page);
    cursor = page.at(-1)!.openTime + step;
    if (page.length < MAX_KLINES_PER_REQUEST.futures) break;
  }
  const closed = out.filter((c) => c.closeTime <= end);
  // Keshni hech qachon qisqartirmaymiz.
  if (closed.length > cached.length) { await mkdir(CACHE, { recursive: true }); await writeFile(file, JSON.stringify(closed)); }
  return closed.filter((c) => c.openTime >= start);
}

async function pool<T, R>(xs: T[], n: number, f: (x: T) => Promise<R>): Promise<R[]> {
  const out: R[] = []; let i = 0;
  await Promise.all(Array.from({ length: n }, async () => { while (i < xs.length) { const k = i++; out[k] = await f(xs[k]!); } }));
  return out;
}

const f = (x: number, n = 3) => `${x >= 0 ? "+" : ""}${x.toFixed(n)}`;
function cell(tr: BacktestTrade[]): string {
  const s = summarize(tr);
  const sl = tr.length ? (tr.filter((x) => x.status === "sl").length / tr.length) * 100 : 0;
  return `${String(s.trades).padStart(5)} SL${sl.toFixed(0).padStart(3)}% ${f(s.avgR)} PF${s.profitFactor.toFixed(2)} ${f(s.totalR, 0).padStart(5)}R dd${s.maxDrawdownR.toFixed(0).padStart(3)}`;
}

async function history(): Promise<void> {
  const end = Math.floor(Date.now() / H) * H;
  const start = end - 730 * 24 * H;
  const split = start + (end - start) * 0.5;
  const btc = await load("BTCUSDT", "4h", start - 220 * 4 * H, end);
  const regime = computeRegime(btc, [], []);
  const data = (await pool([...CORE, ...OOS], 3, async (symbol) => {
    try {
      const c = await load(symbol, "1h", start, end);
      const h = await load(symbol, "4h", start - 220 * 4 * H, end);
      const d = await load(symbol, "1d", start - 320 * 24 * H, end);
      if (c.length < 2000) { console.log(`${symbol}: tarix qisqa`); return null; }
      const cl = d.map((x) => x.close), e50 = calculateEMA(cl, 50), e200 = calculateEMA(cl, 200);
      const days = d.map((x, i) => ({ t: x.closeTime, s: i < 199 ? 0 : x.close > e200[i]! && e50[i]! > e200[i]! ? 1 : x.close < e200[i]! && e50[i]! < e200[i]! ? -1 : 0 }));
      const idx = new Map(c.map((x, i) => [x.closeTime, i]));
      const base = (side: Side, t: number) => {
        if (!regimeAllows("btc", regimeAt(regime, t), side, symbol)) return false;
        let k = days.length - 1;
        while (k >= 0 && days[k]!.t > t) k--;
        return k >= 0 && days[k]!.s === (side === "long" ? 1 : -1);
      };
      return { symbol, c, h, idx, base, flags: flagger(c), core: CORE.includes(symbol) };
    } catch (e) { console.log(`${symbol}: ${e instanceof Error ? e.message : e}`); return null; }
  })).filter((x) => x !== null);
  console.log(`${data.filter((d) => d.core).length} CORE + ${data.filter((d) => !d.core).length} OOS coin, 730 kun, 1-yarim/2-yarim ${new Date(split).toISOString().slice(0, 10)}`);

  type Tr = BacktestTrade & { flags: Flags; core: boolean };
  const run = (block: string | null): Tr[] => data.flatMap((d) =>
    backtestFq(d.symbol, d.c, d.h, { filter: (side, t) => d.base(side, t) && !(block && d.flags(d.idx.get(t)!, side)[block]) })
      .map((tr) => ({ ...tr, core: d.core, flags: d.flags(d.idx.get(tr.signalTime + H - 1)!, tr.side) })));
  const buckets: [string, (t: Tr) => boolean][] = [
    ["CORE 1", (t) => t.core && t.signalTime < split], ["CORE 2", (t) => t.core && t.signalTime >= split],
    ["OOS 1", (t) => !t.core && t.signalTime < split], ["OOS 2", (t) => !t.core && t.signalTime >= split],
  ];
  const line = (name: string, tr: Tr[]) => {
    console.log(`\n${name}\n  jami   ${cell(tr)}`);
    for (const [b, p] of buckets) console.log(`  ${b} ${cell(tr.filter(p))}`);
  };
  const all = run(null);
  if (GRID) {
    const row = (name: string, tr: Tr[]) => {
      const x = summarize(tr);
      console.log(`${name.padEnd(34)} n${String(tr.length).padStart(5)} net ${f(x.avgR)} gross ${f(x.avgGrossR)} cost ${x.avgCostR.toFixed(3)} SL ${((tr.filter((q) => q.status === "sl").length / tr.length) * 100).toFixed(0)}% | ${buckets.map(([b, p]) => `${b} ${f(summarize(tr.filter(p)).avgR)}`).join("  ")}`);
    };
    /** Haftalar bo'yicha bootstrap: tugun bor − yo'q farqi (pullback, net). */
    const boot = (tr: Tr[], k: string) => {
      const w = new Map<number, number[]>();
      for (const q of tr) { const i = Math.floor(q.signalTime / (7 * 24 * H)); const a = w.get(i) ?? [0, 0, 0, 0]; const o = q.flags[k] ? 2 : 0; a[o]! += q.netR; a[o + 1]! += 1; w.set(i, a); }
      const ws = [...w.values()];
      const ds = Array.from({ length: 2000 }, () => { const z = [0, 0, 0, 0]; for (let i = 0; i < ws.length; i++) ws[Math.floor(Math.random() * ws.length)]!.forEach((v, j) => { z[j]! += v; }); return z[0]! / z[1]! - z[2]! / z[3]!; }).sort((a, b) => a - b);
      return `farq 95%: ${f(ds[50]!)} … ${f(ds[1949]!)}`;
    };
    const pb = all.filter((t) => t.setup === "pullback");
    row("BAZA", all);
    for (const k of Object.keys(all[0]!.flags).filter((k) => k.includes("/"))) { row(`filtr ${k}`, run(k)); console.log(`   pullback ${boot(pb, k)}`); }
    for (const w of Object.keys(all[0]!.flags).filter((k) => k.includes("ATR"))) {
      const g = pb.filter((t) => t.flags[w]);
      row(`${w}: tugun BOR`, g.filter((t) => !t.flags["336/0.7"]));
      row(`${w}: tugun YO'Q`, g.filter((t) => t.flags["336/0.7"]));
    }
    return;
  }
  line("BAZA (hozirgi live qoidalar)", all);
  line("  faqat pullback", all.filter((t) => t.setup === "pullback"));
  line("  faqat pullback SHORT", all.filter((t) => t.setup === "pullback" && t.side === "short"));
  console.log("\n══ Pullback savdolar: belgi BOR vs YO'Q ══");
  for (const k of Object.keys(all[0]!.flags)) {
    const pb = all.filter((t) => t.setup === "pullback");
    line(`${k}: BOR`, pb.filter((t) => t.flags[k]));
    line(`${k}: YO'Q`, pb.filter((t) => !t.flags[k]));
  }
  console.log("\n══ Filtr sifatida qayta o'ynatish (bloklansa, keyingi signal olinadi) ══");
  for (const k of Object.keys(all[0]!.flags)) line(`blok ${k}`, run(k));
}

async function live(): Promise<void> {
  const { default: mongoose } = await import("mongoose");
  await mongoose.connect(process.env.MONGODB_URI!);
  const docs = await mongoose.connection.db!.collection("fqsignals")
    .find({ strategy: { $in: ["fq_v3", null] } }).sort({ signalTime: 1 }).toArray();
  await mongoose.disconnect();
  const rows = (await pool(docs, 3, async (d) => {
    const at = new Date(d.signalTime as Date).getTime();
    try {
      const c = await kl(d.symbol as string, "1h", at - 499 * H, at + H - 1, (d.marketType as "spot" | "futures") ?? "futures");
      const t = c.findIndex((x) => x.openTime === at);
      return t < 250 ? null : { d, at, flags: flagger(c)(t, d.side as Side) };
    } catch (e) { console.log(`live ${d.symbol}: ${e instanceof Error ? e.message : e}`); return null; }
  })).filter((x) => x !== null);
  console.log(`Live fq_v3: ${docs.length} signal, ${rows.length} tekshirildi`);
  for (const r of rows.filter((r) => r.d.symbol === "1000SHIBUSDT").slice(-3))
    console.log(new Date(r.at).toISOString(), r.d.side, r.d.setup, "entry", r.d.entry, "SL", r.d.stopLoss, r.d.status, r.d.resultR, JSON.stringify(r.flags));
  const st = (xs: typeof rows) => {
    const c = xs.filter((x) => typeof x.d.resultR === "number");
    const R = c.reduce((a, x) => a + (x.d.resultR as number), 0);
    return `${xs.length} ta, yopilgan ${c.length}, SL ${c.filter((x) => x.d.status === "sl").length}, ${f(R, 1)}R, o'rtacha ${c.length ? f(R / c.length) : "-"}R`;
  };
  if (process.env.DUMP) await writeFile(process.env.DUMP, JSON.stringify(Object.fromEntries(rows.map((r) => [String(r.d._id), r.flags]))));
  const pb = rows.filter((r) => r.d.setup === "pullback");
  console.log("pullback:", st(pb));
  for (const k of Object.keys(rows[0]!.flags)) console.log(`${k.padEnd(15)} BOR: ${st(pb.filter((r) => r.flags[k]))}  |  YO'Q: ${st(pb.filter((r) => !r.flags[k]))}`);
}

(process.argv[2] === "live" ? live() : process.argv[2] === "all" ? Promise.all([live(), history()]) : history()).catch((e) => { console.error(e); process.exit(1); });
