import { clusterZones, confluenceTfs } from "../signal-engine/zones/confluence";
import { detectVolumetricOBs, type Zone } from "../signal-engine/zones/vob";
import { makeCandles } from "./helpers/candles";

function fromCloses(closes: number[]) {
  return makeCandles(
    closes.map((close, i) => {
      const open = i === 0 ? close : closes[i - 1]!;
      return { open, close, high: Math.max(open, close) * 1.004, low: Math.min(open, close) * 0.996, volume: 1000 + i };
    }),
  );
}

// Up to a swing high (105), down to a low (98), then a rally that closes above the swing high.
const BASE = [100, 101, 102, 103, 104, 105, 104, 103, 102, 101, 100, 99, 98, 99, 100, 101, 102, 103, 104, 105, 106, 107];

describe("volumetric order blocks", () => {
  it("bullish OB = the lowest candle between the broken swing high and the break", () => {
    const c = fromCloses(BASE);
    const zones = detectVolumetricOBs(c, "1h", { pivot: 2 });
    const bull = zones.filter((z) => z.side === "bull");
    expect(bull).toHaveLength(1);
    const z = bull[0]!;
    expect(z.obIndex).toBe(12);
    expect(z.bottom).toBeCloseTo(98 * 0.996, 6);
    expect(z.top).toBeCloseTo(99 * 1.004, 6);
    expect(z.mid).toBeCloseTo((z.top + z.bottom) / 2, 9);
    // OB candle + next 2 candles.
    expect(z.volume).toBe(1012 + 1013 + 1014);
    // Taker volume absent → close ≥ open bars count as buys: bar 12 is red, 13 and 14 green.
    expect(z.buyVol).toBe(1013 + 1014);
    expect(z.breakIndex).toBe(20);
    expect(z.touches).toBe(0);
  });

  it("share % adds up to 100 over the active zones", () => {
    const zones = detectVolumetricOBs(fromCloses(BASE), "1h", { pivot: 2 });
    expect(zones.reduce((s, z) => s + z.sharePct, 0)).toBeCloseTo(100, 6);
  });

  it("counts a retest as a touch", () => {
    const c = fromCloses([...BASE, 108, 106, 104, 102, 100, 99.5, 101, 103, 105]);
    const z = detectVolumetricOBs(c, "1h", { pivot: 2 }).find((x) => x.side === "bull" && x.obIndex === 12)!;
    expect(z.touches).toBe(1);
    expect(z.lastTouchAt).toBe(c[BASE.length + 5]!.closeTime);
  });

  it("a close below the bottom mitigates the bullish zone", () => {
    const c = fromCloses([...BASE, 105, 102, 99, 97]);
    const zones = detectVolumetricOBs(c, "1h", { pivot: 2 });
    expect(zones.find((x) => x.side === "bull" && x.obIndex === 12)).toBeUndefined();
  });

  it("uses only closed candles: appending bars never changes an already-formed zone's box", () => {
    const short = detectVolumetricOBs(fromCloses(BASE), "1h", { pivot: 2 }).find((z) => z.side === "bull")!;
    const long = detectVolumetricOBs(fromCloses([...BASE, 108, 109]), "1h", { pivot: 2 }).find((z) => z.obIndex === 12)!;
    expect([long.top, long.bottom, long.volume, long.breakIndex]).toEqual([short.top, short.bottom, short.volume, short.breakIndex]);
  });
});

describe("zone confluence", () => {
  const z = (tf: Zone["tf"], bottom: number, top: number, side: Zone["side"] = "bull"): Zone => ({
    tf, side, top, bottom, mid: (top + bottom) / 2, volume: 100, buyVol: 50, sellVol: 50, sharePct: 0,
    obIndex: 0, breakIndex: 0, breakKind: "bos", formedAt: 0, touches: 0, lastTouchAt: null,
  });

  it("counts distinct timeframes with an overlapping same-side zone", () => {
    const all = [z("4h", 46.3, 47.0), z("1h", 46.4, 46.6), z("15m", 46.35, 46.65), z("1h", 48.1, 48.4), z("4h", 46.5, 46.9, "bear")];
    expect(confluenceTfs(all[0]!, all, 0)).toEqual(["4h", "1h", "15m"]);
    expect(confluenceTfs(all[3]!, all, 0)).toEqual(["1h"]);
  });

  it("clusters overlapping zones; 2+ HTF = strong", () => {
    const all = [z("4h", 46.3, 47.0), z("1h", 46.4, 46.6), z("15m", 47.35, 47.5), z("1h", 48.1, 48.4, "bear"), z("15m", 48.0, 48.15, "bear")];
    const cl = clusterZones(all, 0.05);
    const strong = cl.filter((c) => c.strong);
    expect(strong).toHaveLength(1);
    expect(strong[0]!.bottom).toBe(46.3);
    expect(strong[0]!.tfs).toEqual(["4h", "1h"]);
    const bear = cl.find((c) => c.side === "bear")!;
    expect(bear.tfs).toEqual(["1h", "15m"]);
    expect(bear.strong).toBe(false);
  });
});
