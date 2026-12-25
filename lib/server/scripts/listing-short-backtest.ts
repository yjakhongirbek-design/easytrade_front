/**
 * Yangi listing SHORT backtesti: Binance USDT perp 2022-01 dan beri qo'shilganlar (ro'yxatdan chiqqanlar ham —
 * SETTLING, survivorship yo'q). Listingdan `delay` kun keyin 4H yopilishida SHORT, `hold` kun ushlanadi,
 * stop narxdan `stop`% yuqorida (sham ichida tekshiriladi, gap bo'lsa ochilishda).
 * Xarajat 0.1%/tomon (yangi coinlarda spred keng) + haqiqiy funding (short musbat fundingni oladi).
 * Ro'yxatdan chiqsa — oxirgi savdo bo'lgan sham narxida yopiladi.
 *   npx tsx lib/server/scripts/listing-short-backtest.ts
 */
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import axios from "axios";
import type { Candle } from "../types/index";

const API = "https://fapi.binance.com/fapi/v1";
const CACHE = path.join(process.cwd(), ".cache", "research", "listing");
const START = Date.UTC(2022, 0, 1);
const OOS = Date.UTC(2024, 6, 1);
const H4 = 4 * 3_600_000;
const DAY = 24 * 3_600_000;
const COST = 0.001;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

interface Listing {
  symbol: string;
  onboard: number;
  status: string;
}
interface Data extends Listing {
  c: Candle[];
  f: { t: number; r: number }[];
}

async function get<T>(url: string, params: Record<string, unknown>): Promise<T> {
  for (let a = 0; ; a++) {
    try {
      return (await axios.get<T>(url, { params, timeout: 20_000 })).data;
    } catch (e) {
      if (a >= 4) throw e;
      await sleep(3000 * (a + 1));
    }
  }
}

async function cached<T>(name: string, load: () => Promise<T>): Promise<T> {
  const file = path.join(CACHE, name);
  try {
    return JSON.parse(await readFile(file, "utf8")) as T;
  } catch {
    const v = await load();
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, JSON.stringify(v));
    return v;
  }
}

async function listings(): Promise<Listing[]> {
  const info = await cached("exchangeInfo.json", () =>
    get<{ symbols: { symbol: string; quoteAsset: string; contractType: string; onboardDate: number; status: string; underlyingType: string }[] }>(
      `${API}/exchangeInfo`,
      {},
    ),
  );
  return info.symbols
    .filter((s) => s.quoteAsset === "USDT" && s.contractType === "PERPETUAL" && s.underlyingType === "COIN")
    .filter((s) => s.onboardDate >= START && s.status !== "PENDING_TRADING")
    .map((s) => ({ symbol: s.symbol, onboard: s.onboardDate, status: s.status }));
}

async function load(l: Listing): Promise<Data> {
  const c = await cached(`4h/${l.symbol}.json`, async () => {
    const raw = await get<[number, string, string, string, string, string, number, string][]>(`${API}/klines`, {
      symbol: l.symbol,
      interval: "4h",
      startTime: l.onboard,
      limit: 1500,
    });
    return raw.map((k) => ({ openTime: k[0], open: +k[1], high: +k[2], low: +k[3], close: +k[4], volume: +k[7], closeTime: k[6] }));
  });
  const f = await cached(`funding/${l.symbol}.json`, async () => {
    const out: { t: number; r: number }[] = [];
    let cursor = l.onboard;
    const end = l.onboard + 100 * DAY;
    while (cursor < end) {
      const page = await get<{ fundingTime: number; fundingRate: string }[]>(`${API}/fundingRate`, {
        symbol: l.symbol,
        startTime: cursor,
        endTime: end,
        limit: 1000,
      });
      if (!page.length) break;
      for (const x of page) out.push({ t: x.fundingTime, r: +x.fundingRate });
      cursor = page.at(-1)!.fundingTime + 1;
      if (page.length < 1000) break;
    }
    return out;
  });
  return { ...l, c: c.filter((x) => x.closeTime <= Date.now()), f };
}

interface Cfg {
  delay: number;
  hold: number;
  stop: number;
}
interface Trade {
  symbol: string;
  listT: number;
  entryT: number;
  exitT: number;
  ret: number; // narx bo'yicha short daromadi (kasr), xarajat va funding bilan
  r: number; // ret / stop
  why: "stop" | "time" | "delist";
}

function simulate(d: Data, cfg: Cfg): Trade | null {
  const c = d.c;
  if (c.length < 7) return null;
  const t0 = c[0]!.openTime;
  const ei = c.findIndex((x) => x.closeTime >= t0 + cfg.delay * DAY + H4 - 1);
  if (ei < 0 || c[ei]!.volume <= 0) return null;
  const entry = c[ei]!.close;
  const stopPx = entry * (1 + cfg.stop);
  const end = c[ei]!.closeTime + cfg.hold * DAY;
  let exit = NaN;
  let exitT = 0;
  let why: Trade["why"] = "time";
  let lastLive = ei;
  for (let i = ei + 1; i < c.length; i++) {
    const x = c[i]!;
    if (x.volume <= 0) {
      // savdo to'xtadi (delist) — oxirgi savdo narxida
      exit = c[lastLive]!.close;
      exitT = c[lastLive]!.closeTime;
      why = "delist";
      break;
    }
    lastLive = i;
    if (x.high >= stopPx) {
      exit = Math.max(stopPx, x.open);
      exitT = x.closeTime;
      why = "stop";
      break;
    }
    if (x.closeTime >= end) {
      exit = x.close;
      exitT = x.closeTime;
      break;
    }
  }
  if (!Number.isFinite(exit)) {
    // ma'lumot tugadi (hali ushlab turilgan) — hisobga olmaymiz
    return null;
  }
  let fund = 0;
  for (const z of d.f) if (z.t > c[ei]!.closeTime && z.t <= exitT) fund += z.r;
  const ret = (entry - exit) / entry - 2 * COST + fund;
  return { symbol: d.symbol, listT: t0, entryT: c[ei]!.closeTime, exitT, ret, r: ret / cfg.stop, why };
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
  const rets = s.map((t) => t.ret).sort((a, b) => a - b);
  return {
    n: s.length,
    wr: s.length ? (s.filter((t) => t.r > 0).length / s.length) * 100 : 0,
    avgR: s.length ? eq / s.length : 0,
    totalR: eq,
    pf: gl ? gw / gl : 0,
    dd,
    medRet: rets.length ? rets[Math.floor(rets.length / 2)]! : 0,
    avgRet: rets.length ? rets.reduce((a, b) => a + b, 0) / rets.length : 0,
  };
}

async function main() {
  const ls = await listings();
  console.log(`listinglar: ${ls.length} (SETTLING ${ls.filter((l) => l.status === "SETTLING").length})`);
  const data: Data[] = [];
  for (let i = 0; i < ls.length; i += 4) {
    const batch = await Promise.all(
      ls.slice(i, i + 4).map((l) =>
        load(l).catch((e) => {
          console.log(l.symbol, "ERR", (e as Error).message);
          return null;
        }),
      ),
    );
    for (const d of batch) if (d && d.c.length) data.push(d);
  }
  console.log(`yuklandi: ${data.length}`);

  if (process.argv[2] === "control") return control(data);
  const sgn = (x: number, d = 2) => `${x >= 0 ? "+" : ""}${x.toFixed(d)}`;
  const pct = (x: number) => `${x >= 0 ? "+" : ""}${(x * 100).toFixed(1)}%`;
  const years = [2022, 2023, 2024, 2025, 2026];
  console.log("delay hold stop |   n  WR   avgR  totalR   PF   DD | medRet avgRet | IS avgR  OOS avgR | listing yili bo'yicha totalR 22..26 | stop% delist%");
  for (const delay of [1, 3, 7, 14, 30])
    for (const hold of [7, 14, 28, 56])
      for (const stop of [0.2, 0.35, 0.5]) {
        const cfg = { delay, hold, stop };
        const ts = data.map((d) => simulate(d, cfg)).filter((t): t is Trade => t !== null);
        const S = stats(ts);
        const is = stats(ts.filter((t) => t.listT < OOS));
        const oos = stats(ts.filter((t) => t.listT >= OOS));
        const ys = years.map((y) => sgn(stats(ts.filter((t) => new Date(t.listT).getUTCFullYear() === y)).totalR, 0).padStart(5));
        const stopPct = (ts.filter((t) => t.why === "stop").length / Math.max(1, ts.length)) * 100;
        const delPct = (ts.filter((t) => t.why === "delist").length / Math.max(1, ts.length)) * 100;
        console.log(
          `${String(delay).padStart(5)} ${String(hold).padStart(4)} ${String(stop * 100).padStart(4)} | ${String(S.n).padStart(3)} ${S.wr.toFixed(0)}% ${sgn(S.avgR)} ${sgn(S.totalR, 0).padStart(6)} ${S.pf.toFixed(2)} ${S.dd.toFixed(0).padStart(4)} | ${pct(S.medRet).padStart(6)} ${pct(S.avgRet).padStart(6)} | ${sgn(is.avgR).padStart(6)} (${is.n}) ${sgn(oos.avgR).padStart(6)} (${oos.n}) | ${ys.join(" ")} | ${stopPct.toFixed(0)}% ${delPct.toFixed(0)}%`,
        );
      }
}

/**
 * Nazorat: har bir listing savdosi bilan BIR VAQTDA va bir xil qoidalar (hold, stop%) bilan 60 ta eski
 * perpning (swing-backtest keshidan) har birini short qilamiz → "listing effekti" mi yoki "altlar tushdi" mi.
 */
async function control(data: Data[]) {
  const dir = path.join(process.cwd(), ".cache", "research", "4h");
  const { readdir } = await import("node:fs/promises");
  const old: Data[] = [];
  for (const f of await readdir(dir)) {
    const c = JSON.parse(await readFile(path.join(dir, f), "utf8")) as Candle[];
    let fund: { t: number; r: number }[] = [];
    try {
      fund = JSON.parse(await readFile(path.join(process.cwd(), ".cache", "research", "funding", f), "utf8"));
    } catch {
      /* yo'q */
    }
    old.push({ symbol: f.replace(".json", ""), onboard: 0, status: "TRADING", c, f: fund });
  }
  const oldEnd = Math.min(...old.map((o) => o.c.at(-1)!.closeTime));
  const sgn = (x: number, d = 3) => `${x >= 0 ? "+" : ""}${x.toFixed(d)}`;
  console.log(`eski coinlar: ${old.length}, oxiri ${new Date(oldEnd).toISOString().slice(0, 10)}`);
  console.log("delay hold stop |  n  listing avgR  nazorat avgR  farq | listing IS/OOS  nazorat IS/OOS | worst R | yillar farqi 22..26");
  for (const [delay, hold, stop] of [
    [1, 28, 0.35], [3, 28, 0.2], [3, 28, 0.35], [3, 14, 0.35], [7, 28, 0.35], [30, 14, 0.2], [30, 28, 0.2], [30, 28, 0.35], [1, 56, 0.35],
  ] as const) {
    const cfg = { delay, hold, stop };
    const rows: { t: Trade; ctrl: number }[] = [];
    for (const d of data) {
      const t = simulate(d, cfg);
      if (!t || t.exitT > oldEnd) continue;
      const rs: number[] = [];
      for (const o of old) {
        const i = o.c.findIndex((x) => x.closeTime >= t.entryT);
        if (i < 0 || o.c[i]!.closeTime !== t.entryT) continue;
        // eski coin uchun "listing" = kirishdan delay oldin: simulate() birinchi shamdan delay kun sanaydi
        const slice = { ...o, c: o.c.slice(Math.max(0, i - Math.round((delay * DAY) / H4))) };
        const ct = simulate(slice, cfg);
        if (ct && ct.entryT === t.entryT) rs.push(ct.r);
      }
      if (rs.length >= 20) rows.push({ t, ctrl: rs.reduce((a, b) => a + b, 0) / rs.length });
    }
    const avg = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0);
    const L = avg(rows.map((x) => x.t.r));
    const C = avg(rows.map((x) => x.ctrl));
    const is = rows.filter((x) => x.t.listT < OOS);
    const oos = rows.filter((x) => x.t.listT >= OOS);
    const worst = Math.min(...rows.map((x) => x.t.r));
    const ys = [2022, 2023, 2024, 2025, 2026].map((y) => {
      const r = rows.filter((x) => new Date(x.t.listT).getUTCFullYear() === y);
      return `${sgn(avg(r.map((x) => x.t.r - x.ctrl)), 2)}(${r.length})`;
    });
    console.log(
      `${String(delay).padStart(5)} ${String(hold).padStart(4)} ${String(stop * 100).padStart(4)} | ${String(rows.length).padStart(3)}  ${sgn(L)}       ${sgn(C)}     ${sgn(L - C)} | ${sgn(avg(is.map((x) => x.t.r)), 2)}/${sgn(avg(oos.map((x) => x.t.r)), 2)}     ${sgn(avg(is.map((x) => x.ctrl)), 2)}/${sgn(avg(oos.map((x) => x.ctrl)), 2)}   | ${worst.toFixed(2)} | ${ys.join(" ")}`,
    );
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
