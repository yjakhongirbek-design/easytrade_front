import type { NextRequest } from "next/server";
import { ensureDatabaseConnected } from "@/lib/server/config/db";
import { env } from "@/lib/server/config/env";
import { authorizeCronOrUser } from "@/lib/server/http/cron-auth";
import { handleRouteError } from "@/lib/server/http/errors";
import { setupTelegramTopics } from "@/lib/server/services/telegram.service";
import { AppError } from "@/lib/server/utils/AppError";

/**
 * POST /api/telegram/topics — one-time setup of the signal topics (📈 Futures, 💰 Spot) in the
 * TELEGRAM_CHANNEL_ID group. Creates the missing ones, posts a short intro into each new topic and stores
 * the ids in Mongo. Safe to call again (existing topics are kept). `Authorization: Bearer <CRON_SECRET or JWT>`.
 */
export const dynamic = "force-dynamic";

export async function POST(request: NextRequest): Promise<Response> {
  try {
    authorizeCronOrUser(request);
    if (!env.TELEGRAM_TOPICS_ENABLED) throw new AppError("TELEGRAM_TOPICS_ENABLED=true qo'ying va qayta deploy qiling", 400);
    if (!(await ensureDatabaseConnected())) throw new AppError("Ma'lumotlar bazasi ulanmagan", 503);
    return Response.json({ chatId: env.TELEGRAM_CHANNEL_ID, topics: await setupTelegramTopics() });
  } catch (error) {
    return handleRouteError(error);
  }
}
