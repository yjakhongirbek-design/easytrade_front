/**
 * Engine v2 signal chart (same renderer as Swing 1H): last ~90 closed 15m candles,
 * EMA 20/50, entry zone, stop, TP1/TP2 and the trigger candle marker.
 * WATCH signals show the watched range instead of trade levels.
 */
import { calculateEMA } from "../services/indicators.service";
import { getKlines } from "../services/binance.service";
import { CHART_COLORS, renderSignalChart } from "../services/chart-image.service";
import { STRATEGY_LABELS } from "./config";
import { fmtPrice } from "./telegram-format";
import type { GroupedSignal } from "./types";
import { vobChartZones } from "./vob-format";

const BARS = 90;
const M15 = 900_000;

export async function buildEngineSignalChart(g: GroupedSignal): Promise<Buffer> {
  const raw = await getKlines(g.symbol, "15m", 300, "futures");
  const candles = raw.filter((c) => c.closeTime <= Date.now());
  const closes = candles.map((c) => c.close);
  const from = Math.max(0, candles.length - BARS);
  const p = g.primary;
  const long = g.direction === "long";
  const side = long ? "LONG" : "SHORT";
  const strategies = g.strategies.map((s) => STRATEGY_LABELS[s]).join(" + "); // no emoji: the chart font has none

  const watch = g.kind === "watch";
  const levels = watch
    ? [
        { price: p.entryZoneHigh, label: "RANGE HIGH", color: CHART_COLORS.tp },
        { price: p.entryZoneLow, label: "RANGE LOW", color: CHART_COLORS.stop },
      ]
    : [
        { price: p.tp2!, label: "TP2", color: CHART_COLORS.tp },
        { price: p.tp1!, label: "TP1", color: CHART_COLORS.tp },
        { price: p.stopLoss!, label: "STOP", color: CHART_COLORS.stop },
        { price: p.entryZoneHigh, label: long ? "ZONA" : "ZONA ↑", color: CHART_COLORS.entry },
        { price: p.entryZoneLow, label: long ? "ZONA ↓" : "ZONA", color: CHART_COLORS.entry },
      ];

  return renderSignalChart({
    title: watch ? `WATCH · ${g.symbol} — possible ${long ? "pump" : "dump"}` : `${side} · ${g.symbol} | Grade ${g.grade}`,
    subtitle: `Engine v2 · ${strategies} · 15m · ${g.regime}`,
    side: g.direction,
    candles: candles.slice(from),
    lines: [
      { values: calculateEMA(closes, 20).slice(from), color: CHART_COLORS.ema20, label: "EMA 20" },
      { values: calculateEMA(closes, 50).slice(from), color: CHART_COLORS.ema50, label: "EMA 50" },
    ],
    levels,
    signalTime: p.triggerTime + 1 - M15,
    marker: watch ? "WATCH" : side,
    position: watch
      ? undefined
      : { entry: (p.entryZoneLow + p.entryZoneHigh) / 2, stopLoss: p.stopLoss!, target: p.tp2, targetLabel: "TP2" },
    zones: vobChartZones(g),
    formatPrice: fmtPrice,
  });
}
