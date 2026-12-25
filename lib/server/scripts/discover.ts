/**
 * Tarixdan strategiya qidirish (4H, 60 perp, 2022–2026).
 *   npx tsx lib/server/scripts/discover.ts
 * Har bir sham uchun oddiy xususiyatlar hisoblanadi; har bir xususiyat 10 ta guruhga (decile, chegaralar faqat
 * A-IS dan) bo'linadi va keyingi 24h / 72h daromad (xarajat 0.16% ayirilgan, LONG yoki SHORT) o'lchanadi.
 * Qabul: 4 bo'limda (A/B × IS/OOS) bir xil ishora, har birida |o'rtacha| > 0, 5 yildan ≥ 4 tasida ishora bir xil,
 * haftalik klaster t ≥ 3. Keyin eng kuchli 1-xususiyatli shartlarni juftlab (2D) ham tekshiradi.
 */
import { readFile } from "node:fs/promises";
import path from "node:path";
import type { Candle } from "../types/index";
import { atrSeries, emaSeries } from "../services/swing/engine";

const U =
  "BTCUSDT,ETHUSDT,SOLUSDT,ZECUSDT,XRPUSDT,DOGEUSDT,BNBUSDT,NEARUSDT,ADAUSDT,LINKUSDT,AVAXUSDT,UNIUSDT,BCHUSDT,FILUSDT,AAVEUSDT,LTCUSDT,DOTUSDT,XLMUSDT,DASHUSDT,XMRUSDT,TRXUSDT,AXSUSDT,1000SHIBUSDT,HBARUSDT,CRVUSDT,ETCUSDT,SANDUSDT,DUSKUSDT,ZENUSDT,ATOMUSDT,GALAUSDT,CHZUSDT,ONEUSDT,ALGOUSDT,ENJUSDT,ONTUSDT,COTIUSDT,IOSTUSDT,GTCUSDT,DYDXUSDT,RLCUSDT,ARUSDT,ZILUSDT,BATUSDT,TRBUSDT,ROSEUSDT,OGNUSDT,COMPUSDT,VETUSDT,ALICEUSDT,MANAUSDT,STORJUSDT,SNXUSDT,ENSUSDT,RUNEUSDT,PEOPLEUSDT,LPTUSDT,RSRUSDT,EGLDUSDT,KAVAUSDT".split(
    ",",
  );
const NA = 30;
const OOS = Date.UTC(2024, 6, 1);
const COST = 0.0016;
const H4 = 4 * 3_600_000;

type Row = { coin: number; t: number; f: Float64Array; y24: number; y72: number };

const FEATURES = [
  "ret1", "ret6", "ret42", "ret180", "distHigh84", "distLow84", "rangePos84", "volRatio", "atrRatio",
  "rsi14", "distEma50", "distEma200", "lowerWick", "upperWick", "streak", "btcRet42", "rsBtc42", "funding7d",
  "hourSlot", "weekday",
] as const;

function rsiSeries(c: Candle[], n = 14): number[] {
  const out = new Array<number>(c.length).fill(NaN);
  let up = 0, dn = 0;
  for (let i = 1; i < c.length; i++) {
    const d = c[i]!.close - c[i - 1]!.close;
    const u = Math.max(d, 0), w = Math.max(-d, 0);
    if (i <= n) {
      up += u / n; dn += w / n;
    } else {
      up = (up * (n - 1) + u) / n; dn = (dn * (n - 1) + w) / n;
    }
    if (i >= n) out[i] = dn === 0 ? 100 : 100 - 100 / (1 + up / dn);
  }
  return out;
}

async function loadFunding(s: string): Promise<{ t: number; r: number }[]> {
  try {
    return JSON.parse(await readFile(path.join(process.cwd(), ".cache/research/funding", `${s}.json`), "utf8"));
  } catch {
    return [];
  }
}

async function build(): Promise<Row[]> {
  const rows: Row[] = [];
  const btc = JSON.parse(await readFile(path.join(process.cwd(), ".cache/research/4h/BTCUSDT.json"), "utf8")) as Candle[];
  const btcIdx = new Map(btc.map((b, i) => [b.openTime, i]));
  for (let ci = 0; ci < U.length; ci++) {
    const c = JSON.parse(await readFile(path.join(process.cwd(), ".cache/research/4h", `${U[ci]}.json`), "utf8")) as Candle[];
    const atr = atrSeries(c, 14), atr100 = atrSeries(c, 100), e50 = emaSeries(c, 50), e200 = emaSeries(c, 200), rsi = rsiSeries(c);
    const fund = await loadFunding(U[ci]!);
    let fp = 0, fsum = 0;
    const fq: { t: number; r: number }[] = [];
    let streak = 0;
    for (let i = 1; i < c.length; i++) {
      const b = c[i]!;
      const d = b.close - c[i - 1]!.close;
      streak = d > 0 ? (streak > 0 ? streak + 1 : 1) : d < 0 ? (streak < 0 ? streak - 1 : -1) : 0;
      while (fp < fund.length && fund[fp]!.t <= b.closeTime) { fq.push(fund[fp]!); fsum += fund[fp]!.r; fp++; }
      while (fq.length && fq[0]!.t <= b.closeTime - 7 * 86_400_000) fsum -= fq.shift()!.r;
      if (i < 200 || i + 18 >= c.length || !(atr[i]! > 0) || !(atr100[i]! > 0)) continue;
      let hi = -Infinity, lo = Infinity, vol = 0;
      for (let j = i - 84; j < i; j++) { hi = Math.max(hi, c[j]!.high); lo = Math.min(lo, c[j]!.low); }
      for (let j = i - 42; j < i; j++) vol += c[j]!.volume;
      const bi = btcIdx.get(b.openTime);
      if (bi === undefined || bi < 42) continue;
      const btcR = btc[bi]!.close / btc[bi - 42]!.close - 1;
      const range = b.high - b.low || 1e-12;
      const f = new Float64Array(FEATURES.length);
      const r42 = b.close / c[i - 42]!.close - 1;
      f.set([
        b.close / c[i - 1]!.close - 1,
        b.close / c[i - 6]!.close - 1,
        r42,
        b.close / c[i - 180]!.close - 1,
        (hi - b.close) / atr[i]!,
        (b.close - lo) / atr[i]!,
        (b.close - lo) / (hi - lo || 1e-12),
        b.volume / (vol / 42 || 1e-12),
        atr[i]! / atr100[i]!,
        rsi[i]!,
        (b.close - e50[i]!) / atr[i]!,
        (b.close - e200[i]!) / atr[i]!,
        (Math.min(b.open, b.close) - b.low) / range,
        (b.high - Math.max(b.open, b.close)) / range,
        streak,
        btcR,
        r42 - btcR,
        fq.length ? fsum : NaN,
        new Date(b.openTime).getUTCHours(),
        new Date(b.openTime).getUTCDay(),
      ]);
      // Kirish keyingi sham ochilishida (signal yopilgandan keyin).
      const px = c[i + 1]!.open;
      rows.push({ coin: ci, t: b.openTime, f, y24: c[i + 6]!.close / px - 1, y72: c[i + 18]!.close / px - 1 });
    }
  }
  return rows;
}

interface Res { name: string; side: 1 | -1; n: number; b: number[]; yrs: number[]; t: number; all: number }

function evaluate(name: string, rows: Row[], pick: (r: Row) => boolean, h: "y24" | "y72"): Res | null {
  const sel = rows.filter(pick);
  if (sel.length < 300) return null;
  const mean = (x: number[]) => (x.length ? x.reduce((a, b) => a + b, 0) / x.length : NaN);
  const raw = mean(sel.map((r) => r[h]));
  const side: 1 | -1 = raw >= 0 ? 1 : -1;
  const net = (r: Row) => side * r[h] - COST;
  const parts = [
    sel.filter((r) => r.coin < NA && r.t < OOS),
    sel.filter((r) => r.coin < NA && r.t >= OOS),
    sel.filter((r) => r.coin >= NA && r.t < OOS),
    sel.filter((r) => r.coin >= NA && r.t >= OOS),
  ];
  const b = parts.map((p) => (p.length >= 50 ? mean(p.map(net)) : NaN));
  const yrs = [2022, 2023, 2024, 2025, 2026].map((y) => mean(sel.filter((r) => new Date(r.t).getUTCFullYear() === y).map(net)));
  // haftalik klaster t
  const wk = new Map<number, number[]>();
  for (const r of sel) { const k = Math.floor(r.t / (7 * 86_400_000)); (wk.get(k) ?? wk.set(k, []).get(k)!).push(net(r)); }
  const w = [...wk.values()].map(mean);
  const m = mean(w), sd = Math.sqrt(mean(w.map((v) => (v - m) ** 2)));
  return { name, side, n: sel.length, b, yrs, t: m / (sd / Math.sqrt(w.length)), all: mean(sel.map(net)) };
}

const robust = (r: Res) => r.b.every((x) => x > 0) && r.yrs.filter((x) => x > 0).length >= 4 && r.t >= Number(process.env.MIN_T ?? 3);
const pc = (x: number) => `${x >= 0 ? "+" : ""}${(x * 100).toFixed(2)}%`;
const show = (r: Res) =>
  `${(r.side === 1 ? "LONG  " : "SHORT ") + r.name}`.padEnd(58) +
  ` n${String(r.n).padStart(6)} avg ${pc(r.all)} t=${r.t.toFixed(1)} | ${r.b.map(pc).join(" ")} | yil ${r.yrs.map(pc).join(" ")}`;

async function main() {
  const rows = await build();
  console.log(`qatorlar: ${rows.length}`);
  if (process.env.EXCESS) {
    // Bozordan ortiq: shu vaqtdagi barcha coinlar o'rtachasini ayiramiz (market-neutral savdo uchun; xarajat 2 oyoq).
    const by = new Map<number, Row[]>();
    for (const r of rows) (by.get(r.t) ?? by.set(r.t, []).get(r.t)!).push(r);
    for (const g of by.values()) {
      const m24 = g.reduce((a, r) => a + r.y24, 0) / g.length, m72 = g.reduce((a, r) => a + r.y72, 0) / g.length;
      for (const r of g) { r.y24 -= m24; r.y72 -= m72; }
    }
    console.log("TARGET: bozordan ortiq daromad");
  }
  const isA = rows.filter((r) => r.coin < NA && r.t < OOS);
  const cuts = FEATURES.map((_, k) => {
    const v = isA.map((r) => r.f[k]!).filter(Number.isFinite).sort((a, b) => a - b);
    return Array.from({ length: 9 }, (_, q) => v[Math.floor(((q + 1) / 10) * v.length)]!);
  });
  const dec = (k: number, x: number) => (Number.isFinite(x) ? cuts[k]!.filter((c) => x > c).length : -1);
  for (const r of rows) (r as Row & { d: number[] }).d = FEATURES.map((_, k) => dec(k, r.f[k]!));
  const D = (r: Row) => (r as Row & { d: number[] }).d;

  const singles: { k: number; lo: number; hi: number; h: "y24" | "y72"; res: Res }[] = [];
  const allRes: Res[] = [];
  for (const h of ["y24", "y72"] as const)
    for (let k = 0; k < FEATURES.length; k++) {
      const name = FEATURES[k]!;
      if (name === "hourSlot" || name === "weekday") {
        const vals = name === "hourSlot" ? [0, 4, 8, 12, 16, 20] : [0, 1, 2, 3, 4, 5, 6];
        for (const v of vals) {
          const res = evaluate(`${name}=${v} ${h}`, rows, (r) => r.f[k] === v, h);
          if (res) allRes.push(res);
          if (res && robust(res)) singles.push({ k, lo: v, hi: v, h, res });
        }
        continue;
      }
      // decile oraliqlari: bitta decile, quyi/yuqori 2 va 3 decile
      const ranges: [number, number][] = [];
      for (let q = 0; q < 10; q++) ranges.push([q, q]);
      ranges.push([0, 1], [0, 2], [8, 9], [7, 9]);
      for (const [lo, hi] of ranges) {
        const res = evaluate(`${name} d${lo}-${hi} ${h}`, rows, (r) => D(r)[k]! >= lo && D(r)[k]! <= hi, h);
        if (res) allRes.push(res);
        if (res && robust(res)) singles.push({ k, lo, hi, h, res });
      }
    }
  singles.sort((a, b) => b.res.t - a.res.t);
  const signOk = allRes.filter((r) => r.b.every((x) => x > 0));
  console.log(`\n4 bo'limda ham plyus (t/yil talabisiz): ${signOk.length} / ${allRes.length}`);
  for (const r of signOk.sort((a, b) => b.t - a.t).slice(0, 25)) console.log(show(r));
  console.log("\nEng yuqori t (bo'limdan qat'i nazar):");
  for (const r of [...allRes].sort((a, b) => b.t - a.t).slice(0, 15)) console.log(show(r));
  console.log(`\n=== 1-xususiyatli barqaror shartlar: ${singles.length}`);
  for (const s of singles.slice(0, 40)) console.log(show(s.res));

  // 2D: eng kuchli 25 ta shartni juftlash (bir xil yo'nalish va gorizont)
  const top = singles.slice(0, 25);
  const pairs: Res[] = [];
  for (let a = 0; a < top.length; a++)
    for (let b = a + 1; b < top.length; b++) {
      const A = top[a]!, B = top[b]!;
      if (A.k === B.k || A.h !== B.h || A.res.side !== B.res.side) continue;
      const inA = (r: Row) => (A.lo === A.hi && (FEATURES[A.k] === "hourSlot" || FEATURES[A.k] === "weekday") ? r.f[A.k] === A.lo : D(r)[A.k]! >= A.lo && D(r)[A.k]! <= A.hi);
      const inB = (r: Row) => (B.lo === B.hi && (FEATURES[B.k] === "hourSlot" || FEATURES[B.k] === "weekday") ? r.f[B.k] === B.lo : D(r)[B.k]! >= B.lo && D(r)[B.k]! <= B.hi);
      const res = evaluate(`${A.res.name.replace(/ y\d+$/, "")} & ${B.res.name}`, rows, (r) => inA(r) && inB(r), A.h);
      if (res && robust(res) && res.side === A.res.side && res.all > Math.max(A.res.all, B.res.all)) pairs.push(res);
    }
  pairs.sort((a, b) => b.all - a.all);
  console.log(`\n=== 2-xususiyatli (har biridan kuchliroq): ${pairs.length}`);
  for (const p of pairs.slice(0, 30)) console.log(show(p));
  console.log("\nDecile chegaralari (A-IS):");
  FEATURES.forEach((f, k) => console.log(`${f.padEnd(11)} ${cuts[k]!.map((x) => +x.toPrecision(3)).join(" ")}`));
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
