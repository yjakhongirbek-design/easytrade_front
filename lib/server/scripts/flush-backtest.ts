/**
 * Liquidation flush (proxy) event study + R backtest, 1H, 60 perp (swing/snr bilan bir xil universe va bo'limlar).
 *   npx tsx lib/server/scripts/flush-backtest.ts
 * Hodisa: N soatda narx ≥ k × ATR tushdi (yoki ko'tarildi — "squeeze") va hajm ≥ m × o'rtacha.
 * Kirish: hodisa shami yopilishida (yoki tasdiq: keyingi sham yashil yopilsa). Bir coinda 24 soatda ≤ 1 hodisa.
 * Natija: H soatdan keyingi sof daromad (xarajat 0.16% aylanma) va R-variant (SL hodisa ekstremumi − 0.5 ATR, TP 2R, max 72h).
 */
import { readFile } from "node:fs/promises";
import path from "node:path";
import type { Candle } from "../types/index";
import { atrSeries } from "../services/swing/engine";

const UNIVERSE =
  "BTCUSDT,ETHUSDT,SOLUSDT,ZECUSDT,XRPUSDT,DOGEUSDT,BNBUSDT,NEARUSDT,ADAUSDT,LINKUSDT,AVAXUSDT,UNIUSDT,BCHUSDT,FILUSDT,AAVEUSDT,LTCUSDT,DOTUSDT,XLMUSDT,DASHUSDT,XMRUSDT,TRXUSDT,AXSUSDT,1000SHIBUSDT,HBARUSDT,CRVUSDT,ETCUSDT,SANDUSDT,DUSKUSDT,ZENUSDT,ATOMUSDT,GALAUSDT,CHZUSDT,ONEUSDT,ALGOUSDT,ENJUSDT,ONTUSDT,COTIUSDT,IOSTUSDT,GTCUSDT,DYDXUSDT,RLCUSDT,ARUSDT,ZILUSDT,BATUSDT,TRBUSDT,ROSEUSDT,OGNUSDT,COMPUSDT,VETUSDT,ALICEUSDT,MANAUSDT,STORJUSDT,SNXUSDT,ENSUSDT,RUNEUSDT,PEOPLEUSDT,LPTUSDT,RSRUSDT,EGLDUSDT,KAVAUSDT".split(
    ",",
  );
const SET_A = new Set(UNIVERSE.slice(0, 30));
const OOS = Date.UTC(2024, 6, 1);
const COST = 0.0016;

interface Ev {
  symbol: string;
  t: number;
  ret: Record<number, number>;
  r: number;
}

const load = async (s: string) =>
  JSON.parse(await readFile(path.join(process.cwd(), ".cache", "research", "1h", `${s}.json`), "utf8")) as Candle[];

function events(
  symbol: string,
  c: Candle[],
  atr: number[],
  btcMove: Map<number, number>,
  o: { n: number; k: number; m: number; dir: 1 | -1; confirm: boolean; market: "any" | "solo" | "broad" },
): Ev[] {
  const out: Ev[] = [];
  let last = -Infinity;
  for (let i = 80; i < c.length - 73; i++) {
    const a = atr[i - o.n]!;
    if (!(a > 0)) continue;
    const move = (c[i]!.close - c[i - o.n]!.close) / a;
    // dir = 1: tushish (long flush), dir = −1: keskin ko'tarilish (short)
    if (o.dir === 1 ? move > -o.k : move < o.k) continue;
    let vol = 0;
    for (let j = i - o.n + 1; j <= i; j++) vol += c[j]!.volume;
    let base = 0;
    for (let j = i - 72 - o.n; j < i - o.n; j++) base += c[j]!.volume;
    if (vol / o.n < o.m * (base / 72)) continue;
    if (i - last < 24) continue;
    if (o.market !== "any") {
      const b = btcMove.get(c[i]!.openTime);
      if (b === undefined) continue;
      const broad = o.dir === 1 ? b <= -1.5 : b >= 1.5; // BTC ham shu N soatda ≥ 1.5% harakat qilgan
      if (o.market === "broad" ? !broad : broad) continue;
    }
    let e = i;
    if (o.confirm) {
      e = i + 1;
      const g = c[e]!;
      if (o.dir === 1 ? g.close <= g.open : g.close >= g.open) continue;
    }
    last = i;
    const px = c[e]!.close;
    const ret: Record<number, number> = {};
    for (const h of [6, 24, 72]) ret[h] = (o.dir * (c[e + h]!.close - px)) / px - COST;
    // R-variant
    let ext = o.dir === 1 ? Infinity : -Infinity;
    for (let j = i - o.n + 1; j <= e; j++) ext = o.dir === 1 ? Math.min(ext, c[j]!.low) : Math.max(ext, c[j]!.high);
    const stop = ext - o.dir * 0.5 * atr[e]!;
    const risk = Math.abs(px - stop);
    const tp = px + o.dir * 2 * risk;
    let r = 0;
    let done = false;
    for (let j = e + 1; j <= e + 72 && !done; j++) {
      const b = c[j]!;
      if (o.dir === 1 ? b.low <= stop : b.high >= stop) (r = -1), (done = true);
      else if (o.dir === 1 ? b.high >= tp : b.low <= tp) (r = 2), (done = true);
    }
    if (!done) r = (o.dir * (c[e + 72]!.close - px)) / risk;
    r -= (COST * px) / risk;
    out.push({ symbol, t: c[i]!.openTime, ret, r });
  }
  return out;
}

const mean = (x: number[]) => (x.length ? x.reduce((a, b) => a + b, 0) / x.length : 0);

async function main() {
  const data: { s: string; c: Candle[]; atr: number[] }[] = [];
  for (const s of UNIVERSE) {
    const c = await load(s);
    data.push({ s, c, atr: atrSeries(c, 14) });
  }
  const btc = data[0]!.c;
  const btcMoves: Record<number, Map<number, number>> = {};
  for (const n of [1, 3, 6]) {
    const m = new Map<number, number>();
    for (let i = n; i < btc.length; i++) m.set(btc[i]!.openTime, ((btc[i]!.close - btc[i - n]!.close) / btc[i - n]!.close) * 100);
    btcMoves[n] = m;
  }
  // Bazaviy chiziq: tasodifiy kirishning o'rtacha 24h daromadi (bozor drift'i)
  console.log("variant                                   |    n  | 6h      24h     72h    (net %) | R avg  A-IS   A-OOS  B-IS   B-OOS | yillar R");
  const sg = (x: number, d = 2) => `${x >= 0 ? "+" : ""}${x.toFixed(d)}`;
  for (const dir of (process.env.PCT ? [1] : [1, -1]) as (1 | -1)[])
    for (const n of [1, 3, 6])
      for (const k of [4, 6, 8])
        for (const m of [2, 3])
          for (const confirm of [false, true])
            for (const market of (process.env.PCT ? ["broad"] : ["any", "solo", "broad"]) as ("any" | "solo" | "broad")[]) {
              const o = { n, k, m, dir, confirm, market };
              const ev = data.flatMap((d) => (d.s === "BTCUSDT" && market !== "any" ? [] : events(d.s, d.c, d.atr, btcMoves[n]!, o)));
              if (ev.length < 60) continue;
              const isA = (e: Ev) => SET_A.has(e.symbol);
              const b = [
                ev.filter((e) => isA(e) && e.t < OOS),
                ev.filter((e) => isA(e) && e.t >= OOS),
                ev.filter((e) => !isA(e) && e.t < OOS),
                ev.filter((e) => !isA(e) && e.t >= OOS),
              ].map((x) => sg(mean(x.map((e) => e.r))));
              const yrs = [2022, 2023, 2024, 2025, 2026].map((y) =>
                sg(ev.filter((e) => new Date(e.t).getUTCFullYear() === y).reduce((a, e) => a + e.r, 0), 0),
              );
              if (process.env.PCT) {
                const pb = [
                  ev.filter((e) => isA(e) && e.t < OOS),
                  ev.filter((e) => isA(e) && e.t >= OOS),
                  ev.filter((e) => !isA(e) && e.t < OOS),
                  ev.filter((e) => !isA(e) && e.t >= OOS),
                ].map((x) => sg(mean(x.map((e) => e.ret[72]!)) * 100));
                const py = [2022, 2023, 2024, 2025, 2026].map((y) => sg(mean(ev.filter((e) => new Date(e.t).getUTCFullYear() === y).map((e) => e.ret[72]!)) * 100));
                const days = new Set(ev.map((e) => Math.floor(e.t / 86_400_000))).size;
                console.log(`${dir === 1 ? "FLUSH→LONG " : "PUMP→SHORT "} n${n} k${k} vol${m} ${confirm ? "conf" : "    "} ${market}`.padEnd(42) + `| n${ev.length} kun${days} | 72h% A-IS/A-OOS/B-IS/B-OOS ${pb.join(" ")} | yillar ${py.join(" ")}`);
                continue;
              }
              console.log(
                `${dir === 1 ? "FLUSH→LONG " : "PUMP→SHORT "} n${n} k${k} vol${m} ${confirm ? "conf" : "    "} ${market.padEnd(5)}`.padEnd(42) +
                  `| ${String(ev.length).padStart(5)} | ${[6, 24, 72].map((h) => sg(mean(ev.map((e) => e.ret[h]!)) * 100).padStart(6)).join("  ")} | ${sg(mean(ev.map((e) => e.r)))} ${b.join(" ")} | ${yrs.join(" ")}`,
              );
            }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
