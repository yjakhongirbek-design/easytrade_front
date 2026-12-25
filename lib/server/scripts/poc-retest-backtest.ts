/**
 * 4H "POC retest": narx POC dan yorib o'tadi (close), kamida 1 ATR uzoqlashadi, so'ng POC ga qaytganda yorilish tomonga kirish.
 *   npx tsx lib/server/scripts/poc-retest-backtest.ts
 * Faqat `.cache/backtest` dagi shamlar. POC yorilish shamidan OLDINGI shamlardan (kelajak ma'lumotisiz), 24 qator.
 * Nazorat: xuddi shu qoida, lekin POC o'rniga oraliqning o'rtasi (mid) — POC ning o'zi foyda beryaptimi?
 */
import { readFile, readdir } from "node:fs/promises";
import path from "node:path";
import { evaluateSignalOutcome } from "../services/fq-strategy/outcome";
import { volumeProfile } from "../services/fq-strategy/volume-profile";
import { calculateEMA } from "../services/indicators.service";
import { calculateATRSeries } from "../services/indicators.series";
import type { Candle } from "../types/index";

const DIR = path.join(process.cwd(), ".cache", "backtest");
const DAY = 86_400_000;
const CORE = "BTC ETH SOL XRP BNB DOGE ADA LINK AVAX DOT LTC BCH NEAR UNI AAVE ATOM FIL ETC SUI TRX".split(" ").map((s) => `${s}USDT`);
const OOS = "APT ARB OP INJ TIA SEI ICP HBAR XLM ALGO VET SAND AXS GALA CRV LDO RUNE STX IMX GRT 1000SHIB 1000PEPE".split(" ").map((s) => `${s}USDT`);

type Win = number | "swing";
type Level = "poc" | "mid";
interface Setup { t: number; d: 1 | -1; level: number; atr: number }
interface Trade { at: number; core: boolean; d: 1 | -1; net: number; gross: number; sl: boolean; trend: boolean }
interface Data { core: boolean; c: Candle[]; atr: number[]; stack: (t: number) => number; from: number }

const read = async (s: string, tf: string) => JSON.parse(await readFile(path.join(DIR, `${s}-${tf}.json`), "utf8")) as Candle[];

/** Retest shamlari: yorilish → ≥1 ATR uzoqlashish → 30 sham ichida darajaga birinchi qaytish. */
function setups(x: Data, win: Win, kind: Level): Setup[] {
  const { c, atr } = x;
  const out: Setup[] = [];
  for (let t = x.from; t < c.length - 1; t++) {
    for (const d of [-1, 1] as const) {
      if (d * (c[t]!.close - c[t - 1]!.close) <= 0) continue;
      let start = typeof win === "number" ? t - win : t - 90;
      if (win === "swing") {
        // Short: oxirgi 90 shamdagi eng past nuqtadan (long: eng balanddan), kamida 20 sham oldin.
        for (let i = t - 90; i <= t - 20; i++) if (d === -1 ? c[i]!.low < c[start]!.low : c[i]!.high > c[start]!.high) start = i;
      }
      const v = volumeProfile(c, t - 1, t - start, 24);
      const level = kind === "poc" ? v.poc : v.lo + 12 * v.step;
      if (!(d * (c[t - 1]!.close - level) <= 0 && d * (c[t]!.close - level) > 0)) continue;
      let before = 0;
      for (let i = t - 20; i < t; i++) if (d * (c[i]!.close - level) < 0) before++;
      if (before < 12) continue;
      let away = false;
      for (let j = t; j < Math.min(c.length - 1, t + 30); j++) {
        const b = c[j]!;
        if (away && (d === -1 ? b.high >= level : b.low <= level)) { out.push({ t: j, d, level, atr: atr[j - 1]! }); break; }
        if (d * (b.close - level) <= 0) break;
        if (d * ((d === -1 ? b.low : b.high) - level) >= atr[j]!) away = true;
      }
    }
  }
  return out.sort((a, b) => a.t - b.t);
}

function play(x: Data, list: Setup[], entry: "touch" | "close", k: number, tp2R: number): Trade[] {
  const out: Trade[] = [];
  let busy = -1;
  for (const s of list) {
    if (s.t <= busy) continue;
    const b = x.c[s.t]!;
    let price = s.level;
    let stop = s.level - s.d * k * s.atr;
    if (entry === "close") {
      if (s.d * (b.close - s.level) <= 0) continue;
      price = b.close;
      const ext = s.d === -1 ? b.high + 0.2 * s.atr : b.low - 0.2 * s.atr;
      stop = s.d === -1 ? Math.max(stop, ext) : Math.min(stop, ext);
    } else if (s.d * (b.open - s.level) < 0) price = b.open; // gap: limit ochilishda to'ladi
    const risk = Math.abs(price - stop);
    if (!(risk > 0)) continue;
    const cost = ((entry === "touch" ? 0.0009 : 0.0014) * price) / risk;
    let gross: number; let sl = false; let end = s.t;
    if (entry === "touch" && (s.d === -1 ? b.high >= stop : b.low <= stop)) { gross = -1; sl = true; }
    else {
      const o = evaluateSignalOutcome({ side: s.d === 1 ? "long" : "short", entry: price, stopLoss: stop, tp1: price + s.d * risk, tp2: price + s.d * tp2R * risk }, x.c.slice(s.t + 1, s.t + 169));
      if (o.resultR === null || o.closedAt === null) continue;
      gross = o.resultR; sl = o.status === "sl";
      while (x.c[end]!.closeTime < o.closedAt) end++;
    }
    busy = end;
    out.push({ at: b.openTime, core: x.core, d: s.d, gross, net: gross - cost, sl, trend: x.stack(b.openTime) === s.d });
  }
  return out;
}

const avg = (a: number[]) => (a.length ? a.reduce((x, y) => x + y, 0) / a.length : NaN);
const f = (x: number) => (Number.isFinite(x) ? `${x >= 0 ? "+" : ""}${x.toFixed(3)}` : "   -  ");

async function main(): Promise<void> {
  const files = new Set(await readdir(DIR));
  const symbols = [...CORE, ...OOS].filter((s) => files.has(`${s}-4h.json`) && files.has(`${s}-1d.json`));
  const raw = await Promise.all(symbols.map(async (s) => ({ s, c: await read(s, "4h"), day: await read(s, "1d") })));
  const end = Math.max(...raw.map((r) => r.c.at(-1)!.closeTime));
  const start = end - 730 * DAY, split = end - 365 * DAY;
  const data: Data[] = raw.map(({ s, c, day }) => {
    const cl = day.map((q) => q.close), e50 = calculateEMA(cl, 50), e200 = calculateEMA(cl, 200);
    const st = day.map((q, i) => (i < 199 ? 0 : q.close > e200[i]! && e50[i]! > e200[i]! ? 1 : q.close < e200[i]! && e50[i]! < e200[i]! ? -1 : 0));
    const stack = (time: number) => { let lo = 0, hi = day.length; while (lo < hi) { const m = (lo + hi) >> 1; if (day[m]!.closeTime <= time) lo = m + 1; else hi = m; } return lo ? st[lo - 1]! : 0; };
    const first = c.findIndex((q) => q.openTime >= start);
    return { core: CORE.includes(s), c, atr: calculateATRSeries(c, 14), stack, from: Math.max(200, first) };
  });
  console.log(`${data.filter((x) => x.core).length} CORE + ${data.filter((x) => !x.core).length} OOS, 4H, ${new Date(start).toISOString().slice(0, 10)} … ${new Date(end).toISOString().slice(0, 10)}, komissiya ayirilgan`);

  const buckets: ((t: Trade) => boolean)[] = [(t) => t.core && t.at < split, (t) => t.core && t.at >= split, (t) => !t.core && t.at < split, (t) => !t.core && t.at >= split];
  const row = (name: string, tr: Trade[]) => {
    const b = buckets.map((p) => avg(tr.filter(p).map((t) => t.net)));
    console.log(`${name.padEnd(44)} n${String(tr.length).padStart(5)} net ${f(avg(tr.map((t) => t.net)))} gross ${f(avg(tr.map((t) => t.gross)))} SL ${(avg(tr.map((t) => (t.sl ? 1 : 0))) * 100).toFixed(0)}% | C1 ${f(b[0]!)} C2 ${f(b[1]!)} O1 ${f(b[2]!)} O2 ${f(b[3]!)} ${b.every((q) => q > 0) ? "4/4 +" : ""}`);
  };
  const ci = (tr: Trade[]) => {
    const w = new Map<number, [number, number]>();
    for (const t of tr) { const i = Math.floor(t.at / (7 * DAY)); const a = w.get(i) ?? [0, 0]; a[0] += t.net; a[1]++; w.set(i, a); }
    const ws = [...w.values()];
    const m = Array.from({ length: 2000 }, () => { let r = 0, n = 0; for (let i = 0; i < ws.length; i++) { const q = ws[Math.floor(Math.random() * ws.length)]!; r += q[0]; n += q[1]; } return r / n; }).sort((a, b) => a - b);
    return `95%: ${f(m[50]!)} … ${f(m[1949]!)}`;
  };
  if (process.argv[2] === "shorts") return shorts(raw, data, end);
  for (const win of ["swing", 42, 84, 126] as Win[]) for (const kind of ["poc", "mid"] as Level[]) {
    const lists = data.map((x) => setups(x, win, kind));
    console.log(`\n== ${win === "swing" ? "low/high dan buzilishgacha" : `${win / 6} kunlik oyna`} · ${kind === "poc" ? "POC" : "NAZORAT: oraliq o'rtasi"} · retest ${lists.reduce((a, l) => a + l.length, 0)} ta`);
    for (const entry of ["close", "touch"] as const) for (const k of [1, 1.5]) for (const tp of [2.5, 5]) {
      const tr = data.flatMap((x, i) => play(x, lists[i]!, entry, k, tp));
      const name = `${entry === "close" ? "sham yopilgach" : "tegishda"} SL ${k}ATR TP2 ${tp}R`;
      row(name, tr);
      row("   1D trend bo'yicha", tr.filter((t) => t.trend));
      if (kind === "poc" && k === 1 && tp === 2.5) {
        row("   faqat short", tr.filter((t) => t.d === -1));
        row("   faqat long", tr.filter((t) => t.d === 1));
        console.log(`   hammasi ${ci(tr)} | trend bo'yicha ${ci(tr.filter((t) => t.trend))}`);
      }
    }
  }
}
/**
 * Faqat short, sham yopilgach, SL 1 ATR, TP2 2.5R: POC ustunligi yoki shunchaki bozor tushishi?
 * Tasodifiy nazorat: har savdoga o'sha coinda ±10 kun ichida tasodifiy vaqtdagi short (stop ATR karrasi bir xil), 30 marta.
 */
function shorts(raw: { s: string; c: Candle[] }[], data: Data[], end: number): void {
  let seed = 7;
  const rnd = () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 2 ** 32; };
  const periods: [string, number, number][] = [["2 yil", end - 730 * DAY, end], ["  1-yil", end - 730 * DAY, end - 365 * DAY], ["  2-yil", end - 365 * DAY, end], ["OLDINGI yil (sinalmagan)", end - 1095 * DAY, end - 730 * DAY]];
  for (const [name, a, b] of periods) {
    const xs = data.map((x) => ({ ...x, from: Math.max(200, x.c.findIndex((q) => q.openTime >= a)) })).map((x, i) => ({ x, s: raw[i]!.s })).filter(({ x }) => x.c[0]!.openTime < a + 60 * DAY);
    const move = avg(xs.map(({ x }) => { const p = x.c.filter((q) => q.openTime >= a && q.openTime < b); return p.length ? p.at(-1)!.close / p[0]!.close - 1 : NaN; }).filter(Number.isFinite));
    console.log(`\n${name}: ${new Date(a).toISOString().slice(0, 10)} … ${new Date(b).toISOString().slice(0, 10)}, ${xs.length} coin, o'rtacha narx o'zgarishi ${(move * 100).toFixed(0)}%`);
    for (const [win, kind] of [[30, "poc"], [42, "poc"], [54, "poc"], [66, "poc"], ["swing", "poc"], [42, "mid"], [54, "mid"], ["swing", "mid"]] as [Win, Level][]) {
      const real: number[] = [], ctl: number[] = [];
      let sl = 0;
      const wk = new Map<number, [number, number, number, number]>();
      for (const { x } of xs) {
        const list = setups(x, win, kind).filter((q) => q.d === -1);
        const tr = play(x, list, "close", 1, 2.5).filter((t) => t.at >= a && t.at < b);
        const idx = new Map(x.c.map((q, i) => [q.openTime, i]));
        for (const t of tr) {
          real.push(t.net); if (t.sl) sl++;
          const w = Math.floor(t.at / (7 * DAY)), z = wk.get(w) ?? [0, 0, 0, 0];
          z[0] += t.net; z[1]++;
          const i0 = idx.get(t.at)!, st = list.find((q) => q.t === i0)!;
          const mult = Math.max(st.level + st.atr, x.c[i0]!.high + 0.2 * st.atr) / st.atr - x.c[i0]!.close / st.atr;
          for (let r = 0; r < 30; r++) {
            const i = Math.min(x.c.length - 2, Math.max(200, i0 + Math.floor((rnd() - 0.5) * 120)));
            const p = x.c[i]!.close, risk = mult * x.atr[i]!;
            const o = evaluateSignalOutcome({ side: "short", entry: p, stopLoss: p + risk, tp1: p - risk, tp2: p - 2.5 * risk }, x.c.slice(i + 1, i + 169));
            if (o.resultR === null) continue;
            const n = o.resultR - (0.0014 * p) / risk;
            ctl.push(n); z[2] += n; z[3]++;
          }
          wk.set(w, z);
        }
      }
      const ws = [...wk.values()];
      const ds = Array.from({ length: 2000 }, () => { const q = [0, 0, 0, 0]; for (let i = 0; i < ws.length; i++) ws[Math.floor(rnd() * ws.length)]!.forEach((v, j) => { q[j]! += v; }); return q[0]! / q[1]! - q[2]! / q[3]!; }).sort((m, n) => m - n);
      console.log(`  ${`${win === "swing" ? "low→buzilish" : `${win / 6} kun`} ${kind}`.padEnd(18)} n${String(real.length).padStart(4)} ${f(avg(real))} SL ${((sl / real.length) * 100).toFixed(0)}% | tasodifiy short ${f(avg(ctl))} | farq ${f(avg(real) - avg(ctl))} (95%: ${f(ds[50]!)} … ${f(ds[1949]!)})`);
    }
  }
}
main().catch((e) => { console.error(e); process.exit(1); });
