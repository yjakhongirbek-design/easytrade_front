import mongoose from "mongoose";
import { env } from "../config/env";
import { TelegramTopicRecord } from "../models/TelegramTopic";

const TELEGRAM_API = "https://api.telegram.org";

/**
 * Signal topics inside one Telegram group with Topics (forum) enabled.
 * With TELEGRAM_TOPICS_ENABLED=true every message goes into its topic; the bot creates a missing topic itself
 * (it must be an admin with "Manage topics"). Thread ids are kept in Mongo (`TelegramTopic`) so they survive
 * cold starts; TELEGRAM_TOPIC_<KEY>_ID env values override them.
 */
export type TelegramTopic = "top" | "futures" | "spot" | "results" | "news";

export const TELEGRAM_TOPICS: Record<TelegramTopic, { name: string; color: number; intro: string }> = {
  top: {
    name: "⭐ Top signallar",
    color: 0xffd67e,
    intro: "⭐ <b>Top signallar</b>\nKuniga 1–3 ta eng kuchli signal: grafik, kirish / SL / TP va qisqa \"Nega\". Natija (TP / SL) shu signalga javob bo'lib keladi. Risk: har savdoda kapitalning 1%.",
  },
  futures: {
    name: "📈 Futures",
    color: 0x6fb9f0,
    intro: "📈 <b>Futures signallari</b>\nBinance USDT-M: Signal Engine (asosiy), MTF, Signal Checker, Momentum va risk xabarlari shu yerda.",
  },
  spot: {
    name: "💰 Spot",
    color: 0x8eee98,
    intro: "💰 <b>Spot signallari</b>\nBinance Spot bozoridagi signallar shu yerda (FQ / SMC pipeline'lari spot rejimida).",
  },
  results: {
    name: "✅ Natijalar",
    color: 0xffd67e,
    intro: "✅ <b>Muvaffaqiyatli natijalar</b>\nFutures signallaridan TP urilganlar va foyda bilan yopilganlar shu yerda — har birida asl signalga havola.",
  },
  news: {
    name: "📰 Yangiliklar",
    color: 0xff93b2,
    intro: "📰 <b>Bozor yangiliklari</b>\nMuhim kripto yangiliklari (CoinDesk, Cointelegraph, The Block, Decrypt), Binance listing / delisting va makro voqealar (FED, CPI) oldidan eslatma. Har birida bozor holati va ehtimoliy ta'sir — faqat ma'lumot, signal emas.",
  },
};

/**
 * Where a message goes. Default = TELEGRAM_CHANNEL_ID.
 * `chatId` = another chat, `threadId` = an explicit topic id,
 * `topic` = route into that signal topic of the main group (used only when topics are enabled and no chatId is given).
 */
export interface TelegramTarget {
  chatId?: string | null;
  threadId?: number | null;
  topic?: TelegramTopic | null;
}

interface TelegramResponse<T = { message_id: number }> {
  ok: boolean;
  result?: T;
  description?: string;
}

const chatOf = (t: TelegramTarget = {}) => t.chatId || env.TELEGRAM_CHANNEL_ID;

export function isTelegramConfigured(target: TelegramTarget = {}): boolean {
  return Boolean(env.TELEGRAM_BOT_TOKEN && chatOf(target));
}

async function callApi<T>(method: string, body: Record<string, unknown> | FormData, timeoutMs = 10_000): Promise<T> {
  const isForm = body instanceof FormData;
  const response = await fetch(`${TELEGRAM_API}/bot${env.TELEGRAM_BOT_TOKEN}/${method}`, {
    method: "POST",
    headers: isForm ? undefined : { "Content-Type": "application/json" },
    body: isForm ? body : JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
  });
  const data = (await response.json()) as TelegramResponse<T>;
  if (!data.ok) throw new Error(data.description ?? "Telegram API xatosi");
  return data.result as T;
}

// ───────────── topics ─────────────

const ENV_TOPIC_ID: Record<TelegramTopic, () => number | undefined> = {
  top: () => env.TELEGRAM_TOPIC_TOP_ID,
  futures: () => env.TELEGRAM_TOPIC_FUTURES_ID,
  spot: () => env.TELEGRAM_TOPIC_SPOT_ID,
  results: () => env.TELEGRAM_TOPIC_RESULTS_ID,
  news: () => env.TELEGRAM_TOPIC_NEWS_ID,
};

/** chatId:topic → thread id (null = could not be created; retried after `failedUntil`). */
const topicCache = new Map<string, number>();
const failedUntil = new Map<string, number>();
const RETRY_MS = 10 * 60_000;

const dbUp = () => mongoose.connection.readyState === 1;

/** Creates a forum topic in `chatId` and stores its id. Throws when the group has no topics or the bot lacks rights. */
export async function createTopic(chatId: string, topic: TelegramTopic): Promise<number> {
  const t = TELEGRAM_TOPICS[topic];
  const res = await callApi<{ message_thread_id: number }>("createForumTopic", { chat_id: chatId, name: t.name, icon_color: t.color });
  const threadId = res.message_thread_id;
  topicCache.set(`${chatId}:${topic}`, threadId);
  failedUntil.delete(`${chatId}:${topic}`);
  if (dbUp()) {
    await TelegramTopicRecord.updateOne({ chatId, key: topic }, { $set: { threadId, name: t.name } }, { upsert: true }).catch(() => undefined);
  }
  return threadId;
}

/** Forgets a stored topic (e.g. it was deleted in Telegram). */
async function forgetTopic(chatId: string, topic: TelegramTopic): Promise<void> {
  topicCache.delete(`${chatId}:${topic}`);
  if (dbUp()) await TelegramTopicRecord.deleteOne({ chatId, key: topic }).catch(() => undefined);
}

/**
 * Thread id of `topic` in `chatId`: env override → memory → Mongo → create. null when topics are off
 * or the topic cannot be created (then the message goes to the group's General chat instead of failing).
 */
export async function resolveTopic(chatId: string, topic: TelegramTopic): Promise<number | null> {
  if (!env.TELEGRAM_TOPICS_ENABLED) return null;
  const fromEnv = ENV_TOPIC_ID[topic]();
  if (fromEnv) return fromEnv;
  const key = `${chatId}:${topic}`;
  const hit = topicCache.get(key);
  if (hit) return hit;
  if ((failedUntil.get(key) ?? 0) > Date.now()) return null;
  if (dbUp()) {
    const row = await TelegramTopicRecord.findOne({ chatId, key: topic }).lean().catch(() => null);
    if (row?.threadId) {
      topicCache.set(key, row.threadId);
      return row.threadId;
    }
  }
  try {
    return await createTopic(chatId, topic);
  } catch (error) {
    failedUntil.set(key, Date.now() + RETRY_MS);
    console.error(`Telegram topic "${topic}" yaratilmadi (guruhda Topics yoqilganmi, bot admin va "Manage topics" huquqi bormi?):`, error);
    return null;
  }
}

/** Chat + thread for a send. A topic only applies to the main group (no explicit chatId). */
async function route(target: TelegramTarget): Promise<{ chatId: string; threadId: number | null; topic: TelegramTopic | null }> {
  const chatId = chatOf(target);
  if (!env.TELEGRAM_BOT_TOKEN || !chatId) throw new Error("TELEGRAM_BOT_TOKEN yoki TELEGRAM_CHANNEL_ID sozlanmagan");
  if (target.threadId) return { chatId, threadId: target.threadId, topic: null };
  if (target.topic && !target.chatId) {
    return { chatId, threadId: await resolveTopic(chatId, target.topic), topic: target.topic };
  }
  return { chatId, threadId: null, topic: null };
}

const threadGone = (e: unknown) => e instanceof Error && /thread not found|TOPIC_DELETED|TOPIC_CLOSED/i.test(e.message);

/** Sends once; if the stored topic was deleted in Telegram, forgets it, re-creates it and sends again. */
async function withTopicRetry(target: TelegramTarget, send: (chatId: string, threadId: number | null) => Promise<number>): Promise<number> {
  const r = await route(target);
  try {
    return await send(r.chatId, r.threadId);
  } catch (error) {
    if (!r.topic || !r.threadId || !threadGone(error)) throw error;
    await forgetTopic(r.chatId, r.topic);
    const again = await resolveTopic(r.chatId, r.topic);
    return send(r.chatId, again);
  }
}

// ───────────── sending ─────────────

export async function sendTelegramMessage(text: string, options: { replyTo?: number | null } & TelegramTarget = {}): Promise<number> {
  return withTopicRetry(options, async (chatId, threadId) => {
    const body: Record<string, unknown> = {
      chat_id: chatId,
      text,
      parse_mode: "HTML",
      link_preview_options: { is_disabled: true },
    };
    if (threadId) body.message_thread_id = threadId;
    if (options.replyTo) body.reply_parameters = { message_id: options.replyTo, allow_sending_without_reply: true };
    const res = await callApi<{ message_id: number }>("sendMessage", body);
    return res?.message_id ?? 0;
  });
}

/** Rasm + caption (HTML, ≤1024 belgi). message_id qaytaradi. */
export async function sendTelegramPhoto(photo: Buffer, caption: string, options: { replyTo?: number | null } & TelegramTarget = {}): Promise<number> {
  return withTopicRetry(options, async (chatId, threadId) => {
    const form = new FormData();
    form.append("chat_id", chatId);
    if (threadId) form.append("message_thread_id", String(threadId));
    form.append("caption", caption);
    form.append("parse_mode", "HTML");
    form.append("photo", new Blob([new Uint8Array(photo)], { type: "image/png" }), "chart.png");
    if (options.replyTo) form.append("reply_parameters", JSON.stringify({ message_id: options.replyTo, allow_sending_without_reply: true }));
    const res = await callApi<{ message_id: number }>("sendPhoto", form, 20_000);
    return res?.message_id ?? 0;
  });
}

/**
 * One-time setup (POST /api/telegram/topics): makes sure every topic exists in the main group
 * (creates the missing ones) and posts a short intro into each. Returns what it did per topic.
 */
export async function setupTelegramTopics(opts: { intro?: boolean } = {}): Promise<Record<TelegramTopic, { threadId: number | null; created: boolean; error: string | null }>> {
  const chatId = env.TELEGRAM_CHANNEL_ID;
  if (!env.TELEGRAM_BOT_TOKEN || !chatId) throw new Error("TELEGRAM_BOT_TOKEN yoki TELEGRAM_CHANNEL_ID sozlanmagan");
  const out = {} as Record<TelegramTopic, { threadId: number | null; created: boolean; error: string | null }>;
  for (const topic of Object.keys(TELEGRAM_TOPICS) as TelegramTopic[]) {
    try {
      const known = ENV_TOPIC_ID[topic]() ?? topicCache.get(`${chatId}:${topic}`) ??
        (dbUp() ? (await TelegramTopicRecord.findOne({ chatId, key: topic }).lean())?.threadId : undefined) ?? null;
      const threadId = known ?? (await createTopic(chatId, topic));
      out[topic] = { threadId, created: known === null, error: null };
      if (opts.intro !== false && known === null) {
        await callApi("sendMessage", { chat_id: chatId, message_thread_id: threadId, text: TELEGRAM_TOPICS[topic].intro, parse_mode: "HTML" });
      }
    } catch (error) {
      out[topic] = { threadId: null, created: false, error: error instanceof Error ? error.message : String(error) };
    }
  }
  return out;
}

/** Link to a message in a supergroup (-100…) or a public "@channel"; null when it cannot be built. */
export function messageLink(chatId: string | null | undefined, messageId: number | null | undefined): string | null {
  if (!chatId || !messageId) return null;
  if (chatId.startsWith("@")) return `https://t.me/${chatId.slice(1)}/${messageId}`;
  if (chatId.startsWith("-100")) return `https://t.me/c/${chatId.slice(4)}/${messageId}`;
  return null;
}

/** Chat a target resolves to. */
export const targetChatId = (t: TelegramTarget = {}): string | undefined => chatOf(t);

/**
 * A success (TP hit / profitable close) copied into the "✅ Natijalar" topic of the main group.
 * Only when topics are on — otherwise the reply under the signal is the only message. Never throws.
 */
export async function sendResultPost(text: string): Promise<void> {
  if (!env.TELEGRAM_TOPICS_ENABLED || !isTelegramConfigured()) return;
  await sendTelegramMessage(text, { topic: "results" }).catch((e: unknown) => console.error("results topic:", e));
}

/** Binance market → signal topic. */
export const marketTopic = (market: string | null | undefined): TelegramTopic => (market === "spot" ? "spot" : "futures");
