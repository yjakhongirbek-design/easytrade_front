/**
 * "Zonadan qaytish" card for Telegram (Uzbek), built only from values stored on the signal (factors.vob_card etc.):
 *   Hozirgi holat (per TF) · Zonalar jadvali · Kuchli zona · shartlar ✅/❌.
 * Also the zone boxes for the chart.
 */
import type { ChartZone } from "../services/chart-image.service";
import type { VobCard } from "./strategies/vob-reversal";
import type { FactorValue, GroupedSignal } from "./types";

const TF_UZ: Record<string, string> = { "1d": "1D", "4h": "4H", "1h": "1H", "15m": "15m" };

function card(f: Record<string, FactorValue>): VobCard | null {
  if (typeof f.vob_card !== "string") return null;
  try {
    return JSON.parse(f.vob_card) as VobCard;
  } catch {
    return null;
  }
}

/** Compact price: 48123 → 48.12k, 1.2345 stays. */
function k(x: number, fmt: (p: number) => string): string {
  return x >= 10_000 ? `${(x / 1000).toFixed(2)}k` : fmt(x);
}

export function formatVobCard(g: GroupedSignal, esc: (s: string) => string, fmt: (p: number) => string): string | null {
  if (!g.strategies.includes("vob_reversal")) return null;
  const f = g.factors;
  const c = card(f);
  if (!c) return null;
  const long = g.direction === "long";

  const tfLines = c.tfs.map((t) => {
    const trend = t.state === 1 ? "bullish" : t.state === -1 ? "bearish" : "neytral";
    const ema = (name: string, v: number | null) =>
      v === null ? null : `${name} ${k(v, fmt)} ${t.close > v ? "ustida" : "ostida"}`;
    const emas = [ema("EMA20", t.ema20), ema("EMA50", t.ema50)].filter(Boolean).join(", ");
    return `• ${TF_UZ[t.tf] ?? t.tf}: ${trend} (${t.label})${emas ? `, narx ${emas}` : ""}`;
  });

  const zoneLines = c.tfs.map((t) => {
    const z = c.zones.filter((x) => x.tf === t.tf);
    const fz = (x: VobCard["zones"][number]) => `${k(x.b, fmt)}–${k(x.t, fmt)} (${x.sh}%)`;
    const lo = z.filter((x) => x.side === "bull").map(fz).join(", ") || "—";
    const hi = z.filter((x) => x.side === "bear").map(fz).join(", ") || "—";
    return `${TF_UZ[t.tf] ?? t.tf}: ⬇ ${lo} | ⬆ ${hi}`;
  });

  const num = (x: FactorValue | undefined) => (typeof x === "number" ? x : null);
  const htf = num(f.vob_htf) ?? 0;
  const rr = num(f.vob_rr1);
  const touches = num(f.vob_touches);
  const daily = num(f.vob_daily);
  const zb = num(f.vob_zone_bottom);
  const zt = num(f.vob_zone_top);
  const tfs = typeof f.vob_tfs === "string" ? f.vob_tfs.split("+").map((x) => TF_UZ[x] ?? x).join(" + ") : "";
  const ok = (b: boolean) => (b ? "✅" : "❌");
  const checks = [
    `${ok(htf >= 2)} Kuchli zona (${tfs})`,
    `${ok(f.vob_discount !== false)} ${long ? "Discount" : "Premium"} hududida`,
    `${ok(f.vob_swept_pivot === true)} Likvidlik olindi, sham zonada yopildi`,
    `✅ ${String(f.vob_choch_tf ?? "15m")} CHoCH sham yopilishi bilan`,
    `${ok((touches ?? 0) < 2)} Zona ${touches ?? 0} marta sinalgan`,
    `${ok((rr ?? 0) >= 2)} R:R (TP1) 1:${rr !== null ? rr.toFixed(1) : "—"}`,
    daily === 1 ? "✅ 1D trend bilan bir tomonda" : daily === -1 ? "⚠️ 1D trendga qarshi — kichik hajm" : "➖ 1D trend neytral",
  ];

  return [
    "🧱 <b>Zonadan qaytish — tahlil</b>",
    ...tfLines.map(esc),
    "",
    "<b>Zonalar</b> (⬇ tayanch | ⬆ qarshilik)",
    ...zoneLines.map(esc),
    zb !== null && zt !== null ? esc(`Kuchli zona: ${k(zb, fmt)}–${k(zt, fmt)} (${tfs})`) : "",
    "",
    ...checks.map(esc),
    "<i>Ehtimoliy tahlil, kafolat emas.</i>",
  ]
    .filter((x, i, a) => !(x === "" && a[i - 1] === ""))
    .join("\n");
}

/** Zone boxes for the 15m chart: the signal's strong zone + nearest 1H/4H/1D zones. */
export function vobChartZones(g: GroupedSignal): ChartZone[] {
  const c = card(g.factors);
  if (!c) return [];
  return c.zones
    .filter((z) => z.tf !== "15m")
    .map((z) => ({ top: z.t, bottom: z.b, side: z.side, label: `${TF_UZ[z.tf] ?? z.tf} OB ${z.sh}%`, mid: z.tf !== "1h" }));
}
