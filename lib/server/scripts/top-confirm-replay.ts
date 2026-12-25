/**
 * Top: Swing 1H (fq_v3 pullback) yolg'iz chiqsin yoki faqat boshqa manba tasdiqlaganda? Prod signallar, faqat o'qiydi.
 *   npx tsx --env-file=.env.local lib/server/scripts/top-confirm-replay.ts
 * R — komissiyadan keyin (FQ/SMC: 0.14% aylanma; engine netR allaqachon sof).
 */
import { readFileSync } from "node:fs";
import mongoose from "mongoose";
import { engineOutcome, fqOutcome, fromEngine, fromFq, fromSwing, swingOutcome, type EngineLike, type FqLike, type SwingLike } from "../services/top/candidates";
import { TOP_CONFIG } from "../services/top/config";
import { pickTop, scoreCandidate, type Scored, type TopCandidate } from "../services/top/score";

interface Row { c: TopCandidate; r: number | null; closedAt: number | null; s?: Scored }
const COST = 0.0014;

async function main(): Promise<void> {
  await mongoose.connect(process.env.MONGODB_URI!);
  const db = mongoose.connection.db!;
  const [fq, en, sw] = await Promise.all([
    db.collection("fqsignals").find({ telegramMessageId: { $ne: null } }).toArray(),
    db.collection("enginesignals").find({ sent: true, kind: "entry", telegramMessageId: { $ne: null } }).toArray(),
    db.collection("swingsignals").find({}).toArray(),
  ]);
  await mongoose.disconnect();
  const rows: Row[] = [];
  for (const d of fq as unknown as FqLike[]) {
    const c = fromFq(d);
    const r = fqOutcome(d).resultR;
    if (c) rows.push({ c, r: r === null ? null : r - (COST * c.entryLow) / Math.abs(c.entryLow - c.stop), closedAt: d.closedAt?.getTime() ?? null });
  }
  for (const d of en as unknown as EngineLike[]) rows.push({ c: fromEngine(d), r: engineOutcome(d).resultR, closedAt: d.closedAt?.getTime() ?? null });
  for (const d of sw as unknown as SwingLike[]) rows.push({ c: fromSwing(d), r: swingOutcome(d).resultR, closedAt: d.closedAt?.getTime() ?? null });
  rows.sort((a, b) => a.c.at - b.c.at);
  // VP_FLAGS=fayl (ema-structure-backtest live DUMP) — "stop oldida tugun yo'q" Swing 1H signallarini chiqarib tashlash ta'siri.
  const vp = process.env.VP_FLAGS ? (JSON.parse(readFileSync(process.env.VP_FLAGS, "utf8")) as Record<string, Record<string, boolean>>) : null;
  const t0 = rows[0]!.c.at, t1 = rows.at(-1)!.c.at, mid = (t0 + t1) / 2, days = (t1 - t0) / 86_400_000;

  const stat = (xs: Row[]) => {
    const rs = xs.filter((x) => x.r !== null).map((x) => x.r!);
    const R = rs.reduce((a, r) => a + r, 0), m = R / rs.length;
    const se = Math.sqrt(rs.reduce((a, r) => a + (r - m) ** 2, 0) / (rs.length - 1) / rs.length);
    return `${xs.length} ta (${rs.length} yopilgan) ${R.toFixed(1)}R, o'rtacha ${m.toFixed(3)} ±${(1.96 * se).toFixed(2)}, yutuq ${((rs.filter((r) => r > 0).length / rs.length) * 100).toFixed(0)}%`;
  };
  const show = (name: string, xs: Row[]) =>
    console.log(`${name}\n   jami ${stat(xs)}\n   1-yarim ${stat(xs.filter((x) => x.c.at < mid))}\n   2-yarim ${stat(xs.filter((x) => x.c.at >= mid))}`);
  console.log(`${new Date(t0).toISOString().slice(0, 10)} … ${new Date(t1).toISOString().slice(0, 10)}, yarmi ${new Date(mid).toISOString().slice(0, 10)}`);

  const scored = rows.map((x, i) => ({ ...x, s: scoreCandidate(x.c, rows.slice(0, i).map((y) => y.c)) }));
  const pb = scored.filter((x) => x.c.source === "fq_v3" && x.c.setup === "pullback");
  console.log("\n══ Barcha Swing 1H pullback (Top limitlarisiz) ══");
  show("tasdiqlangan", pb.filter((x) => x.s.confirmedBy.length));
  show("yolg'iz", pb.filter((x) => !x.s.confirmedBy.length));
  for (const src of ["engine", "smc_4h", "fq_4h", "swing4h"] as const) console.log(`   tasdiq ${src}: ${stat(pb.filter((x) => x.s.confirmedBy.includes(src)))}`);

  const prior = TOP_CONFIG.prior as unknown as Record<string, number>;
  const replay = (p: number, all: Row[] = rows): Row[] => {
    const rows = all;
    prior.fq_v3 = p;
    const picked: Row[] = [];
    rows.forEach((row, i) => {
      const now = row.c.at, day = Math.floor(now / 86_400_000) * 86_400_000;
      const s = scoreCandidate(row.c, rows.slice(0, i).map((x) => x.c));
      const st = {
        now,
        sentToday: picked.filter((x) => x.c.at >= day).length,
        recentSymbols: new Set(picked.filter((x) => now - x.c.at < TOP_CONFIG.symbolCooldownMs).map((x) => x.c.symbol)),
        openSides: picked.filter((x) => x.closedAt === null || x.closedAt > now).map((x) => x.c.side),
      };
      if (pickTop([s], st).length) picked.push({ ...row, s });
    });
    return picked;
  };
  console.log("\n══ Top replay (kunlik limit, cooldown, 4 ta ochiq) ══");
  for (const [name, p] of [["hozirgi (0.23)", 0.23], ["faqat tasdiq bilan (0.08)", 0.08]] as const) {
    const xs = replay(p);
    show(`${name} — kuniga ${(xs.length / days).toFixed(2)}, signal chiqqan kunlar ${new Set(xs.map((x) => Math.floor(x.c.at / 86_400_000))).size}/${Math.ceil(days)}`, xs);
    const by = new Map<string, number>();
    for (const x of xs) by.set(x.c.source, (by.get(x.c.source) ?? 0) + 1);
    console.log("   manba:", Object.fromEntries(by));
  }
  if (vp) for (const k of ["168/0.7", "336/0.6", "336/0.7", "336/0.8"]) {
    const keep = rows.filter((x) => x.c.source !== "fq_v3" || vp[x.c.sourceId]?.[k] !== true);
    const xs = replay(0.23, keep);
    show(`volume profile filtri ${k} — kuniga ${(xs.length / days).toFixed(2)}`, xs);
    const all1h = keep.filter((x) => x.c.source === "fq_v3" && x.c.setup === "pullback");
    show(`   (limitsiz barcha Swing 1H pullback, ${k})`, all1h);
  }
}
main().catch((e) => { console.error(e); process.exit(1); });
