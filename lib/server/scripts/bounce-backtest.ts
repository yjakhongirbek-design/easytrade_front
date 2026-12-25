/**
 * "Oversold bounce" (tarixdan topilgan): 4H, coin 24 soatda kuchli tushgan → keyingi ochilishda LONG, H sham ushlash.
 *   npx tsx lib/server/scripts/bounce-backtest.ts
 * Variantlar: tushish chegarasi, ushlash, SL, BTC rejim filtri (BTC 4H close > EMA(1200) ≈ 200 kunlik).
 */
import { readFile } from "node:fs/promises";
import path from "node:path";
import type { Candle } from "../types/index";
import { atrSeries, emaSeries } from "../services/swing/engine";
const U = "BTCUSDT,ETHUSDT,SOLUSDT,ZECUSDT,XRPUSDT,DOGEUSDT,BNBUSDT,NEARUSDT,ADAUSDT,LINKUSDT,AVAXUSDT,UNIUSDT,BCHUSDT,FILUSDT,AAVEUSDT,LTCUSDT,DOTUSDT,XLMUSDT,DASHUSDT,XMRUSDT,TRXUSDT,AXSUSDT,1000SHIBUSDT,HBARUSDT,CRVUSDT,ETCUSDT,SANDUSDT,DUSKUSDT,ZENUSDT,ATOMUSDT,GALAUSDT,CHZUSDT,ONEUSDT,ALGOUSDT,ENJUSDT,ONTUSDT,COTIUSDT,IOSTUSDT,GTCUSDT,DYDXUSDT,RLCUSDT,ARUSDT,ZILUSDT,BATUSDT,TRBUSDT,ROSEUSDT,OGNUSDT,COMPUSDT,VETUSDT,ALICEUSDT,MANAUSDT,STORJUSDT,SNXUSDT,ENSUSDT,RUNEUSDT,PEOPLEUSDT,LPTUSDT,RSRUSDT,EGLDUSDT,KAVAUSDT".split(",");
const OOS = Date.UTC(2024, 6, 1), COST = 0.0016;
const mean = (x: number[]) => (x.length ? x.reduce((a, b) => a + b, 0) / x.length : NaN);
(async () => {
  const data: { c: Candle[]; atr: number[] }[] = [];
  for (const s of U) { const c = JSON.parse(await readFile(path.join(process.cwd(), ".cache/research/4h", `${s}.json`), "utf8")) as Candle[]; data.push({ c, atr: atrSeries(c, 14) }); }
  const btc = data[0]!.c, bEma = emaSeries(btc, Number(process.env.REGIME_EMA ?? 1200));
  const bull = new Map(btc.map((b, i) => [b.openTime, Number.isFinite(bEma[i]!) && b.close > bEma[i]!]));
  console.log("variant                         |   n  savdo%  WR  | R/savdo | A-IS   A-OOS  B-IS   B-OOS (R) | kun t | yillar R jami");
  for (const drop of [0.048, 0.07, 0.1])
    for (const hold of [6, 18, 42])
      for (const sl of [0, 3])
        for (const regime of [false, true]) {
          const tr: { coin: number; t: number; r: number; ret: number }[] = [];
          data.forEach(({ c, atr }, ci) => {
            let busy = -1;
            for (let i = 200; i < c.length - hold - 1; i++) {
              if (i <= busy) continue;
              if (c[i]!.close / c[i - 6]!.close - 1 > -drop) continue;
              if (regime && !bull.get(c[i]!.openTime)) continue;
              const px = c[i + 1]!.open, a = atr[i]!;
              const stop = sl ? px - sl * a : 0, risk = sl ? px - stop : 2 * a;
              let exit = c[i + hold]!.close;
              if (sl) for (let j = i + 1; j <= i + hold; j++) if (c[j]!.low <= stop) { exit = Math.min(c[j]!.open, stop); break; }
              tr.push({ coin: ci, t: c[i]!.openTime, ret: (exit - px) / px - COST, r: (exit - px - COST * px) / risk });
              busy = i + hold;
            }
          });
          const b = [tr.filter((x) => x.coin < 30 && x.t < OOS), tr.filter((x) => x.coin < 30 && x.t >= OOS), tr.filter((x) => x.coin >= 30 && x.t < OOS), tr.filter((x) => x.coin >= 30 && x.t >= OOS)].map((p) => mean(p.map((x) => x.r)));
          const days = new Map<number, number[]>(); for (const x of tr) { const k = Math.floor(x.t / 864e5); (days.get(k) ?? days.set(k, []).get(k)!).push(x.r); }
          const dm = [...days.values()].map(mean), m = mean(dm), sd = Math.sqrt(mean(dm.map((v) => (v - m) ** 2)));
          const yrs = [2022, 2023, 2024, 2025, 2026].map((y) => tr.filter((x) => new Date(x.t).getUTCFullYear() === y).reduce((a, x) => a + x.r, 0));
          const ok = b.every((x) => x > 0) && yrs.filter((x) => x > 0).length >= 4 ? " ✅" : "";
          const sg = (x: number, d = 3) => `${x >= 0 ? "+" : ""}${x.toFixed(d)}`;
          console.log(`drop${(drop * 100).toFixed(1)}% hold${hold * 4}h SL${sl || "-"} ${regime ? "BULL" : "all "}`.padEnd(32) + `| ${String(tr.length).padStart(5)} ${sg(mean(tr.map((x) => x.ret)) * 100, 2)}% ${(tr.filter((x) => x.r > 0).length / tr.length * 100).toFixed(0)}% | ${sg(mean(tr.map((x) => x.r)))} | ${b.map((x) => sg(x)).join(" ")} | ${(m / (sd / Math.sqrt(dm.length))).toFixed(1)} | ${yrs.map((x) => sg(x, 0)).join(" ")}${ok}`);
        }
})();
