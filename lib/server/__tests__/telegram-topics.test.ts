/**
 * Telegram routing into forum topics. fetch is mocked; no network, no Mongo (readyState 0 → memory only).
 */
jest.mock("mongoose", () => ({ __esModule: true, default: { connection: { readyState: 0 } } }));
jest.mock("../models/TelegramTopic", () => ({ TelegramTopicRecord: {} }));

type Call = { method: string; body: Record<string, unknown> };

function load(envOver: Record<string, string>) {
  const calls: Call[] = [];
  let nextThread = 100;
  let failThread: number | null = null;
  const fetchMock = jest.fn(async (url: string, init: { body: unknown }) => {
    const method = url.split("/").pop()!;
    const body: Record<string, unknown> =
      init.body instanceof FormData ? Object.fromEntries([...init.body.entries()].map(([k, v]) => [k, typeof v === "string" ? v : "<file>"])) : JSON.parse(String(init.body));
    calls.push({ method, body });
    if (method === "createForumTopic") return { json: async () => ({ ok: true, result: { message_thread_id: nextThread++ } }) };
    if (failThread !== null && Number(body.message_thread_id) === failThread) {
      failThread = null;
      return { json: async () => ({ ok: false, description: "Bad Request: message thread not found" }) };
    }
    return { json: async () => ({ ok: true, result: { message_id: 1 } }) };
  });
  const saved = { ...process.env };
  Object.assign(process.env, { TELEGRAM_BOT_TOKEN: "t", TELEGRAM_CHANNEL_ID: "-100500", ...envOver });
  let mod!: typeof import("../services/telegram.service");
  jest.isolateModules(() => {
    mod = require("../services/telegram.service");
  });
  process.env = saved;
  global.fetch = fetchMock as unknown as typeof fetch;
  return { mod, calls, failNext: (t: number) => (failThread = t) };
}

describe("telegram topics", () => {
  it("topics off: everything goes to the main chat without a thread (old behaviour)", async () => {
    const { mod, calls } = load({ TELEGRAM_TOPICS_ENABLED: "false" });
    await mod.sendTelegramMessage("hi", { topic: "futures" });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.body.chat_id).toBe("-100500");
    expect(calls[0]!.body.message_thread_id).toBeUndefined();
  });

  it("topics on: creates each topic once and routes futures / spot / news into their own threads", async () => {
    const { mod, calls } = load({ TELEGRAM_TOPICS_ENABLED: "true" });
    await mod.sendTelegramMessage("f1", { topic: "futures" });
    await mod.sendTelegramMessage("f2", { topic: "futures", replyTo: 7 });
    await mod.sendTelegramMessage("d1", { topic: "news" });
    await mod.sendTelegramPhoto(Buffer.from([1]), "s1", { topic: mod.marketTopic("spot") });
    const creates = calls.filter((c) => c.method === "createForumTopic");
    expect(creates.map((c) => c.body.name)).toEqual(["📈 Futures", "📰 Yangiliklar", "💰 Spot"]);
    const sends = calls.filter((c) => c.method !== "createForumTopic");
    expect(sends.map((c) => Number(c.body.message_thread_id))).toEqual([100, 100, 101, 102]);
    expect(sends[1]!.body.reply_parameters).toEqual({ message_id: 7, allow_sending_without_reply: true });
  });

  it("an env topic id wins; a separate chat ignores the topic", async () => {
    const { mod, calls } = load({ TELEGRAM_TOPICS_ENABLED: "true", TELEGRAM_TOPIC_FUTURES_ID: "55" });
    await mod.sendTelegramMessage("f", { topic: "futures" });
    await mod.sendTelegramMessage("d", { topic: "news", chatId: "-100999" });
    expect(calls.map((c) => c.method)).toEqual(["sendMessage", "sendMessage"]);
    expect(calls[0]!.body.message_thread_id).toBe(55);
    expect(calls[1]!.body).toMatchObject({ chat_id: "-100999" });
    expect(calls[1]!.body.message_thread_id).toBeUndefined();
  });

  it("re-creates a topic that was deleted in Telegram and resends", async () => {
    const { mod, calls, failNext } = load({ TELEGRAM_TOPICS_ENABLED: "true" });
    await mod.sendTelegramMessage("a", { topic: "news" });
    failNext(100);
    await mod.sendTelegramMessage("b", { topic: "news" });
    expect(calls.map((c) => c.method)).toEqual(["createForumTopic", "sendMessage", "sendMessage", "createForumTopic", "sendMessage"]);
    expect(calls.at(-1)!.body.message_thread_id).toBe(101);
  });

  it("a group without topics falls back to the General chat instead of losing the signal", async () => {
    const { mod, calls } = load({ TELEGRAM_TOPICS_ENABLED: "true" });
    (global.fetch as jest.Mock).mockImplementationOnce(async () => ({ json: async () => ({ ok: false, description: "Bad Request: the chat is not a forum" }) }));
    const err = jest.spyOn(console, "error").mockImplementation(() => undefined);
    await mod.sendTelegramMessage("x", { topic: "futures" });
    err.mockRestore();
    const sent = (global.fetch as jest.Mock).mock.calls.at(-1)!;
    expect(String(sent[0])).toMatch(/sendMessage$/);
    expect(JSON.parse(String(sent[1].body)).message_thread_id).toBeUndefined();
    expect(calls).toHaveLength(1); // only the successful send was recorded by the base mock
  });

  it("setup creates every topic and posts an intro into each new one", async () => {
    const { mod, calls } = load({ TELEGRAM_TOPICS_ENABLED: "true" });
    const r = await mod.setupTelegramTopics();
    expect(Object.values(r).map((t) => t.created)).toEqual([true, true, true, true, true]);
    expect(calls.filter((c) => c.method === "sendMessage").map((c) => c.body.message_thread_id)).toEqual([100, 101, 102, 103, 104]);
  });
});
