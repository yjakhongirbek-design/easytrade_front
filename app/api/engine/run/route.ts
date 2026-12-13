import type { NextRequest } from "next/server";
import { ensureDatabaseConnected } from "@/lib/server/config/db";
import { env } from "@/lib/server/config/env";
import { authorizeCronOrUser } from "@/lib/server/http/cron-auth";
import { handleRouteError } from "@/lib/server/http/errors";
import { newsDue, runNewsCycle } from "@/lib/server/news/runner";
import { runEngineCycle } from "@/lib/server/signal-engine/runner";
import { runTopCycle } from "@/lib/server/services/top.service";
import { AppError } from "@/lib/server/utils/AppError";

/** Signal engine v2 — cron-job.org calls this every 1–5 minutes (old pipelines stay on /api/signals/run). */
export const maxDuration = 120;
export const dynamic = "force-dynamic";

async function handle(request: NextRequest): Promise<Response> {
  try {
    authorizeCronOrUser(request);
    if (!env.ENGINE_SIGNALS_ENABLED) return Response.json({ skipped: "ENGINE_SIGNALS_ENABLED=false" });
    if (!(await ensureDatabaseConnected())) {
      throw new AppError("Ma'lumotlar bazasi ulanmagan", 503);
    }
    const engine = await runEngineCycle();
    // News piggybacks on this cron (once per 5-min slot); a news failure never fails the engine run.
    const news = (await newsDue())
      ? await runNewsCycle().catch((e: unknown) => ({ error: e instanceof Error ? e.message : String(e) }))
      : undefined;
    // Top curator also runs after each full engine scan (every 15 min): /api/signals/run is only every 30 min,
    // so fresh engine signals would otherwise age past Top's 30-min freshness window. Unique index stops doubles.
    const topErrors: string[] = [];
    const top =
      engine.mode === "scan"
        ? await runTopCycle(topErrors)
            .then((r) => ({ ...r, errors: topErrors }))
            .catch((e: unknown) => ({ error: e instanceof Error ? e.message : String(e) }))
        : undefined;
    return Response.json({ ...engine, ...(news ? { news } : {}), ...(top ? { top } : {}) });
  } catch (error) {
    return handleRouteError(error);
  }
}

export const GET = handle;
export const POST = handle;
