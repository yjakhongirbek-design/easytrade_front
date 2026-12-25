/**
 * Signal engine v2 — the ONLY place for thresholds and parameters.
 *
 * Every number used by the regime detector, the 5 strategies, confluence grading,
 * the anti-late filter, cooldowns and the lifecycle lives here. Strategy code must
 * read from `cfg` and never hardcode a threshold. Units are noted on every field:
 *   - "%"      → plain percent (2 = 2%)
 *   - "frac"   → fraction (0.0005 = 0.05%) — used for funding, matching Binance's API
 *   - "ATR"    → multiple of the ATR named in the comment
 *   - "bars"   → closed candles of the timeframe named in the comment
 *
 * Live (`runner.ts`) and backtest (`backtest/engine-backtest.ts`) import the same object,
 * so a backtest always tests what production runs.
 */

export type StrategyName =
  | "trend_pullback"
  | "pre_pump"
  | "funding_squeeze"
  | "liquidity_sweep"
  | "breakout_retest"
  // ── added Nov 2026 (isNew: true in their config blocks) ──
  | "session_breakout"
  | "relative_strength"
  // ── added Dec 2026 ──
  | "momentum_continuation"
  | "ict_order_block"
  | "vob_reversal";

export type Regime = "TREND" | "RANGE" | "HIGH_VOL";

export const STRATEGY_LABELS: Record<StrategyName, string> = {
  trend_pullback: "Trend Pullback",
  pre_pump: "Pre-Pump",
  funding_squeeze: "Funding Squeeze",
  liquidity_sweep: "Liquidity Sweep",
  breakout_retest: "Breakout Retest",
  session_breakout: "Session Breakout",
  relative_strength: "Relative Strength",
  momentum_continuation: "Momentum Continuation",
  ict_order_block: "ICT Order Block",
  vob_reversal: "Zonadan qaytish",
};

/** Strategy config fields every block may have (old blocks omit the optional ones). */
interface StrategyCommon {
  enabled: boolean;
  /** true = recently added: 🆕 tag in Telegram, and (if newStrategies.capOnlyNewAtC) max Grade C without an old strategy agreeing. */
  isNew?: boolean;
  /** Sent signals per symbol per UTC day from this strategy (0/undefined = unlimited). */
  maxPerSymbolPerDay?: number;
  /**
   * false = silent: the strategy still runs, its signals are saved, tracked and counted in stats, but a group made
   * ONLY of silent strategies is not posted to Telegram (and does not use the hourly cap). Website can override.
   */
  telegram?: boolean;
  /**
   * true = the entry is a resting LIMIT away from price (OB / FVG retest), valid until the signal's own expiresAt:
   * anti-late skips the "price ran past the zone" check (price is supposed to be away from the zone).
   */
  limitOrder?: boolean;
}

export function strategyCommon(cfg: EngineConfig, name: StrategyName): StrategyCommon {
  return cfg.strategies[name] as StrategyCommon;
}

export function isNewStrategy(cfg: EngineConfig, name: StrategyName): boolean {
  return strategyCommon(cfg, name).isNew === true;
}

export function strategyTelegram(cfg: EngineConfig, name: StrategyName): boolean {
  return strategyCommon(cfg, name).telegram !== false;
}

/** A group is silent (DB + stats only, no Telegram) when every strategy in it is silent. */
export function isSilentGroup(cfg: EngineConfig, strategies: readonly StrategyName[]): boolean {
  return strategies.length > 0 && strategies.every((s) => !strategyTelegram(cfg, s));
}

export const ENGINE_CONFIG = {
  // ───────────── Universe & data ─────────────
  /**
   * Cron cadence (2026-12-11, Vercel Hobby CPU budget): the full scan (data + strategies + decisions) runs once per
   * `scanEveryMin` slot, `scanDelaySec` after the slot edge (strategies read only CLOSED 15m bars, so extra scans in
   * the same slot found the same signals). Other calls only update open trades + shadows (light mode).
   * Measured: one full scan ≈ 0.4 s CPU on a laptop (~1 s on Vercel), light mode is a few Mongo reads.
   */
  cycle: { scanEveryMin: 15, scanDelaySec: 2 },

  universe: {
    /** Minimum 24h quote volume in USD. Below this, pumps are easy to manipulate → symbol skipped. */
    minQuoteVolumeUsd: 20_000_000,
    /** Max symbols scanned per run (top by 24h volume). Keeps one run inside Binance weight limits (~7 weight/symbol). */
    maxSymbols: 40,
    /** Never scanned (stable/pegged pairs move ~0 and only produce noise). */
    exclude: ["USDCUSDT", "FDUSDUSDT", "TUSDUSDT", "USDPUSDT", "BTCDOMUSDT"],
    /** Concurrent symbol fetches in a live run. Higher = faster run, more burst load on Binance. */
    fetchConcurrency: 6,
  },

  /** Candles loaded per timeframe. Must cover the longest lookback (EMA200 + warmup on 4H/1H, BB percentile 100 on 15m). */
  history: {
    "4h": 260,
    "1h": 260,
    "15m": 220,
    "5m": 60,
    /** Open-interest points (15m period) = 25h. Covers "OI +x% / 4h" and "OI at 24h high". */
    oiPoints: 100,
  },

  // ───────────── Market regime (4H, per symbol) ─────────────
  regime: {
    adxPeriod: 14,
    /** ADX above this + EMA alignment → TREND. Below → RANGE. */
    adxTrend: 20,
    emaFast: 50,
    emaSlow: 200,
    atrPeriod: 14,
    /** ATR is compared with its own SMA over this many 4H bars. */
    atrAvgPeriod: 50,
    /** ATR > this × its average → HIGH_VOL (checked first, overrides TREND/RANGE). */
    highVolAtrMult: 1.8,
  },

  /** Which strategies may run in each regime. A strategy also needs `enabled: true` below. */
  routing: {
    // Old strategies first (unchanged), new ones appended.
    TREND: ["trend_pullback", "breakout_retest", "funding_squeeze", "pre_pump", "session_breakout", "relative_strength", "momentum_continuation", "ict_order_block", "vob_reversal"],
    RANGE: ["liquidity_sweep", "pre_pump", "funding_squeeze", "session_breakout", "relative_strength", "ict_order_block", "vob_reversal"],
    HIGH_VOL: ["liquidity_sweep", "funding_squeeze", "relative_strength", "momentum_continuation", "ict_order_block", "vob_reversal"],
  } as Record<Regime, StrategyName[]>,

  /** Rules for strategies marked `isNew: true`. */
  newStrategies: {
    /** A signal coming ONLY from new strategies (no old strategy agreeing) is capped at Grade C. */
    capOnlyNewAtC: true,
    /** Shown before a new strategy's name in Telegram ("Trend Pullback + 🆕 Session Breakout"). */
    tag: "🆕",
  },

  /** In HIGH_VOL the stop distance is multiplied by this (TPs are re-scaled to keep the same R multiples). */
  highVolStopMult: 1.3,

  // ───────────── Strategies ─────────────
  strategies: {
    trend_pullback: {
      enabled: true,
      /**
       * 4H context: EMA50 vs EMA200 direction and ADX(14) above this.
       * 20 → 30 on 2026-12-02: ADX < 30 pullbacks lost in both halves of both coin sets, ≥ 35 won in all four
       * (`npm run backtest:analyst -- --set strategies.trend_pullback.adxMin=30`). Weak trends = chop.
       */
      adxMin: 30,
      /** 1H EMA band the pullback must reach. */
      emaBandFast: 20,
      emaBandSlow: 50,
      /** Alternative zone: Fibonacci retracement band of the last 1H impulse. */
      fibLow: 0.382,
      fibHigh: 0.618,
      /** Pivot strength (bars on each side) for 1H swing detection (impulse + TP1 target). */
      swingPivot1h: 3,
      /** The zone must have been touched within the last N closed 1H bars. */
      zoneLookback1h: 4,
      /** Pivot strength for the 15m lower-high / higher-low used by the break trigger. */
      swingPivot15m: 2,
      /** The broken 15m swing must be at most this many 15m bars old. */
      triggerSwingMaxAge: 24,
      /** SL = zone low − this × ATR(1H). */
      slAtr: 0.5,
      /** TP2 = this many R from entry midpoint. */
      tp2R: 2,
      /** TP1 falls back to this many R when no swing high sits between 0.5R and TP2. */
      tp1FallbackR: 1,
      baseConfidence: 55,
      /**
       * Pullback-vs-reversal factors (measured only, no points): shape of the 1H pullback after the last impulse.
       * tp_deep = retraced more than `deepFib` of the impulse; tp_pb_heavy = pullback avg volume > `heavyVolRatio` × impulse avg volume.
       */
      shape: { deepFib: 0.786, heavyVolRatio: 1 },
    },

    pre_pump: {
      enabled: true,
      /**
       * Silent since 2026-12-02 (still runs, saved and tracked on /engine, not posted): negative in both halves of
       * both coin sets even with the 1H gate (13 coins −20R, 9 other coins −13R; long and short).
       */
      telegram: false,
      /** Bollinger(20, 2) on 15m. */
      bbPeriod: 20,
      bbStd: 2,
      /** "Squeeze": BB bandwidth percentile ≤ this (%) over the last `bbRankWindow` 15m bars. */
      bbSqueezePct: 10,
      bbRankWindow: 100,
      /** Squeeze counts if it happened within the last N 15m bars (volume surge itself widens the bands). */
      squeezeRecentBars: 4,
      /** Volume: average of last `volBars` 15m bars > `volMult` × SMA(`volAvgPeriod`) of the bars before them. */
      volBars: 3,
      volMult: 2.5,
      volAvgPeriod: 20,
      /** OI rose at least this (%) over `oiWindowHours` while |price change| stayed within `flatPricePct` (%). */
      oiRisePct: 8,
      oiWindowHours: 4,
      flatPricePct: 2,
      /** BTC filter: BTC 1h move against the bias must not exceed this (%). Mirrored for short bias. */
      btcMaxAdverse1hPct: 1.5,
      /** WATCH fires when at least this many of the 4 conditions (squeeze, volume, OI, BTC) are true. */
      minConditions: 3,
      /** Pre-pump range = high/low of the last N 15m bars (4h). */
      rangeBars: 16,
      /** WATCH → ENTRY: a 15m close beyond the range with volume > this × average. */
      breakoutVolMult: 2,
      /** A breakout upgrades only if a WATCH state existed within the last N 15m bars. */
      watchValidBars: 24,
      /** ENTRY levels: SL at range midpoint ∓ this × ATR(15m); TP1/TP2 = 1× / 2× range height from entry. */
      slAtr: 0.25,
      tp1RangeMult: 1,
      tp2RangeMult: 2,
      baseConfidence: 50,
      watchConfidence: 40,
    },

    funding_squeeze: {
      enabled: true,
      /** Silent since 2026-12-10 (user: "foydasizlarni olib tashla"): live 28.11–10.12 −0.8R (22 closed; last 7d −2.6R) on Telegram. Still tracked. */
      telegram: false,
      /** Long (short-squeeze) setup: funding below this (frac). −0.0005 = −0.05%. */
      longFundingMax: -0.0005,
      /** Short (long-squeeze) setup: funding above this (frac). 0.0008 = +0.08%. */
      shortFundingMin: 0.0008,
      /** "OI rising": OI up at least this (%) over `oiWindowHours`. */
      oiRisePct: 2,
      oiWindowHours: 4,
      /** "OI at local high": OI ≥ this fraction of its 24h max. */
      oiLocalHighFrac: 0.98,
      /** "No new low/high": the last `recentBars` 15m bars did not exceed the extreme of the prior `priorBars`. */
      recentBars: 8,
      priorBars: 32,
      swingPivot15m: 2,
      triggerSwingMaxAge: 24,
      /** SL = last opposite 15m swing ∓ this × ATR(15m). */
      slAtr: 0.3,
      tp1R: 1.2,
      tp2R: 2.5,
      /** Bonus confidence when CVD / volume declines into a long-squeeze short. */
      cvdBonus: 8,
      cvdBars: 16,
      baseConfidence: 55,
    },

    liquidity_sweep: {
      /**
       * Off since 2026-12-01 (user request): live 28.11–01.12 = 30 trades, 21 SL (15 within 1h), −6R.
       * Backtest was already −128R / PF 0.68 (40 coins × 180d). Can be switched back on from the website.
       */
      enabled: false,
      /** Silent since 2026-11-30: −128R / PF 0.68 on 40 coins × 180d in every TP variant. */
      telegram: false,
      /** Equal highs/lows: ≥ `equalMinTouches` 1H swing points within `equalTolAtr` × ATR(1H). */
      equalMinTouches: 2,
      equalTolAtr: 0.15,
      equalLookback1h: 72,
      swingPivot1h: 3,
      /** Sweep candle (15m) volume > this × SMA(volAvgPeriod). */
      volMult: 1.5,
      volAvgPeriod: 20,
      /** SL = wick tip ± this × ATR(15m). */
      slAtr: 0.1,
      /** Entry zone extends this × ATR(15m) from the confirmation close back toward the level. */
      entryZoneAtr: 0.3,
      baseConfidence: 55,
      /** Weekly levels are stronger liquidity than daily. */
      weeklyBonus: 8,
    },

    breakout_retest: {
      enabled: true,
      /** Silent since 2026-12-10 (user: "foydasizlarni olib tashla"): live 28.11–10.12 −6.3R (0/6 wins; backtest PF 0.38) on Telegram. Still tracked. */
      telegram: false,
      /** Range = the `rangeBars` 15m bars before the breakout candle. */
      rangeBars: 20,
      /** Range height must be below this × ATR(15m). */
      maxRangeAtr: 3,
      /** Breakout candle closes outside with volume > this × SMA(volAvgPeriod). */
      volMult: 2,
      volAvgPeriod: 20,
      /** Retest must happen within this many 15m bars after the breakout. */
      retestMaxBars: 8,
      /** "Touch" tolerance around the broken level, × ATR(15m). */
      retestTolAtr: 0.15,
      /** SL = broken level ∓ this × ATR(15m). */
      slAtr: 0.6,
      /** Entry zone = broken level → level ± this × ATR(15m). */
      entryZoneAtr: 0.3,
      tp1RangeMult: 1,
      tp2RangeMult: 2,
      baseConfidence: 55,
    },

    // ───── new strategies ─────

    session_breakout: {
      enabled: true,
      /** Silent since 2026-12-10 (user: "foydasizlarni olib tashla"): live 28.11–10.12 −0.4R (3 closed) on Telegram. Still tracked. */
      telegram: false,
      isNew: true,
      /** One session signal per symbol per UTC day (London and NY together). */
      maxPerSymbolPerDay: 1,
      /** Session hours in UTC (decimals allowed: 13.5 = 13:30). Asia range is built from 15m bars in [start, end). */
      asia: { startHour: 0, endHour: 7 },
      /** Breakout windows: the breakout candle must OPEN inside one of them. */
      london: { startHour: 7, endHour: 9 },
      newYork: { startHour: 13, endHour: 15 },
      /**
       * Daylight saving. false = the hours above are used all year.
       * true = the London/NY hours above are SUMMER (DST) times; while EU (London) / US (NY) DST is not
       * in effect, that window shifts later by `dstShiftHours`. Asia never shifts.
       */
      dstAdjust: false,
      dstShiftHours: 1,
      /** Skip the day when Asia range height is outside [minRangeAtr1h, maxRangeAtr1h] × ATR(14, 1H). */
      minRangeAtr1h: 0.5,
      maxRangeAtr1h: 2.5,
      /** Asia range needs at least this fraction of its 15m bars (missing data guard). */
      minAsiaBarsFrac: 0.9,
      /** Breakout candle (15m) volume > this × SMA(volAvgPeriod) of the bars before it. */
      volMult: 1.8,
      volAvgPeriod: 20,
      /**
       * Candles after the breakout that must all close outside the range before the signal is sent.
       * A close back inside within these candles = sweep → no signal (Liquidity Sweep's territory).
       */
      confirmBars: 2,
      /** Entry zone = Asia High ± this × ATR(15m) (Asia Low for shorts). */
      zoneAtr: 0.2,
      /** "Below retest low" SL candidate = zone low − this × ATR(15m). The tighter of it and the Asia midpoint is used. */
      slBufferAtr: 0.1,
      /** …but the stop is never closer than minSlAtr × ATR(minSlAtrTf) to the entry midpoint. */
      minSlAtr: 0.7,
      minSlAtrTf: "15m" as "15m" | "1h",
      /** TP1 in R. TP2 = breakout level ± Asia range height × tp2RangeMult. */
      tp1R: 1,
      tp2RangeMult: 1,
      /** Unfilled zone expires after this many minutes from the signal. */
      validMin: 60,
      baseConfidence: 55,
      /** + up to this many confidence points for volume above volMult (2 pts per 0.5x). */
      volBonusMax: 10,
    },

    relative_strength: {
      enabled: true,
      /** Silent since 2026-12-10 (user: "foydasizlarni olib tashla"): live 28.11–10.12 −0.4R (6 closed) on Telegram. Still tracked. */
      telegram: false,
      isNew: true,
      /** RS = symbol return − BTC return (%), measured on 15m closes over these windows. */
      rsShortHours: 4,
      rsLongHours: 24,
      /** Watchlist LONG: BTC 4h return < −btcMovePct while symbol RS 4h > +rsMinPct. SHORT: mirror (BTC up, RS < −rsMinPct). */
      btcMovePct: 2,
      rsMinPct: 3,
      /** A watchlist entry lives this long after the last 15m close where the condition held. */
      watchHours: 12,
      /** Ranking score = RS 4h + rsLongWeight × RS 24h (sign flipped for shorts). Only the top `topN` per side may trigger. */
      rsLongWeight: 0.5,
      topN: 3,
      /** BTC stabilisation (LONG trigger): last BTC 15m swing low (pivot `btcSwingPivot`) higher than the one before, within `btcSwingLookback` bars… */
      btcSwingPivot: 2,
      btcSwingLookback: 32,
      /** …and BTC closes above EMA(btcEma) after closing below it within the last `reclaimBars` bars. SHORT: lower high + lost EMA. */
      btcEma: 20,
      reclaimBars: 4,
      /** Symbol trigger: last 15m close breaks the high (low) of the previous `rangeBars` 15m bars (fresh break). */
      rangeBars: 16,
      /** Entry zone: close → close ∓ entryZoneAtr × ATR(15m). */
      entryZoneAtr: 0.3,
      /** SL = range midpoint ∓ slAtr × ATR(15m), but at least minSlAtr × ATR(15m) from the entry midpoint. */
      slAtr: 0.2,
      minSlAtr: 0.7,
      tp1R: 1.2,
      tp2R: 2.5,
      baseConfidence: 55,
      /** + this many points per 1% of RS 4h above rsMinPct, capped at rsBonusMax. */
      rsBonusPerPct: 2,
      rsBonusMax: 10,
    },
    momentum_continuation: {
      enabled: true,
      isNew: true,
      /** Silent until the backtest + a few live weeks prove it (DB + stats only). */
      telegram: false,
      maxPerSymbolPerDay: 2,
      /** Flag length (15m bars between the impulse extreme and the trigger bar). */
      flagMinBars: 3,
      flagMaxBars: 12,
      /** Impulse start is searched this many 15m bars before the impulse extreme. */
      impulseMaxBars: 16,
      /** Impulse height ≥ this × ATR(14, 1H). */
      impulseAtr1h: 2.5,
      /** Flag retrace of the impulse (frac). Shallow only: pullback study Dec 2 (< 0.52 = only stable edge). */
      minDepth: 0.15,
      maxDepth: 0.5,
      /** Flag avg volume ≤ this × impulse avg volume (quiet flag). */
      maxFlagVolRatio: 0.8,
      /** Trigger bar volume ≥ this × flag avg volume. */
      triggerVolMult: 1.2,
      /** BTC 1H return over btcHours must point the same way (alts only). */
      btcFilter: true,
      btcHours: 4,
      /** Entry zone: close → close ± entryZoneAtr × ATR(15m). */
      entryZoneAtr: 0.3,
      /** SL = flag extreme ± slBufferAtr × ATR(15m), at least minSlAtr × ATR(15m) from the entry midpoint. */
      slBufferAtr: 0.15,
      minSlAtr: 0.7,
      /** Skip when risk > this × impulse height (stop too wide after a deep flag). */
      maxRiskImpulseFrac: 0.6,
      tp1R: 1,
      /** TP2 = measured move (impulse × mult beyond the broken level), at least tp2MinR. */
      tp2ImpulseMult: 1,
      tp2MinR: 2,
      baseConfidence: 55,
      impulseBonusPerAtr: 3,
      impulseBonusMax: 10,
      shallowDepth: 0.33,
      shallowBonus: 5,
    },
    /** ICT: sweep → BOS → FVG displacement → limit at the order block, 4H trend only. Research: scripts/ict-research.ts. */
    ict_order_block: {
      enabled: true,
      isNew: true,
      /** Silent until the backtest + live weeks prove it (DB + stats only). */
      telegram: false,
      limitOrder: true,
      maxPerSymbolPerDay: 2,
      /** 15m pivot: k bars each side. */
      pivotK: 3,
      /** Pivots / leg searched in this many 15m bars. */
      lookbackBars: 120,
      /** Leg height (origin → leg extreme) ≥ this × ATR(15m). */
      minDispAtr: 1,
      /** Limit zone = OB edge ∓ zoneAtr × ATR (lifecycle fills at the edge). */
      zoneAtr: 0.05,
      slBufferAtr: 0.1,
      minRiskAtr: 0.2,
      maxRiskAtr: 4,
      /** Resting limit stays valid this long (research: 32 × 15m). */
      expiryMin: 480,
      tp1R: 1.5,
      tp2R: 3,
      baseConfidence: 55,
      dispBonusPerAtr: 2,
      dispBonusMax: 10,
      /**
       * Variants (2026-12-10, user's "ICT entry model": sweep → MSS → FVG):
       *   sweepMode  "pivot" = the previous opposite pivot was swept · "equal" = only an EQL/EQH pair (two pivots
       *              within eqTolAtr × ATR) swept — the double bottom/top where stops pile up.
       *   entryMode  "ob" = limit at the order block edge · "fvg" = limit at the proximal edge of the leg's last FVG.
       *   targetMode "fixed" = tp1R / tp2R · "liquidity" = TP2 at the nearest older swing beyond the leg
       *              (draw on liquidity, searched in liqLookbackBars), TP1 halfway; rejected under minLiqRR.
       * Backtest 2026-12-10 (180d, quality gate on, ICT-primary trades; CORE_20 | 12 other coins):
       *   pivot/ob/fixed  (default)  +37.4R PF 1.56 halves +.16/+.38 | +8.0R PF 1.14 halves −.02/+.17
       *   pivot/fvg/fixed            +29.1R PF 1.24 halves +.01/+.23 | +25.9R PF 1.30 halves −.01/+.29  (more fills, lower avg)
       *   equal sweep (EQH/EQL)      +12.7R PF 1.62 on CORE_20, but −5.3R PF 0.71 on the other coins → overfit, rejected
       *   liquidity target           far fewer signals (often no swing beyond), worse everywhere → rejected
       * Kept the default; no variant beat it on both coin sets and both halves.
       */
      sweepMode: "pivot" as "pivot" | "equal",
      eqTolAtr: 0.15,
      entryMode: "ob" as "ob" | "fvg",
      targetMode: "fixed" as "fixed" | "liquidity",
      liqLookbackBars: 480,
      minLiqRR: 1.5,
      /**
       * Only signals whose 15m bar closes in [from, to) UTC hours. null = any hour.
       * Backtest 2026-12-25 (180d, ICT-primary, CORE_20 | 12 other coins, avg R by half):
       *   all hours   +.22/+.32 (143) | −.10/+.13 (93)
       *   12–18 UTC   +.56/+.43 (52)  | +.20/+.20 (30)   neighbours 11–16, 12–16, 12–17 also + in all 4 cells
       *   06–12 UTC (London) worst on both sets. One of ~25 slices tested → still a hypothesis, paper first.
       * Not robust (sign flips in a cell): sweep-bar volume ≥1.5×, OI drop on the sweep bar, leg <4 bars.
       */
      sessionUtc: [12, 18] as [number, number] | null,
    },
    /**
     * "Zonadan qaytish" (Volumetric OB Reversal, user's strategy 2026-12-13): strong HTF volumetric OB (zones/vob.ts,
     * 2+ of 1D/4H/1H overlapping) → liquidity sweep into it → CHoCH by a closed candle → limit at the CHoCH leg's OB.
     * Research: scripts/vob-research.ts. Silent until the backtest + live weeks prove it.
     */
    vob_reversal: {
      enabled: true,
      isNew: true,
      telegram: false,
      limitOrder: true,
      maxPerSymbolPerDay: 2,
      /**
       * "reversal" = any strong zone (counter-trend allowed, lower confidence) ·
       * "trend" = only with the 4H trend (state + close vs EMA50 4H), after a pullback of the last 1H leg of depth
       * minDepth…maxDepth (HH → HL for long), TP1 at the leg's extreme (trendTp "leg"), R:R ≥ trendMinRR.
       */
      mode: "reversal" as "reversal" | "trend",
      trendNeedSeq: false,
      legLookback1h: 48,
      minLegAtr1h: 3,
      minDepth: 0.2,
      maxDepth: 0.62,
      trendTp: "leg" as "leg" | "zone",
      trendMinRR: 1.5,
      /** Pivot k (bars each side) per timeframe for swings / OB detection. */
      pivots: { d1: 2, h4: 3, h1: 3, m15: 3 },
      /** Active zones kept per side per TF (newest first). */
      maxZonesPerSide: 6,
      /** Zones of different TFs "coincide" when their boxes overlap within this × ATR(1H). */
      confTolAtr1h: 0.3,
      /** Distinct 1D/4H/1H timeframes with an overlapping zone (incl. the zone's own TF). */
      minHtfTfs: 2,
      /** Zone tested this many times before the current visit → worn out, skip. */
      maxPriorTouches: 2,
      /** Long only from the 4H range's discount half (short: premium). */
      requireDiscount: true,
      /** The reversal extreme is searched in this many 15m bars before the CHoCH. */
      sweepLookback: 16,
      /** "pivot" = must take out the previous 15m pivot (liquidity) · "zone" = entering the zone is enough. */
      sweepMode: "pivot" as "pivot" | "zone",
      sweepPivotLookback: 96,
      /** The wick may pierce the zone's far edge by at most this × ATR(15m) (more = zone is breaking, not holding). */
      maxPierceAtr: 1.5,
      /** CHoCH timeframe; 5m uses `chochPivot5m`. */
      chochTf: "15m" as "15m" | "5m",
      chochPivot5m: 2,
      /** "ob" = limit at the small OB's proximal edge · "mid" = its middle · "market" = at the CHoCH close. */
      entryMode: "ob" as "ob" | "mid" | "market",
      zoneAtr: 0.05,
      /** "zone" = SL beyond the HTF zone's far edge (or the sweep, whichever is further) · "sweep" = beyond the sweep extreme only. */
      slMode: "zone" as "zone" | "sweep",
      slBufferAtr: 0.15,
      minRiskAtr: 0.3,
      maxRiskAtr: 4,
      /** TP1 (nearest opposing zone) must be ≥ this many R away. */
      minRR: 2,
      /** TP1 capped at this many R (very far zones). */
      maxTp1R: 4,
      /** No opposing zone above → TP1 at this many R ("open sky"). */
      openSkyR: 2.5,
      /** TP2 fallback (R) when no HTF zone lies beyond TP1. */
      tp2R: 4,
      /** true = 15m zones also count as the TP1 blocker; false = only 1D/4H/1H zones. */
      tp1AnyTf: true,
      /** Daily trend: "conf" = moves confidence only · "block" = skip against it · "require" = only with it. */
      dailyFilter: "conf" as "conf" | "block" | "require",
      /** Zone's volume share (% of active zones on its TF) at least this — "heavy" zones only. */
      minSharePct: 0,
      expiryMin: 240,
      baseConfidence: 62,
      perExtraTf: 5,
      dailyBonus: 5,
      dailyPenalty: 8,
      heavySharePct: 30,
      heavyBonus: 3,
    },
  },

  /** Generic entry zone for trigger-candle strategies: close → close ∓ this × ATR(15m) (a limit zone, not a market order). */
  entryZoneAtr: 0.3,

  // ───────────── Supporting factors (confidence points only) ─────────────
  factors: {
    rsiPeriod: 14,
    /** Divergence is checked between the last two 15m swing points within this many bars. */
    divergenceLookback: 40,
    divergencePivot: 3,
    rsiDivergencePts: 5,
    cvdDivergencePts: 5,
    /** Relative strength vs BTC over this many 1H bars. */
    rsHours: 4,
    rsPts: 5,
    /** Price on the trade side of the UTC-session VWAP. */
    vwapPts: 3,
  },

  // ───────────── Data providers (Part A) ─────────────
  /**
   * Pluggable data sources. A disabled or failing provider never blocks a signal: its factor is
   * skipped. API keys come ONLY from environment variables (named in `envKey`).
   */
  providers: {
    /** Retry with exponential backoff: attempts per call and first delay (ms, doubles each retry). */
    retries: 2,
    backoffMs: 400,
    /** After HTTP 429/418 the provider is not called again for this long (ms) unless Retry-After says longer. */
    rateLimitCooldownMs: 120_000,
    /** Health: "down" after this many consecutive failed runs; "degraded" = recent error or stale data. */
    downAfterFailures: 3,
    /** Data older than this many minutes counts as stale → "degraded". */
    staleMin: 10,
    /** A2: CVD / absorption / delta divergence from kline taker volume — free, no extra requests. */
    orderflow: { enabled: true },
    /**
     * A1: REST depth snapshot (Binance futures /fapi/v1/depth) — free. Weight 20 per 1000-level call,
     * so only a watch set is fetched each run: symbols with a fresh raw signal, symbols with an active
     * signal, plus the top `alwaysWatchTop` by volume (for wall history), max `maxSymbols`.
     */
    orderbook: { enabled: true, depthLimit: 1000, maxSymbols: 10, alwaysWatchTop: 4, ttlMs: 50_000 },
    /**
     * A5: positioning ratios (Binance /futures/data/*) — free. Same watch set as the order book.
     * 30-day 2h history is cached `historyTtlMs`, the current 5m point `currentTtlMs`. Binance limits
     * these endpoints to ~1000 requests / 5 min per IP; 3 per symbol per refresh stays far below.
     */
    positioning: { enabled: true, historyTtlMs: 2 * 3_600_000, currentTtlMs: 5 * 60_000 },
    /**
     * A4: Binance SPOT klines (api.binance.com, separate weight budget from futures) — free.
     * Same watch set. 1h baseline cached `baselineTtlMs`, 15m window `windowTtlMs`. A coin without
     * a spot pair is remembered for `noSpotTtlMs` and gets no A4 factor.
     */
    spotflow: { enabled: true, baselineTtlMs: 30 * 60_000, windowTtlMs: 60_000, noSpotTtlMs: 24 * 3_600_000 },
    /**
     * Real USDT dominance (CoinGecko /global, free, no key) — live only, no history for the backtest.
     * One call per `ttlMs`. A sample is kept every `sampleEveryMin` for `keepHours` (EngineMarketState) to get 1h / 4h change.
     */
    usdtd: { enabled: true, ttlMs: 60_000, sampleEveryMin: 5, keepHours: 48 },
  },

  /** Confidence points from the new data sources — factors only, never hard filters. */
  dataFactors: {
    orderflow: {
      /** Absorption window: last `absWindow` candles of `absTf` (5m × 3 = 15 min). */
      absTf: "5m" as "5m" | "15m",
      absWindow: 3,
      /** Average aggressive volume is measured over the `absLookback` candles before the window. */
      absLookback: 48,
      /** Aggressive buy (sell) volume in the window > absMult × average… */
      absMult: 3,
      /** …while price progressed < absMaxMoveAtr × ATR(15m) in that direction = absorption. */
      absMaxMoveAtr: 0.3,
      /** Delta divergence on 15m: new high/low vs the previous `divLookback` bars without a new CVD high/low. */
      divLookback: 20,
      /** CVD trend = delta of the last `cvdTrendBars` 15m bars ÷ their volume (stored, no points). */
      cvdTrendBars: 4,
      /** Points: absorption on the trade's side (e.g. sellers absorbed before a long) / against it. */
      absorptionAlignedPts: 8,
      absorptionOpposedPts: -8,
      divergenceAlignedPts: 5,
      divergenceOpposedPts: -5,
    },

    orderbook: {
      /** Imbalance ranges around mid (%). Measured over min(range, snapshot coverage). */
      imbalanceRangesPct: [0.5, 1] as number[],
      /** |imbalance| above this = a bid (or ask) imbalance (−1…1 scale). Uses the first range. */
      imbalanceThreshold: 0.2,
      /** Wall detection: levels grouped into buckets of bucketPct % of price… */
      bucketPct: 0.05,
      /** …a wall = bucket notional > wallMult × the side's average bucket, and ≥ minWallUsd. */
      wallMult: 5,
      minWallUsd: 100_000,
      maxWallsPerSide: 5,
      /** Ignore levels farther than this from mid (%). */
      wallMaxDistPct: 2,
      /** Same wall next run with ≥ this fraction of its size = "persists". */
      persistMinFrac: 0.5,
      /** Points: imbalance on the trade's side / against it. */
      imbalanceAlignedPts: 3,
      imbalanceOpposedPts: -3,
      /** Pre-Pump: extra points when the bid (ask) imbalance supports the pump (dump). */
      prePumpImbalancePts: 4,
      /** Opposing wall between entry and entry + wallAheadAtr × ATR(15m) in the trade direction (breakout-type strategies). */
      wallAheadAtr: 1,
      wallAheadPts: -6,
      breakoutStrategies: ["breakout_retest", "session_breakout", "relative_strength", "pre_pump", "momentum_continuation"] as string[],
      /** Supporting wall within wallBehindAtr × ATR(15m) below a long's zone (above a short's). Persisting walls only. */
      wallBehindAtr: 0.5,
      wallBehindPts: 4,
      /** Liquidity Sweep: a wall within sweepWallAtr × ATR(15m) of the swept level. */
      sweepWallAtr: 0.3,
      sweepWallPts: 5,
      /** Wall events (new / eaten / pulled) are kept this many days (Mongo TTL). */
      eventRetentionDays: 30,
    },

    positioning: {
      /** Ranking window (days) and extreme band: top / bottom extremePct % of that window. */
      windowDays: 30,
      extremePct: 10,
      /** Fewer history points than this → metric unknown (no factor). 30 days × 12 = 360. */
      minHistoryPoints: 100,
      /** Contrarian strategies: + points when the crowd (global account ratio) is extreme on the OTHER side. */
      contrarianStrategies: ["funding_squeeze", "liquidity_sweep"] as string[],
      crowdAgainstPts: 6,
      /** Any strategy: − points when joining a crowd that is extreme on the SAME side. */
      crowdWithPts: -3,
      /** Momentum (breakout-type) strategies: + points when taker flow is extreme in the trade direction. */
      momentumStrategies: ["breakout_retest", "session_breakout", "relative_strength", "pre_pump", "momentum_continuation"] as string[],
      takerWithPts: 3,
    },

    spotflow: {
      /** Window = last 4 closed 15m bars (1h); baseline = median hourly ratio of the last 168 1h bars (7 days). */
      windowBars: 4,
      baselineHours: 168,
      /** Baseline needs this fraction of aligned futures/spot hours. */
      minAlignedFrac: 0.8,
      /** spike = window ratio ÷ baseline. ≥ futuresSpike → futures-driven; ≤ spotSpike → spot-driven. */
      futuresSpike: 1.5,
      spotSpike: 0.7,
      /** Only judged when the window moved ≥ this (%) in the trade direction. */
      minMovePct: 0.5,
      /** Points (any strategy) when the move into the signal was spot-driven / futures-driven. */
      spotDrivenPts: 4,
      futuresDrivenPts: -4,
      /** Pre-Pump: extra points for a spot-driven move. */
      prePumpSpotPts: 3,
    },
  },

  /** Website/backtest "with vs without" table: boolean feature keys starting with these prefixes. */
  factorStats: { prefixes: ["df_", "sf_rsi_div", "sf_cvd_div", "tgt_open_sky", "tgt_room_lt1", "mkt_with", "mkt_against", "mkt_late_long", "usdtd_with", "usdtd_against", "tp_", "an_"] as string[], minSignals: 10 },
  /** Loss types (stats only): instant = MFE < instantMfeR (never went our way), gave_back = MFE ≥ gaveBackMfeR, else slow. */
  lossTypes: { instantMfeR: 0.3, gaveBackMfeR: 1 },

  // ───────────── Confluence ─────────────
  confluence: {
    /** Same symbol + direction within this window are merged into ONE message. */
    windowMin: 30,
    /** Confidence added per extra agreeing strategy. */
    extraStrategyPts: 10,
    /** Grade thresholds by number of distinct strategies. */
    gradeB: 2,
    gradeA: 3,
  },

  // ───────────── Anti-late ─────────────
  antiLate: {
    /** Price more than this × ATR(15m) beyond the entry zone in the trade direction → MISSED, not sent. */
    maxChaseAtr: 0.8,
    /** Default signal validity (unfilled limit zone). 45 min = 3 × 15m trigger candles. */
    expiryMin: 45,
    /** Minimum reward:risk from entry midpoint to TP2. */
    minRR: 1.8,
    /**
     * Skip when round-trip cost (backtest.roundTripCostPct) is more than this many R — i.e. the stop
     * is so tight that fees eat the edge (0.12% cost on a 0.4% stop = 0.3R lost on every trade).
     */
    maxCostR: 0.25,
  },

  // ───────────── Structural targets + "is the path clear?" (targets.ts) ─────────────
  targets: {
    /**
     * "fixed" = TPs exactly as each strategy computes them (R multiples / range heights).
     * "structure" = TP1/TP2 moved to the nearest real levels (PDH/PDL, PWH/PWL, equal highs/lows,
     * unbroken 4H/1H swings, 1H order blocks, round numbers, live order-book walls). Entry and stop never change.
     */
    mode: "fixed" as "fixed" | "structure",
    /** Per-strategy override of `mode`. */
    byStrategy: {
      // 2026-11-30 A/B (40 coins × 180d): structure ≥ fixed in BOTH halves for these four.
      trend_pullback: "structure",
      breakout_retest: "structure",
      session_breakout: "structure",
      relative_strength: "structure",
    } as Partial<Record<StrategyName, "fixed" | "structure">>,
    /** Points per level source. Levels within `mergeAtr1h` × ATR(1H) merge; 2+ independent kinds (swings ≈ daily/weekly H/L count once) → +1 (max 3). */
    strength: { pw: 3, pd: 2, equal: 2, swing4h: 2, swing1h: 1, ob1h: 1, round: 1, wall: 1 } as Record<string, number>,
    mergeAtr1h: 0.2,
    /** Swing lookbacks (bars). A swing only counts while no later candle traded through it. */
    swing4hLookback: 180,
    swing4hPivot: 3,
    swing1hLookback: 168,
    /** 1H order block: last opposite candle before an impulse whose body ≥ obImpulseAtr × ATR(1H); unmitigated only. */
    ob1hLookback: 120,
    obImpulseAtr: 1.5,
    /** Round numbers: step = 10^floor(log10(price)) × roundStepFrac (SOL 183 → 50, BTC 95k → 5000). */
    roundStepFrac: 0.5,
    /** Targets sit this × ATR(15m) BEFORE the level (price often turns just short of it). */
    frontRunAtr: 0.1,
    /** TP1 = first level (strength ≥ tp1MinStrength) at least tp1MinR away, at most tp1MaxR. Otherwise the strategy's TP1. */
    tp1MinR: 1,
    tp1MaxR: 2.5,
    tp1MinStrength: 1,
    /**
     * TP2 = first level with strength ≥ tp2MinStrength beyond TP1 (≤ tp2MaxR). If it sits below antiLate.minRR the
     * signal is rejected — the real room is too small. No such level → the strategy's TP2, kept ≥ tp2MinGapR R beyond TP1.
     */
    tp2MinStrength: 2,
    tp2MaxR: 4,
    tp2MinGapR: 0.3,
    /**
     * "Is the path clear?" — a level of strength ≥ minStrength between the entry zone and minRoomR from entry →
     * signal rejected (status rejected_rr). Works in both modes; it never moves levels.
     */
    pathFilter: { enabled: false, minRoomR: 1, minStrength: 2 },
    /**
     * "Open sky": no strength ≥ pathFilter.minStrength level ahead at all (new highs / lows). Confidence + this.
     * 2026-11-30 A/B: +0.14R/trade, PF 1.36 vs −0.05R for the rest. Factor `tgt_open_sky`.
     */
    openSkyPts: 8,
  },

  // ───────────── Market breadth (USDT.D proxy, breadth.ts) ─────────────
  market: {
    /** 1H EMA period for "% of coins above EMA". */
    emaPeriod: 50,
    /** Breadth needs at least this many coins (else null → no factor, no filter). */
    minCoins: 10,
    /** |mkt_align| ≥ this → `mkt_with` / `mkt_against` (score −1…+1; 0.4 ≈ 70% of coins up and above EMA). */
    alignThreshold: 0.4,
    /**
     * Confidence points — signals are never blocked, only weighted. Defaults from the 2026-11-30 backtest (40 coins × 180d):
     *   LONG while the market already pumped (mkt_align ≥ alignThreshold): −0.19R / −0.07R per trade in the two halves → minus.
     *   Against the market: +0.03…+0.08R → small plus. With the market (shorts): flips with the BTC regime → 0.
     */
    points: { lateLong: -8, against: 3, with: 0 },
    /** USDT.D change (percentage points over 4h) that counts as "rising" / "falling" in the message arrow. */
    usdtdMovePp: 0.03,
    /**
     * Real USDT.D 4h change "aligned" with the trade (falling for a long, rising for a short), in pp.
     * 2026-11-30 backtest on our USDT.D history (90d, 40 coins): top quintile (≥ +0.044) +0.107R / PF 1.24 in both
     * halves; bottom quintile (≤ −0.026) −0.047R; LONG while USDT.D rises −0.157R / PF 0.73. 1h change: no pattern.
     */
    usdtd: { withPp: 0.04, againstPp: -0.03, withPts: 5, againstPts: -5 },
  },

  // ───────────── Chart analyst (analyst/) ─────────────
  /**
   * Reads the whole chart once per symbol per cycle (1D/4H/1H structure, premium/discount + stretch, OI × price,
   * breadth) → bias −100…+100, phase, levels, scenarios. Strategies get it as `input.analysis`; every signal gets
   * `an_*` factors and a "📊 Chart tahlili" block in Telegram. MEASURE FIRST: all points are 0 and the gate is off
   * until `npm run backtest:analyst` shows a stable effect in both halves.
   */
  analyst: {
    enabled: true,
    /** Swing pivot strength per timeframe; seqWeight = share of the HH/HL sequence in the score (rest = BOS/CHoCH state). */
    structure: { pivot1d: 2, pivot4h: 3, pivot1h: 3, seqWeight: 0.4 },
    /** Bias weights (re-normalised when a component is missing, e.g. no OI or no breadth). */
    weights: { d1: 0.3, h4: 0.3, h1: 0.15, flow: 0.15, market: 0.1 },
    location: {
      /** Dealing range = high/low of the last N 4H bars (60 = 10 days) / N daily bars. */
      range4hBars: 60,
      range1dBars: 30,
      /** pd4h ≥ premium = expensive (bad for a long); ≤ discount = cheap (bad for a short). */
      premium: 0.75,
      discount: 0.25,
      /** "Good location": long at pd4h ≤ goodLong, short at pd4h ≥ goodShort. */
      goodLong: 0.45,
      goodShort: 0.55,
    },
    /** Stretch from the mean: (price − EMA50 4H) / ATR 4H and (price − EMA20 1H) / ATR 1H. */
    extension: { overextAtr4h: 3, overextAtr1h: 2.5 },
    flow: {
      /** OI × price thresholds (%): a move / OI change smaller than this counts as flat. */
      price4hPct: 0.75,
      oi4hPct: 1.5,
      price24hPct: 2,
      oi24hPct: 3,
      w4h: 0.6,
      w24h: 0.4,
      /** Funding (frac) at/above crowdedLong = longs crowded; at/below crowdedShort = shorts crowded. */
      crowdedLong: 0.0005,
      crowdedShort: -0.0003,
      /** Flow score shift against the crowded side (contrarian). */
      crowdPenalty: 0.3,
    },
    phase: {
      /** |bias| below this = range. */
      neutralBias: 25,
      /** A 4H / 1H CHoCH at most this many bars old is "fresh". */
      chochFreshBars4h: 6,
      chochFreshBars1h: 8,
    },
    /** |an_align| ≥ this → an_with / an_against. */
    alignThreshold: 30,
    /** Levels shown as resistance / support need at least this strength (targets.strength scale). */
    levels: { minStrength: 2 },
    /**
     * Confidence points per flag. 0 = measure only. Set from `npm run backtest:analyst`, never by feel.
     * 2026-12-02 notes: an_overextended / an_extended (strong momentum) did BETTER on both coin sets
     * (+0.08…0.09R vs −0.04…−0.10R) — chasing strength worked, "buy the dip" did not. an_with (trade with
     * the whole-chart bias) gave no edge. Not weighted yet: confidence only orders signals, and the gate
     * already removes the main loser group.
     */
    points: {
      with: 0,
      against: 0,
      htfAgainst: 0,
      chochAgainst: 0,
      badLocation: 0,
      goodLocation: 0,
      overextended: 0,
      oiWith: 0,
      oiWeak: 0,
      crowdedWith: 0,
      extended: 0,
    },
    /**
     * Hard filters on ENTRY signals (status rejected_rr, note says which). `strategies` empty = all.
     *   minAlign   reject an_align < minAlign (trade against the whole-chart bias). null = off.
     *              2026-12-02 (13 coins × 180d): NOT supported — counter-bias trades did no worse. Keep off.
     *   h1Against  reject when the 1H structure (BOS/CHoCH state) points against the trade, i.e. the pullback
     *              is still running — wait until 1H has broken back in the trade direction.
     *              2026-12-02, raw engine, real gate run (`npm run backtest:analyst -- --gate h1`):
     *                13 coins × 180d   −112.0R → −23.5R  (halves −110.9 → −63.5 | −1.1 → +40.0), PF 0.92 → 0.98
     *                9 other coins × 170d (out-of-sample)  −10.0R → +16.4R  (−52.1 → −32.4 | +42.1 → +48.8)
     *              Losing trades it removes were worse in BOTH directions (long and short) and both halves.
     *   chochWith4h  reject when a FRESH 4H CHoCH (≤ phase.chochFreshBars4h bars) points in the trade direction —
     *              the new trend has not proven itself yet (no higher low / lower high after the break).
     *              Post-hoc: 462 such trades −97R, negative in all four halves. Real run on top of h1Against:
     *                13 coins −23.5R → +29.0R · 9 other coins +16.4R → +59.9R (every half better).
     *   All three changes of 2026-12-02 together (h1Against + chochWith4h + trend_pullback.adxMin 30 + pre_pump silent):
     *     13 coins × 180d  −112.0R → +86.5R, PF 0.92 → 1.20, win 43% → 48%, halves +34.7 / +51.8
     *     9 other coins    −10.0R → +56.9R, PF 0.99 → 1.22, win 43% → 49%, halves +7.6 / +49.3
     *     ~50% fewer signals. Same time window for both sets → re-check on new data before trusting fully.
     */
    gate: { enabled: true, minAlign: null as number | null, h1Against: true, chochWith4h: true, strategies: [] as string[] },
  },

  // ───────────── Quality gate (2026-12-09) ─────────────
  /**
   * Hard filter on ENTRY signals after the analyst gate (status rejected_rr, note starts with "quality:").
   * Rejected signals are still simulated in the background (shadowNetR) so the filter's cost stays visible.
   *   minConfidence  reject when the final confidence is below this. Skipped when another strategy fires the same
   *                  symbol + direction in the same cycle (confluence is the best grade: B +0.30R, PF 1.74).
   *   noDeepPullback reject trend_pullback when tp_deep (pullback deeper than shape.deepFib of the impulse).
   * 180d × CORE_20, post-hoc on 1712 trades (halves split by date):
   *   confidence <60: −0.08R/trade, negative in both halves · tp_deep: −0.09R, worse in both halves
   *   (also found independently on 2026-12-02: only shallow pullbacks have an edge)
   *   Telegram strategies: +18R PF 1.03 DD 67R → +63R PF 1.26 DD 24R, halves −38/+56 → +6/+57.
   */
  quality: { enabled: true, minConfidence: 60, noDeepPullback: true },

  // ───────────── Dedup / cooldown ─────────────
  cooldown: {
    /** Same symbol + strategy + direction is silenced for this long after a signal. */
    sameSetupHours: 4,
    /** Max messages (ENTRY + WATCH) per rolling hour; highest grade wins. */
    maxPerHour: 10,
  },

  // ───────────── Lifecycle ─────────────
  lifecycle: {
    /** Fraction closed at TP1 (0.5 = 50%); the rest runs to TP2 / trailing stop / breakeven. */
    tp1ClosePct: 0.5,
    /** After TP1 the stop moves to entry + this many R. 0 = exactly the entry (fill) price. */
    beOffsetR: 0,
    /** Trailing stop on the remainder after TP1: best extreme since TP1 ∓ `trailAtrMult` × ATR(15m at signal time). Moves only in the profit direction, never worse than breakeven. */
    trailEnabled: true,
    trailAtrMult: 1.5,
    /** A filled trade still open after this long is closed at market (status "timeout"). */
    maxHoldHours: 48,
    /**
     * Time stop (before TP1 only): still not at +minMfeR after `afterMin` minutes from the fill → close at market
     * (status "timeout"). Aimed at "instant" losers that never move our way. `strategies` empty = all.
     */
    timeStop: { enabled: false, afterMin: 120, minMfeR: 0.5, strategies: [] as string[] },
    /**
     * Early breakeven (before TP1 only): once the trade has been `triggerR` in profit, the stop moves to
     * entry + `lockR` (closes as "be"). Aimed at "gave back" losers (+1R, then the full stop).
     * 2026-12-09 sweep (180d, CORE_20 + 12 OOS coins, quality gate on): HURTS — 0.8R −27R / 1.0R −13R on CORE_20,
     * mixed on OOS. The trailing runner is where the profit comes from; keep off. (Also tested then: tp1ClosePct
     * 0.3/0.7, trailAtrMult 1.0/2.5, maxHold 24h — all within noise or worse; nothing changed.)
     */
    earlyBe: { enabled: false, triggerR: 1, lockR: 0 },
    /** Max open/pending signals updated per run (Binance load). */
    maxUpdatesPerRun: 40,
  },

  // ───────────── Risk manager (sits between anti-late and Telegram/DB) ─────────────
  risk: {
    /**
     * Master switch. false = the risk manager is skipped entirely (signals go out as before).
     * Briefly off on 2026-12-01, back on the same day: its 49 blocked signals ran −23.4R in shadow (27 SL).
     */
    enabled: true,
    /** Default on/off per filter. The website's Risk page overrides these (stored in MongoDB). */
    filters: {
      btcKillSwitch: true,
      extremeVol: true,
      correlation: true,
      exposure: true,
      sector: true,
      lossStreak: true,
      news: true,
    },

    btc: {
      symbol: "BTCUSDT",
      /** Live: 1m candles fetched per run for the kill-switch. Backtest uses 5m. */
      liveInterval: "1m",
      liveCandles: 30,
      /** Window (min) for the sharp-move check: close vs window high (drop) / window low (pump). */
      windowMin: 15,
      /** Drop ≥ this (%) inside the window → block new LONG signals. */
      dropPct: 2.5,
      /** Pump ≥ this (%) inside the window → block new SHORT signals. */
      pumpPct: 2.5,
      /** How long the kill-switch blocks (min) after the LAST detection (re-detection extends it). */
      pauseMin: 60,
      /** Extreme volatility: BTC ATR(atrPeriod, 1H) > atrMult × its SMA(atrAvgPeriod) → only grades in `extremeVolAllowedGrades`. */
      atrPeriod: 14,
      atrAvgPeriod: 50,
      atrMult: 2,
      extremeVolAllowedGrades: ["A"] as string[],
    },

    /**
     * LIVE only: signals created before this moment are invisible to the risk manager (exposure limits, correlation,
     * loss streak). They are still tracked and counted in stats. Set when the risk layer first went live in prod
     * (2026-11-30 deploy): the 21 signals opened earlier without it would otherwise block everything until they time out.
     * null = count everything. The backtest ignores it.
     */
    liveSince: "2026-11-30T02:20:00Z" as string | null,

    exposure: {
      /** Active (pending/open/tp1) ENTRY signals in one direction. */
      maxSameDirection: 4,
      /** Active ENTRY signals in total. */
      maxTotal: 8,
      /** Active ENTRY signals per sector (sectors.json). */
      maxPerSector: 2,
      /** Whether symbols missing from sectors.json ("other") also obey maxPerSector. */
      limitUnknownSector: false,
      /** When a limit is hit, a higher-grade newcomer replaces the weakest NOT-yet-filled active signal. */
      replaceWeaker: true,
    },

    correlation: {
      /** 1H close-to-close returns over this many hours (168 = 7 days). */
      lookbackHours: 168,
      /** Pearson correlation above this counts as "correlated". */
      threshold: 0.85,
      /** Block when correlated with at least this many active same-direction signals. */
      blockAtCount: 2,
      /** Downgrade one grade (A→B, B→C) when correlated with this many (0 = never downgrade). */
      downgradeAtCount: 1,
      /** Fewer overlapping return points than this → correlation treated as unknown (not blocked). */
      minPoints: 100,
    },

    lossStreak: {
      /** This many consecutive SL closes → pause. */
      count: 4,
      /** Pause length (min) counted from the last SL. */
      pauseMin: 120,
    },

    /**
     * Direction brake: ≥ `count` SL closes in ONE direction within `windowMin` → new signals in that direction
     * are blocked until last SL + `pauseMin`. Targets correlated clusters (e.g. 2026-11-30: 33 pullback shorts
     * into a bounce, −23R). Off until a backtest proves it (`npm run backtest:dirbrake`).
     */
    dirStreak: { enabled: false, count: 3, windowMin: 240, pauseMin: 240 },

    news: {
      /** Block new signals from `beforeMin` before to `afterMin` after each event. */
      beforeMin: 30,
      afterMin: 30,
      /** Telegram notice this many minutes before the event (and warning to active signal threads). */
      noticeMin: 60,
      /** Optional calendar feed (ForexFactory-format JSON). Manual events (events.json + website) always apply. */
      feedEnabled: true,
      feedUrl: "https://nfs.faireconomy.media/ff_calendar_thisweek.json",
      feedRefreshHours: 6,
      /** Feed events kept: these countries, "High" impact, title containing one of the keywords (case-insensitive). */
      feedCountries: ["USD"] as string[],
      feedKeywords: ["CPI", "FOMC", "Federal Funds", "Non-Farm", "PPI", "Powell", "Core PCE", "GDP"] as string[],
    },

    /** Blocked signals are simulated in the background (no Telegram) to show what the filter cost or saved. */
    shadow: {
      enabled: true,
      maxUpdatesPerRun: 20,
    },
  },

  // ───────────── Backtest ─────────────
  backtest: {
    days: 180,
    /** Round-trip fee + slippage (%), deducted from every filled trade in R terms. */
    roundTripCostPct: 0.12,
  },
};

export type EngineConfig = typeof ENGINE_CONFIG;
