/**
 * Malaysian SNR backtest (lib/server/services/snr/engine.ts).
 *   npx tsx lib/server/scripts/snr-backtest.ts [4h|1h|all]
 * Universe va bo'limlar swing-backtest bilan bir xil: 60 eski perp, A = top 30, B = 31–60, IS < 2024-07 ≤ OOS.
 */
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import axios from "axios";
import type { Candle } from "../types/index";
import { SNR_CONFIG, confirmLevel, pruneLevels, touchLevels, type SnrConfig, type SnrLevel } from "../services/snr/engine";
import { SWING_CONFIG, atrSeries, costR, emaSeries, openPosition, stepPosition, type SwingConfig } from "../services/swing/engine";

const UNIVERSE =
  "BTCUSDT,ETHUSDT,SOLUSDT,ZECUSDT,XRPUSDT,DOGEUSDT,BNBUSDT,NEARUSDT,ADAUSDT,LINKUSDT,AVAXUSDT,UNIUSDT,BCHUSDT,FILUSDT,AAVEUSDT,LTCUSDT,DOTUSDT,XLMUSDT,DASHUSDT,XMRUSDT,TRXUSDT,AXSUSDT,1000SHIBUSDT,HBARUSDT,CRVUSDT,ETCUSDT,SANDUSDT,DUSKUSDT,ZENUSDT,ATOMUSDT,GALAUSDT,CHZUSDT,ONEUSDT,ALGOUSDT,ENJUSDT,ONTUSDT,COTIUSDT,IOSTUSDT,GTCUSDT,DYDXUSDT,RLCUSDT,ARUSDT,ZILUSDT,BATUSDT,TRBUSDT,ROSEUSDT,OGNUSDT,COMPUSDT,VETUSDT,ALICEUSDT,MANAUSDT,STORJUSDT,SNXUSDT,ENSUSDT,RUNEUSDT,PEOPLEUSDT,LPTUSDT,RSRUSDT,EGLDUSDT,KAVAUSDT".split(
    ",",
  );
const SET_A = new Set(UNIVERSE.slice(0, 30));
const START = Date.UTC(2022, 0, 1);
const OOS = Date.UTC(2024, 6, 1);
const MS: Record<string, number> = { "1h": 3_600_000, "4h": 4 * 3_600_000 };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function load(symbol: string, interval: string): Promise<Candle[]> {
  const dir = path.join(process.cwd(), ".cache", "research", interval);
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
          params: { symbol, interval, startTime: cursor, endTime: end, limit: 1500 },
          timeout: 20_000,
        }));
        break;
      } catch (e) {
        if (a >= 5) throw e;
        await sleep(axios.isAxiosError(e) && (e.response?.status === 429 || e.response?.status === 418) ? 60_000 : 3000 * (a + 1));
      }
    }
    if (!page.length) break;
    for (const k of page)
      out.push({ openTime: k[0], open: +k[1], high: +k[2], low: +k[3], close: +k[4], volume: +k[7], closeTime: k[6] });
    cursor = page.at(-1)![0] + MS[interval]!;
    if (page.length < 1500) break;
    await sleep(150);
  }
  const closed = out.filter((c) => c.closeTime <= end);
  await mkdir(dir, { recursive: true });
  await writeFile(file, JSON.stringify(closed));
  return closed;
}

async function loadFunding(symbol: string): Promise<{ t: number; r: number }[]> {
  try {
    return JSON.parse(await readFile(path.join(process.cwd(), ".cache", "research", "funding", `${symbol}.json`), "utf8"));
  } catch {
    return [];
  }
}

interface Trade {
  symbol: string;
  side: "LONG" | "SHORT";
  entryT: number;
  exitT: number;
  r: number;
}

function simulate(symbol: string, c: Candle[], funding: { t: number; r: number }[], snr: SnrConfig, exit: SwingConfig): Trade[] {
  const atr = atrSeries(c, 14);
  const ema = emaSeries(c, snr.trendEma);
  const trades: Trade[] = [];
  let levels: SnrLevel[] = [];
  let pos: ReturnType<typeof openPosition> | null = null;
  let entryT = 0;
  const close = (exitT: number) => {
    const p = pos!;
    const risk = Math.abs(p.entry - p.initialStop) / p.entry;
    let f = 0;
    for (const x of funding) if (x.t > entryT && x.t <= exitT) f += x.r;
    trades.push({ symbol, side: p.side, entryT, exitT, r: p.realizedR - costR(p, exit) + ((p.side === "LONG" ? -f : f) / risk) * 0.75 });
    pos = null;
  };
  for (let i = 2; i < c.length; i++) {
    // Darajalar har doim yangilanadi (pozitsiya ochiq bo'lsa ham tegishlar ularni "unfresh" qiladi).
    const hit = touchLevels(levels, c, i, atr, ema, snr);
    if (pos) {
      const ev = stepPosition(pos, c[i]!, atr[i]!, exit);
      if (ev.some((e) => e.type === "stop")) close(c[i]!.closeTime);
    } else if (hit) {
      pos = openPosition(hit);
      entryT = c[i]!.openTime;
      // Kirish shamida SL ham tegsa — konservativ: −1R.
      const b = c[i]!;
      if (hit.side === "SHORT" ? b.high >= hit.stop : b.low <= hit.stop) {
        pos.realizedR = -1;
        pos.remaining = 0;
        close(b.closeTime);
      }
    }
    const L = confirmLevel(c, i, atr);
    if (L) levels.push(L);
    if (i % 200 === 0) levels = pruneLevels(levels);
  }
  return trades;
}

function portfolio(all: Trade[], maxOpen: number): Trade[] {
  const sorted = [...all].sort((a, b) => a.entryT - b.entryT);
  const open: Trade[] = [];
  const taken: Trade[] = [];
  for (const t of sorted) {
    for (let k = open.length - 1; k >= 0; k--) if (open[k]!.exitT <= t.entryT) open.splice(k, 1);
    if (open.length >= maxOpen) continue;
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

const EXITS: Record<string, Partial<SwingConfig>> = {
  rr2: { tp1R: 2, tp1Frac: 1, trailAtr: 1e9 },
  rr3: { tp1R: 3, tp1Frac: 1, trailAtr: 1e9 },
  "tp1.5+trail3": { tp1R: 1.5, tp1Frac: 0.5, trailAtr: 3 },
  "tp2+trail5": { tp1R: 2, tp1Frac: 0.5, trailAtr: 5 },
};

async function main() {
  const which = process.argv[2] ?? "all";
  const tfs = which === "all" ? ["4h", "1h"] : [which];
  for (const tf of tfs) {
    const data: { symbol: string; c: Candle[]; f: { t: number; r: number }[] }[] = [];
    for (const s of UNIVERSE) {
      try {
        data.push({ symbol: s, c: await load(s, tf), f: await loadFunding(s) });
      } catch (e) {
        console.log(s, "ERR", (e as Error).message);
      }
    }
    console.log(`\n######## ${tf}: ${data.length} coin, BTC ${data[0]!.c.length} sham`);
    console.log("variant                              | portfel n   total  PF   DD | WR  | A-IS   A-OOS  B-IS   B-OOS | L/S | yillar");
    const sgn = (x: number, d = 3) => `${x >= 0 ? "+" : ""}${x.toFixed(d)}`;
    for (const minAwayAtr of (process.env.SNR_AWAY ?? "1,2,4").split(",").map(Number))
      for (const slAtr of (process.env.SNR_SL ?? "0.5,1").split(",").map(Number))
        for (const trendEma of [0, 200])
          for (const [exitName, exitOver] of Object.entries(EXITS)) {
            const snr = { ...SNR_CONFIG, minAwayAtr, slAtr, trendEma, tp1R: exitOver.tp1R! };
            const exit = { ...SWING_CONFIG, ...exitOver };
            const raw = data.flatMap((d) => simulate(d.symbol, d.c, d.f, snr, exit));
            const pf = portfolio(raw, 10);
            const P = stats(pf);
            const isA = (t: Trade) => SET_A.has(t.symbol);
            const b = [
              raw.filter((t) => isA(t) && t.entryT < OOS),
              raw.filter((t) => isA(t) && t.entryT >= OOS),
              raw.filter((t) => !isA(t) && t.entryT < OOS),
              raw.filter((t) => !isA(t) && t.entryT >= OOS),
            ].map((x) => sgn(stats(x).avg));
            const yrs = [2022, 2023, 2024, 2025, 2026].map((y) => sgn(stats(pf.filter((t) => new Date(t.entryT).getUTCFullYear() === y)).total, 0));
            console.log(
              `away${minAwayAtr} sl${slAtr} ema${trendEma} ${exitName}`.padEnd(37) +
                `| ${String(P.n).padStart(5)} ${sgn(P.total, 0).padStart(6)}R ${P.pf.toFixed(2)} ${P.dd.toFixed(0).padStart(4)} | ${stats(raw).wr.toFixed(0)}% | ${b.join(" ")} | ${sgn(stats(raw.filter((t) => t.side === "LONG")).avg, 2)}/${sgn(stats(raw.filter((t) => t.side === "SHORT")).avg, 2)} | ${yrs.join(" ")}`,
            );
          }
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
