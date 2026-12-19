import { STOP_NODE_FILTER, stopNodeRatio, volumeProfile } from "../services/fq-strategy/volume-profile";
import { makeCandles } from "./helpers/candles";

const bar = (p: number, volume: number) => ({ open: p, close: p, high: p + 0.5, low: p - 0.5, volume });
// Asosiy hajm 110 atrofida, qolgan narxlarda kam.
const candles = makeCandles([
  ...Array.from({ length: 21 }, (_u, i) => bar(95 + i, 10)),
  ...Array.from({ length: 20 }, () => bar(110, 100)),
  bar(107, 10),
]);
const t = candles.length - 1;

describe("volume profile", () => {
  it("POC eng ko'p savdo bo'lgan narxda va value area ichida", () => {
    const v = volumeProfile(candles, t, 336);
    expect(Math.abs(v.poc - 110)).toBeLessThan(1);
    expect(v.val).toBeLessThan(v.poc);
    expect(v.vah).toBeGreaterThan(v.poc);
  });

  it("short: stop tugun ortida — o'tadi, stop tugungacha — o'tmaydi", () => {
    expect(stopNodeRatio(candles, t, 107, 112)).toBeGreaterThanOrEqual(STOP_NODE_FILTER.minRatio);
    expect(stopNodeRatio(candles, t, 107, 109)).toBeLessThan(STOP_NODE_FILTER.minRatio);
  });

  it("long: pastda tugun yo'q — o'tmaydi", () => {
    expect(stopNodeRatio(candles, t, 107, 102)).toBeLessThan(STOP_NODE_FILTER.minRatio);
  });

  it("kelajakdagi shamlar natijaga ta'sir qilmaydi", () => {
    const more = [...candles, ...makeCandles([bar(103, 9999)])];
    expect(stopNodeRatio(more, t, 107, 102)).toBe(stopNodeRatio(candles, t, 107, 102));
  });
});
