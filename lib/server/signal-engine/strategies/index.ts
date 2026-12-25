import type { StrategyName } from "../config";
import type { Strategy } from "../types";
import { breakoutRetest } from "./breakout-retest";
import { fundingSqueeze } from "./funding-squeeze";
import { ictOrderBlock } from "./ict-order-block";
import { liquiditySweep } from "./liquidity-sweep";
import { momentumContinuation } from "./momentum-continuation";
import { prePump } from "./pre-pump";
import { relativeStrength } from "./relative-strength";
import { sessionBreakout } from "./session-breakout";
import { trendPullback } from "./trend-pullback";
import { vobReversal } from "./vob-reversal";

/** Registry: add a module here and to `config.routing` to plug a new strategy in. */
export const STRATEGIES: Record<StrategyName, Strategy> = {
  trend_pullback: trendPullback,
  pre_pump: prePump,
  funding_squeeze: fundingSqueeze,
  liquidity_sweep: liquiditySweep,
  breakout_retest: breakoutRetest,
  session_breakout: sessionBreakout,
  relative_strength: relativeStrength,
  momentum_continuation: momentumContinuation,
  ict_order_block: ictOrderBlock,
  vob_reversal: vobReversal,
};
