/** Trend pullback SHORT dry run: top 40 coinda oxirgi 30 kunlik signallar va hozirgi holat (DB/Telegram yo'q). */
import { getAll24hrTickers, getCryptoFuturesSymbols, getKlines } from "../services/binance.service";
import { isScannableSymbol } from "../services/fq-scanner.service";
import { PULLBACK_SHORT_CONFIG as cfg, costR, detectPullbackShort, openPosition, pullbackSeries, stepPosition } from "../services/swing/engine";

(async () => {
  const [t, crypto] = await Promise.all([getAll24hrTickers("futures"), getCryptoFuturesSymbols()]);
  const syms = t.filter((x) => isScannableSymbol(x.symbol) && crypto.has(x.symbol)).sort((a, b) => b.quoteVolume - a.quoteVolume).slice(0, 40).map((x) => x.symbol);
  const now = Date.now();
  let total = 0;
  let n = 0;
  for (const s of syms) {
    const c = (await getKlines(s, "4h", 1500, "futures")).filter((x) => x.closeTime <= now);
    if (c.length < 1499) continue;
    const ser = pullbackSeries(c);
    let pos: ReturnType<typeof openPosition> | null = null;
    let at = 0;
    for (let i = c.length - 180; i < c.length; i++) {
      if (pos) {
        if (stepPosition(pos, c[i]!, ser.atr[i]!, cfg).some((e) => e.type === "stop")) {
          const r = pos.realizedR - costR(pos, cfg);
          total += r;
          n++;
          console.log(`${s.padEnd(12)} ${new Date(at).toISOString().slice(0, 13)} → yopildi ${r >= 0 ? "+" : ""}${r.toFixed(2)}R`);
          pos = null;
        }
        continue;
      }
      const e = detectPullbackShort(c, i, ser);
      if (e) {
        pos = openPosition(e);
        at = c[i]!.openTime;
      }
    }
    if (pos) {
      const last = c.at(-1)!.close;
      const r = (pos.entry - last) / Math.abs(pos.entry - pos.initialStop);
      console.log(`${s.padEnd(12)} ${new Date(at).toISOString().slice(0, 13)} → OCHIQ, kirish ${pos.entry.toPrecision(5)} stop ${pos.stop.toPrecision(5)}, hozir ${r >= 0 ? "+" : ""}${r.toFixed(2)}R`);
    }
  }
  console.log(`yopilgan: ${n}, jami ${total.toFixed(1)}R`);
})();
