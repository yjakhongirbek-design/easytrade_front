import type { Candle } from "../types/index";
import {
  PULLBACK_SHORT_CONFIG,
  SWING_CONFIG,
  atrSeries,
  costR,
  detectBreakout,
  detectPullbackShort,
  emaSeries,
  openPosition,
  stepPosition,
  type SwingConfig,
} from "../services/swing/engine";
import { buildSwingEntryMessage, buildSwingEventMessage, lastClosedBar } from "../services/swing/format";

const H4 = 4 * 3_600_000;
const bar = (i: number, o: number, h: number, l: number, c: number, v = 100): Candle => ({
  openTime: i * H4,
  open: o,
  high: h,
  low: l,
  close: c,
  volume: v,
  closeTime: (i + 1) * H4 - 1,
});

/** 100 ± 1 oralig'ida yon harakat, keyin oxirgi sham `last` da yopiladi. */
function range(n: number, last: number): Candle[] {
  const c = Array.from({ length: n }, (_, i) => bar(i, 100, 101, 99, 100));
  c.push(bar(n, 100, Math.max(101, last), Math.min(99, last), last));
  return c;
}

const cfg: SwingConfig = { ...SWING_CONFIG, lookbackBars: 20 };

describe("swing engine", () => {
  it("ATR of a flat 2-point range is 2", () => {
    const a = atrSeries(range(40, 100), 14);
    expect(a[13]).toBeNaN();
    expect(a[14]).toBeCloseTo(2);
    expect(a[39]).toBeCloseTo(2);
  });

  it("LONG on the first close above the lookback high, stop 3 ATR below", () => {
    const c = range(40, 102);
    const e = detectBreakout(c, 40, atrSeries(c, 14), emaSeries(c, 0), cfg)!;
    expect(e.side).toBe("LONG");
    expect(e.level).toBe(101);
    expect(e.entry).toBe(102);
    expect(e.stop).toBeCloseTo(102 - 3 * e.atr);
    expect(e.tp1).toBeCloseTo(102 + 1.5 * (102 - e.stop));
  });

  it("SHORT below the low; no signal inside the range or below the newest high", () => {
    const s = range(40, 98);
    expect(detectBreakout(s, 40, atrSeries(s, 14), emaSeries(s, 0), cfg)!.side).toBe("SHORT");
    const inside = range(40, 100.5);
    expect(detectBreakout(inside, 40, atrSeries(inside, 14), emaSeries(inside, 0), cfg)).toBeNull();
    const again = range(40, 102);
    again[40] = bar(40, 100, 104, 99.5, 102);
    again.push(bar(41, 102, 103.5, 101.5, 103)); // eski 101 dan yuqori, lekin yangi high 104 dan past
    expect(detectBreakout(again, 41, atrSeries(again, 14), emaSeries(again, 0), cfg)).toBeNull();
  });

  it("no shorts when allowShort is false", () => {
    const s = range(40, 98);
    expect(detectBreakout(s, 40, atrSeries(s, 14), emaSeries(s, 0), { ...cfg, allowShort: false })).toBeNull();
  });

  const entry = { side: "LONG" as const, index: 0, entry: 100, stop: 94, tp1: 109, atr: 2, level: 99 };

  it("full stop = −1R", () => {
    const p = openPosition(entry);
    const ev = stepPosition(p, bar(1, 99, 100, 93, 95), 2);
    expect(ev).toEqual([{ type: "stop", price: 94, r: -1, totalR: -1, reason: "sl" }]);
    expect(p.remaining).toBe(0);
  });

  it("gap through the stop fills at the open", () => {
    const p = openPosition(entry);
    const ev = stepPosition(p, bar(1, 90, 91, 89, 90), 2);
    expect(ev[0]).toMatchObject({ type: "stop", price: 90 });
  });

  it("TP1 closes half at 1.5R, then the 5 ATR trail locks in the runner", () => {
    const p = openPosition(entry);
    const ev = stepPosition(p, bar(1, 100, 110, 99, 108), 2);
    expect(ev).toEqual([{ type: "tp1", price: 109, r: 1.5 }]);
    expect(p.realizedR).toBeCloseTo(0.75);
    expect(p.remaining).toBeCloseTo(0.5);
    expect(p.stop).toBe(100); // 110 − 5 × 2
    stepPosition(p, bar(2, 108, 130, 107, 128), 2); // best 130 → stop 120
    expect(p.stop).toBe(120);
    const close = stepPosition(p, bar(3, 125, 126, 119, 119), 2);
    expect(close[0]).toMatchObject({ type: "stop", price: 120, reason: "trail" });
    expect(p.realizedR).toBeCloseTo(0.75 + 0.5 * (20 / 6));
  });

  it("trail never loosens the stop", () => {
    const p = openPosition(entry);
    stepPosition(p, bar(1, 100, 104, 99, 103), 2); // 104 − 10 = 94 → unchanged
    expect(p.stop).toBe(94);
    stepPosition(p, bar(2, 103, 103, 98, 99), 10); // wide ATR → would be lower
    expect(p.stop).toBe(94);
  });

  it("cost in R: 2 × 0.08% of price over the stop distance", () => {
    expect(costR({ entry: 100, initialStop: 94 })).toBeCloseTo((2 * 0.0008 * 100) / 6);
  });
});

describe("swing service helpers", () => {
  it("last closed 4H bar", () => {
    const t = Date.UTC(2026, 11, 10, 9, 7);
    expect(new Date(lastClosedBar(t)).toISOString()).toBe("2026-12-10T04:00:00.000Z");
  });

  it("entry message carries entry, SL, TP1 and position size", () => {
    const msg = buildSwingEntryMessage("BTCUSDT", { side: "LONG", index: 0, entry: 100, stop: 94, tp1: 109, atr: 2, level: 99 });
    expect(msg).toContain("SWING 4H · LONG #BTC");
    expect(msg).toContain("14 kunlik");
    expect(msg).toContain("−6.00%".replace("−", "-"));
    expect(msg).toContain("≈ kapitalning 8%");
  });

  it("close message shows net R", () => {
    const msg = buildSwingEventMessage("ETHUSDT", "SHORT", { type: "stop", price: 50, r: 2, totalR: 1.5, reason: "trail" }, 1.42);
    expect(msg).toContain("🏁");
    expect(msg).toContain("+1.42R");
    expect(msg).toContain("trailing stop");
  });
});

describe("detectPullbackShort", () => {
  // Indikatorlarni qo'lda beramiz: EMA20 = 100, EMA50 = 105 (pasaymoqda), EMA200 = 110, ATR = 2.
  const N = 600;
  const mk = (lastHigh: number, lastClose: number, prevHigh = 98) => {
    const c = Array.from({ length: N }, (_, i) => bar(i, 97, 98, 96, 97));
    c[N - 2] = bar(N - 2, 97, prevHigh, 96, 97);
    c[N - 1] = bar(N - 1, 97, lastHigh, 96, lastClose);
    return c;
  };
  const series = (lastAtr = 2) => ({
    atr: Array.from({ length: N }, (_, i) => (i === N - 1 ? lastAtr : 2)),
    e20: new Array(N).fill(100),
    e50: Array.from({ length: N }, (_, i) => 120 - i * 0.025),
    e200: new Array(N).fill(130),
  });

  it("downtrendda EMA20 ga tegib pastda yopilsa — SHORT, SL 3 ATR, TP yo'q", () => {
    const e = detectPullbackShort(mk(100.5, 99), N - 1, series());
    expect(e).toMatchObject({ side: "SHORT", entry: 99, stop: 105, tp1: 0 });
  });
  it("EMA20 dan yuqorida yopilsa yoki oldingi sham ham tekkan bo'lsa — yo'q", () => {
    expect(detectPullbackShort(mk(101, 100.5), N - 1, series())).toBeNull();
    expect(detectPullbackShort(mk(100.5, 99, 100.2), N - 1, series())).toBeNull();
  });
  it("volatillik yuqori (ATR% persentili > 0.6) bo'lsa — yo'q", () => {
    expect(detectPullbackShort(mk(100.5, 99), N - 1, series(4))).toBeNull();
  });
  it("TP yo'q: tp1 = 0 ga hech qachon tegmaydi, trailing bilan yopiladi", () => {
    const p = openPosition({ side: "SHORT", index: 0, entry: 100, stop: 106, tp1: 0, atr: 2, level: 100 });
    expect(stepPosition(p, bar(1, 100, 100, 80, 81), 2, PULLBACK_SHORT_CONFIG)).toEqual([]);
    expect(p.stop).toBe(90); // 80 + 5×2
    const ev = stepPosition(p, bar(2, 85, 91, 84, 90), 2, PULLBACK_SHORT_CONFIG);
    expect(ev[0]).toMatchObject({ type: "stop", reason: "trail", price: 90 });
    expect(p.realizedR).toBeCloseTo(10 / 6);
  });
});
