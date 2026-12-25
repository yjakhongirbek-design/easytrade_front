/**
 * Prints the live zone table + Telegram card for one symbol (compare with LuxAlgo on TradingView):
 *   npx tsx lib/server/scripts/_vob-zones.ts BTCUSDT
 */
import { getKlines } from "../services/binance.service";
import { ENGINE_CONFIG } from "../signal-engine/config";
import { computeIndicators } from "../signal-engine/indicators";
import { vobCard, vobContext } from "../signal-engine/strategies/vob-reversal";
import { formatVobCard } from "../signal-engine/vob-format";
import { clusterZones } from "../signal-engine/zones/confluence";
import type { GroupedSignal, MarketData } from "../signal-engine/types";

async function main(): Promise<void> {
  const symbol = (process.argv[2] ?? "BTCUSDT").toUpperCase();
  const cfg = ENGINE_CONFIG;
  const now = Date.now();
  const get = async (tf: string, n: number) => (await getKlines(symbol, tf, n + 1, "futures")).filter((c) => c.closeTime <= now);
  const [c4h, c1h, c15m, c5m] = [await get("4h", cfg.history["4h"]), await get("1h", cfg.history["1h"]), await get("15m", cfg.history["15m"]), await get("5m", cfg.history["5m"])];
  const data: MarketData = { symbol, now, price: c5m.at(-1)!.close, c4h, c1h, c15m, c5m, oi: [], funding: null, volume24hUsd: 0, btc1h: [] };
  const ind = computeIndicators(data, cfg);
  const input = { data, ind, regime: "RANGE" as const, cfg };
  const ctx = vobContext(input);
  console.log(`${symbol} @ ${data.price}  daily trend ${ctx.dailyTrend}  4H range ${ctx.rangeLow} – ${ctx.rangeHigh}`);
  for (const z of ctx.zones) console.log(`  ${z.tf.padEnd(4)} ${z.side}  ${z.bottom} – ${z.top}  vol ${z.volume.toFixed(0)} (${z.sharePct.toFixed(0)}%)  buy ${((z.buyVol / z.volume) * 100).toFixed(0)}%  touches ${z.touches}  ${z.breakKind}`);
  const atr1h = ind.h1.atr.at(-1)!;
  console.log("\nClusters:");
  for (const c of clusterZones(ctx.zones, cfg.strategies.vob_reversal.confTolAtr1h * atr1h)) console.log(`  ${c.side} ${c.bottom} – ${c.top}  ${c.tfs.join("+")}${c.strong ? "  STRONG" : ""}`);
  const fake = { strategies: ["vob_reversal"], direction: "long", factors: { vob_card: JSON.stringify(vobCard(input, ctx, data.price)) } } as unknown as GroupedSignal;
  console.log(`\n${formatVobCard(fake, (s) => s, (p) => String(Number(p.toPrecision(6))))}`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
