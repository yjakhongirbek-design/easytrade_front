/**
 * Multi-timeframe zone confluence: zones of the same side whose boxes overlap (within a tolerance) across
 * timeframes. 2+ of 1D/4H/1H = STRONG (1st grade); only 15m/5m = SMALL (wears out after a few tests).
 */
import type { Zone, ZoneSide, ZoneTf } from "./vob";

export const HTF: readonly ZoneTf[] = ["1d", "4h", "1h"];
const TF_ORDER: Record<ZoneTf, number> = { "1d": 0, "4h": 1, "1h": 2, "15m": 3, "5m": 4 };

export interface Cluster {
  side: ZoneSide;
  top: number;
  bottom: number;
  zones: Zone[];
  /** Distinct timeframes, highest first. */
  tfs: ZoneTf[];
  /** Distinct HTF (1D/4H/1H) timeframes. */
  htfCount: number;
  strong: boolean;
  volume: number;
}

export function overlaps(a: { top: number; bottom: number }, b: { top: number; bottom: number }, tol: number): boolean {
  return a.bottom - tol <= b.top && b.bottom - tol <= a.top;
}

function distinctTfs(zones: Zone[]): ZoneTf[] {
  return [...new Set(zones.map((z) => z.tf))].sort((a, b) => TF_ORDER[a] - TF_ORDER[b]);
}

/** Distinct TFs (incl. its own) with a same-side zone overlapping `zone`. */
export function confluenceTfs(zone: Zone, all: Zone[], tol: number): ZoneTf[] {
  return distinctTfs(all.filter((z) => z.side === zone.side && overlaps(zone, z, tol)));
}

/** Groups same-side zones into overlap clusters (chained), sorted by price, high first. */
export function clusterZones(all: Zone[], tol: number, minHtf = 2): Cluster[] {
  const out: Cluster[] = [];
  for (const side of ["bull", "bear"] as const) {
    const zs = all.filter((z) => z.side === side).sort((a, b) => a.bottom - b.bottom);
    let cur: Zone[] = [];
    let top = -Infinity;
    const flush = () => {
      if (!cur.length) return;
      const tfs = distinctTfs(cur);
      const htfCount = tfs.filter((t) => HTF.includes(t)).length;
      out.push({
        side, top, bottom: Math.min(...cur.map((z) => z.bottom)), zones: cur, tfs, htfCount,
        strong: htfCount >= minHtf, volume: cur.reduce((s, z) => s + z.volume, 0),
      });
    };
    for (const z of zs) {
      if (cur.length && z.bottom - tol > top) {
        flush();
        cur = [];
        top = -Infinity;
      }
      cur.push(z);
      top = Math.max(top, z.top);
    }
    flush();
  }
  return out.sort((a, b) => b.top - a.top);
}
