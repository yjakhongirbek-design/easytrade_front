/**
 * "Bank manipulation" / AMD: Osiyo diapazoni → London sweep → qaytish. 15m, 30 perp (A: top 15, B: 31–45), 2022–2026.
 *   npx tsx lib/server/scripts/asia-sweep-backtest.ts
 * Qoidalar (har kuni, UTC):
 *   1. Osiyo diapazoni: 00:00–06:59 dagi high (AH) / low (AL).
 *   2. London oynasi 07:00–09:59: narx AH dan yuqoriga chiqqan (sweep), keyin 15m sham AH dan PASTDA yopilsa → SHORT
 *      shu yopilishda (AL uchun teskari — LONG). Kuniga bitta savdo, birinchi sweep.
 *      Sweep chuqurligi ≤ `maxSweep` × diapazon (aks holda bu haqiqiy breakout).
 *   3. SL: sweep ekstremumi + `buf` × ATR(15m). TP: diapazonning qarama-qarshi tomoni / 2R / 3R. 20:00 UTC da yopiladi.
 * Xarajat 0.08%/tomon. Natija: xarajatsiz va xarajat bilan R.
 */
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import axios from "axios";
import type { Candle } from "../types/index";
import { atrSeries, emaSeries } from "../services/swing/engine";

const ALL =
  "BTCUSDT,ETHUSDT,SOLUSDT,ZECUSDT,XRPUSDT,DOGEUSDT,BNBUSDT,NEARUSDT,ADAUSDT,LINKUSDT,AVAXUSDT,UNIUSDT,BCHUSDT,FILUSDT,AAVEUSDT,LTCUSDT,DOTUSDT,XLMUSDT,DASHUSDT,XMRUSDT,TRXUSDT,AXSUSDT,1000SHIBUSDT,HBARUSDT,CRVUSDT,ETCUSDT,SANDUSDT,DUSKUSDT,ZENUSDT,ATOMUSDT,GALAUSDT,CHZUSDT,ONEUSDT,ALGOUSDT,ENJUSDT,ONTUSDT,COTIUSDT,IOSTUSDT,GTCUSDT,DYDXUSDT,RLCUSDT,ARUSDT,ZILUSDT,BATUSDT,TRBUSDT".split(
    ",",
  );
const UNIVERSE = [...ALL.slice(0, 15), ...ALL.slice(30, 45)];
const SET_A = new Set(ALL.slice(0, 15));
const START = Date.UTC(2022, 0, 1);
const OOS = Date.UTC(2024, 6, 1);
const M15 = 15 * 60_000;
const COST = 0.0008;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function load(symbol: string): Promise<Candle[]> {
  const dir = path.join(process.cwd(), ".cache", "research", "15m");
  const file = path.join(dir, `${symbol}.json`);
  try {
    return JSON.parse(await readFile(file, "utf8")) as Candle[];
  } catch {
    /* yuklaymiz */
  }
  const out: Candle[] = [];
  let cursor = START;
  const end = Date.now();
  while (cursor < end) {
    let page: [number, string, string, string, string, string, number, string][] = [];
    for (let a = 0; ; a++) {
      try {
        ({ data: page } = await axios.get("https://fapi.binance.com/fapi/v1/klines", {
          params: { symbol, interval: "15m", startTime: cursor, endTime: end, limit: 1500 },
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
    cursor = page.at(-1)![0] + M15;
    if (page.length < 1500) break;
    await sleep(350);
  }
  const closed = out.filter((c) => c.closeTime <= end);
  await mkdir(dir, { recursive: true });
  await writeFile(file, JSON.stringify(closed));
  return closed;
}

interface Opt {
  maxSweep: number;
  buf: number;
  tp: "range" | "2R" | "3R";
  /** 0 = yo'q; aks holda diapazon ≤ shuncha × ATR(15m) (tor Osiyo). */
  maxRangeAtr: number;
  /** Trend: true bo'lsa faqat EMA(960 ≈ 10 kun) yo'nalishida. */
  trend: boolean;
}

interface Trade { symbol: string; t: number; side: 1 | -1; rGross: number; r: number }

function simulate(symbol: string, c: Candle[], o: Opt): Trade[] {
  const atr = atrSeries(c, 14);
  const ema = emaSeries(c, o.trend ? 960 : 0);
  const out: Trade[] = [];
  const byDay = new Map<number, number>(); // kun → 00:00 sham indeksi
  for (let i = 0; i < c.length; i++) if (c[i]!.openTime % 86_400_000 === 0) byDay.set(c[i]!.openTime, i);
  for (const [day, s] of byDay) {
    // 00:00..06:45 = 28 sham, London 07:00..09:45 = 12 sham, 20:00 gacha = 80 sham
    if (s + 80 >= c.length || c[s + 79]!.openTime !== day + 79 * M15) continue;
    let AH = -Infinity, AL = Infinity;
    for (let j = s; j < s + 28; j++) { AH = Math.max(AH, c[j]!.high); AL = Math.min(AL, c[j]!.low); }
    const width = AH - AL;
    const a0 = atr[s + 27]!;
    if (!(width > 0) || !(a0 > 0)) continue;
    if (o.maxRangeAtr > 0 && width / a0 > o.maxRangeAtr) continue;
    let ext = { hi: -Infinity, lo: Infinity };
    let entry: { i: number; side: 1 | -1; px: number; stop: number } | null = null;
    for (let j = s + 28; j < s + 40 && !entry; j++) {
      const b = c[j]!;
      ext = { hi: Math.max(ext.hi, b.high), lo: Math.min(ext.lo, b.low) };
      const sweptHi = ext.hi > AH && ext.hi - AH <= o.maxSweep * width;
      const sweptLo = ext.lo < AL && AL - ext.lo <= o.maxSweep * width;
      // Haqiqiy breakout (juda chuqur) — kun bekor
      if (ext.hi - AH > o.maxSweep * width || AL - ext.lo > o.maxSweep * width) break;
      if (sweptHi && b.close < AH) entry = { i: j, side: -1, px: b.close, stop: ext.hi + o.buf * atr[j]! };
      else if (sweptLo && b.close > AL) entry = { i: j, side: 1, px: b.close, stop: ext.lo - o.buf * atr[j]! };
    }
    if (!entry) continue;
    if (o.trend && Number.isFinite(ema[entry.i]!) && (entry.side === 1 ? entry.px < ema[entry.i]! : entry.px > ema[entry.i]!)) continue;
    const risk = Math.abs(entry.px - entry.stop);
    if (!(risk > 0)) continue;
    const tp =
      o.tp === "range" ? (entry.side === -1 ? AL : AH) : entry.px + entry.side * (o.tp === "2R" ? 2 : 3) * risk;
    if (entry.side * (tp - entry.px) <= 0) continue;
    let exit = c[s + 79]!.close;
    for (let j = entry.i + 1; j < s + 80; j++) {
      const b = c[j]!;
      const hitSl = entry.side === 1 ? b.low <= entry.stop : b.high >= entry.stop;
      const hitTp = entry.side === 1 ? b.high >= tp : b.low <= tp;
      if (hitSl) { exit = entry.side === 1 ? Math.min(b.open, entry.stop) : Math.max(b.open, entry.stop); break; }
      if (hitTp) { exit = tp; break; }
    }
    const rGross = (entry.side * (exit - entry.px)) / risk;
    out.push({ symbol, t: day, side: entry.side, rGross, r: rGross - (2 * COST * entry.px) / risk });
  }
  return out;
}

const mean = (x: number[]) => (x.length ? x.reduce((a, b) => a + b, 0) / x.length : NaN);

async function main() {
  const data: { s: string; c: Candle[] }[] = [];
  let k = 0;
  const queue = [...UNIVERSE];
  await Promise.all(
    [0, 1].map(async () => {
      while (queue.length) {
        const s = queue.shift()!;
        try {
          data.push({ s, c: await load(s) });
          console.log(`${++k}/${UNIVERSE.length} ${s}`);
        } catch (e) {
          console.log(s, "ERR", (e as Error).message);
        }
      }
    }),
  );
  const sg = (x: number, d = 3) => `${x >= 0 ? "+" : ""}${x.toFixed(d)}`;
  console.log("\nvariant                                  |    n  WR  | R brutto  R sof | A-IS   A-OOS  B-IS   B-OOS (sof) | yillar sof R");
  for (const maxSweep of [0.5, 1])
    for (const buf of [0.1, 0.5])
      for (const tp of ["range", "2R", "3R"] as const)
        for (const maxRangeAtr of [0, 12])
          for (const trend of [false, true]) {
            const o = { maxSweep, buf, tp, maxRangeAtr, trend };
            const tr = data.flatMap((d) => simulate(d.s, d.c, o));
            const b = [
              tr.filter((t) => SET_A.has(t.symbol) && t.t < OOS),
              tr.filter((t) => SET_A.has(t.symbol) && t.t >= OOS),
              tr.filter((t) => !SET_A.has(t.symbol) && t.t < OOS),
              tr.filter((t) => !SET_A.has(t.symbol) && t.t >= OOS),
            ].map((p) => sg(mean(p.map((t) => t.r))));
            const yrs = [2022, 2023, 2024, 2025, 2026].map((y) => sg(tr.filter((t) => new Date(t.t).getUTCFullYear() === y).reduce((a, t) => a + t.r, 0), 0));
            console.log(
              `sweep≤${maxSweep} buf${buf} tp:${tp} ${maxRangeAtr ? "tor" : "hammasi"} ${trend ? "trend" : ""}`.padEnd(41) +
                `| ${String(tr.length).padStart(5)} ${((tr.filter((t) => t.r > 0).length / tr.length) * 100).toFixed(0)}% | ${sg(mean(tr.map((t) => t.rGross)))}  ${sg(mean(tr.map((t) => t.r)))} | ${b.join(" ")} | ${yrs.join(" ")}`,
            );
          }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
