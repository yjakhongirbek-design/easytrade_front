/**
 * Volatil coinlarda skalping (5m) backtest, 2026-09-01..2026-11-24.
 *   npx tsx lib/server/scripts/scalp-backtest.ts
 * Universe har kuni: kunlik ATR% (oxirgi 14 kun) ≥ 10% va kechagi hajm ≥ $20M (o'sha kuni "volatil coinlar" ro'yxati).
 * Strategiyalar (signal 5m sham yopilishida, kirish keyingi ochilishda, SL/TP ATR(5m) da, max ushlash H sham):
 *   burst      — katta sham (≥ k×ATR) + hajm ≥ 3× + yopilish chekkada → shu yo'nalishda
 *   fade       — xuddi shu trigger, TESKARI yo'nalishda
 *   breakout   — 2 soatlik (24 sham) high/low yopilish bilan yorildi + hajm ≥ 2× → shu yo'nalishda
 *   bounce     — 1 soatda (12 sham) ≥ k×ATR tushish/ko'tarilish → teskari
 * Xarajat 0.08%/tomon. Bo'limlar: IS 09-01..10-14 / OOS 10-15..11-24; A/B — coin nomi bo'yicha (juft/toq).
 */
import { mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import path from "node:path";
import axios from "axios";
import type { Candle } from "../types/index";
import { atrSeries } from "../services/swing/engine";

const FROM = Date.UTC(2026, 8, 1);
const TO = Date.UTC(2026, 10, 25);
const SPLIT = Date.UTC(2026, 9, 15);
const DAY = 86_400_000;
const M5 = 300_000;
const COST = 0.0008;
const CACHE = path.join(process.cwd(), ".cache", "research");
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Har kun uchun volatil coinlar (1d keshdan, faqat o'sha kungacha bo'lgan ma'lumot). */
async function dailyUniverse(): Promise<Map<number, Set<string>>> {
  const out = new Map<number, Set<string>>();
  for (const f of await readdir(path.join(CACHE, "1d"))) {
    const s = f.slice(0, -5);
    if (/^(USDC|FDUSD|TUSD|BTCDOM|DEFI|BUSD)/.test(s)) continue;
    const c = JSON.parse(await readFile(path.join(CACHE, "1d", f), "utf8")) as Candle[];
    for (let i = 15; i < c.length; i++) {
      const day = c[i]!.openTime;
      if (day < FROM || day >= TO) continue;
      let atr = 0;
      for (let j = i - 14; j < i; j++)
        atr += Math.max(c[j]!.high - c[j]!.low, Math.abs(c[j]!.high - c[j - 1]!.close), Math.abs(c[j]!.low - c[j - 1]!.close)) / c[j - 1]!.close;
      atr = (atr / 14) * 100;
      if (atr >= 10 && c[i - 1]!.volume >= 20e6) (out.get(day) ?? out.set(day, new Set()).get(day)!).add(s);
    }
  }
  return out;
}

async function load5m(symbol: string): Promise<Candle[]> {
  const dir = path.join(CACHE, "5m-2026q4");
  const file = path.join(dir, `${symbol}.json`);
  try {
    return JSON.parse(await readFile(file, "utf8")) as Candle[];
  } catch {
    /* yuklaymiz */
  }
  const out: Candle[] = [];
  let cursor = FROM - 2 * DAY;
  while (cursor < TO) {
    let page: [number, string, string, string, string, string, number, string][] = [];
    for (let a = 0; ; a++) {
      try {
        ({ data: page } = await axios.get("https://fapi.binance.com/fapi/v1/klines", {
          params: { symbol, interval: "5m", startTime: cursor, endTime: TO, limit: 1500 },
          timeout: 20_000,
        }));
        break;
      } catch (e) {
        if (a >= 6) throw e;
        await sleep(axios.isAxiosError(e) && (e.response?.status === 429 || e.response?.status === 418) ? 65_000 : 3000 * (a + 1));
      }
    }
    if (!page.length) break;
    for (const k of page)
      out.push({ openTime: k[0], open: +k[1], high: +k[2], low: +k[3], close: +k[4], volume: +k[7], closeTime: k[6] });
    cursor = page.at(-1)![0] + M5;
    if (page.length < 1500) break;
    await sleep(500);
  }
  await mkdir(dir, { recursive: true });
  await writeFile(file, JSON.stringify(out));
  return out;
}

type Kind = "burst" | "fade" | "breakout" | "bounce";
interface Opt { kind: Kind; k: number; sl: number; tp: number; hold: number }
interface Trade { symbol: string; t: number; rGross: number; r: number }

function simulate(symbol: string, c: Candle[], days: Map<number, Set<string>>, o: Opt): Trade[] {
  const atr = atrSeries(c, 14);
  const out: Trade[] = [];
  let busyUntil = -1;
  for (let i = 60; i < c.length - o.hold - 1; i++) {
    if (i <= busyUntil) continue;
    const b = c[i]!;
    const day = Math.floor(b.openTime / DAY) * DAY;
    if (!days.get(day)?.has(symbol)) continue;
    const a = atr[i]!;
    if (!(a > 0)) continue;
    let vol = 0;
    for (let j = i - 48; j < i; j++) vol += c[j]!.volume;
    const vr = b.volume / (vol / 48 || 1e-12);
    let dir: 1 | -1 | 0 = 0;
    if (o.kind === "burst" || o.kind === "fade") {
      const range = b.high - b.low;
      if (range >= o.k * a && vr >= 3) {
        const pos = (b.close - b.low) / range;
        const d = pos >= 0.8 ? 1 : pos <= 0.2 ? -1 : 0;
        dir = (o.kind === "burst" ? d : -d) as 1 | -1 | 0;
      }
    } else if (o.kind === "breakout") {
      let hi = -Infinity, lo = Infinity;
      for (let j = i - 24; j < i; j++) { hi = Math.max(hi, c[j]!.high); lo = Math.min(lo, c[j]!.low); }
      if (vr >= 2 && b.close > hi && c[i - 1]!.close <= hi) dir = 1;
      else if (vr >= 2 && b.close < lo && c[i - 1]!.close >= lo) dir = -1;
    } else {
      const move = (b.close - c[i - 12]!.close) / a;
      dir = move <= -o.k ? 1 : move >= o.k ? -1 : 0;
    }
    if (!dir) continue;
    const px = c[i + 1]!.open;
    const stop = px - dir * o.sl * a, tp = px + dir * o.tp * a, risk = o.sl * a;
    let exit = c[i + o.hold]!.close, end = i + o.hold;
    for (let j = i + 1; j <= i + o.hold; j++) {
      const x = c[j]!;
      if (dir === 1 ? x.low <= stop : x.high >= stop) { exit = dir === 1 ? Math.min(x.open, stop) : Math.max(x.open, stop); end = j; break; }
      if (dir === 1 ? x.high >= tp : x.low <= tp) { exit = tp; end = j; break; }
    }
    const rGross = (dir * (exit - px)) / risk;
    out.push({ symbol, t: b.openTime, rGross, r: rGross - (2 * COST * px) / risk });
    busyUntil = end;
  }
  return out;
}

const mean = (x: number[]) => (x.length ? x.reduce((a, b) => a + b, 0) / x.length : NaN);
const hashA = (s: string) => [...s].reduce((a, ch) => a + ch.charCodeAt(0), 0) % 2 === 0;

async function main() {
  const days = await dailyUniverse();
  const freq = new Map<string, number>();
  for (const set of days.values()) for (const s of set) freq.set(s, (freq.get(s) ?? 0) + 1);
  const symbols = [...freq.entries()].sort((a, b) => b[1] - a[1]).slice(0, 60).map(([s]) => s);
  console.log(`kunlar ${days.size}, kuniga o'rtacha ${(mean([...days.values()].map((s) => s.size))).toFixed(1)} volatil coin, yuklanadi ${symbols.length}`);
  const data: { s: string; c: Candle[] }[] = [];
  for (const s of symbols) {
    try {
      data.push({ s, c: await load5m(s) });
    } catch (e) {
      console.log(s, "ERR", (e as Error).message);
    }
  }
  const sg = (x: number, d = 3) => `${x >= 0 ? "+" : ""}${x.toFixed(d)}`;
  console.log("variant                          |     n  WR  | R brutto  R sof | A-IS   A-OOS  B-IS   B-OOS (sof) | xarajat R");
  const grid: Opt[] = [];
  for (const kind of ["burst", "fade", "breakout", "bounce"] as Kind[])
    for (const k of kind === "breakout" ? [0] : kind === "bounce" ? [4, 6] : [2, 3])
      for (const [sl, tp] of [[1, 1], [1, 2], [1.5, 1.5], [2, 3]] as const)
        for (const hold of [6, 24]) grid.push({ kind, k, sl, tp, hold });
  for (const o of grid) {
    const tr = data.flatMap((d) => simulate(d.s, d.c, days, o));
    if (tr.length < 50) continue;
    const b = [
      tr.filter((t) => hashA(t.symbol) && t.t < SPLIT),
      tr.filter((t) => hashA(t.symbol) && t.t >= SPLIT),
      tr.filter((t) => !hashA(t.symbol) && t.t < SPLIT),
      tr.filter((t) => !hashA(t.symbol) && t.t >= SPLIT),
    ].map((p) => sg(mean(p.map((t) => t.r))));
    const ok = b.every((x) => !x.startsWith("-")) ? " ✅" : "";
    console.log(
      `${o.kind} k${o.k} sl${o.sl} tp${o.tp} ${o.hold * 5}min`.padEnd(33) +
        `| ${String(tr.length).padStart(5)} ${((tr.filter((t) => t.r > 0).length / tr.length) * 100).toFixed(0)}% | ${sg(mean(tr.map((t) => t.rGross)))}  ${sg(mean(tr.map((t) => t.r)))} | ${b.join(" ")} | ${sg(mean(tr.map((t) => t.rGross - t.r)), 2)}${ok}`,
    );
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
