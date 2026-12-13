/** "✅ Natijalar" topic: which events are posted and what the post says. Pure formatters, no network. */
import { isSuccessEvent } from "../signal-engine/telegram-format";
import { messageLink } from "../services/telegram.service";

jest.mock("mongoose", () => ({ __esModule: true, default: { connection: { readyState: 0 } } }));
jest.mock("../models/TelegramTopic", () => ({ TelegramTopicRecord: {} }));

describe("results topic", () => {
  it("engine: TP hits always, other closes only in profit, losses never", () => {
    expect(isSuccessEvent("tp1", null)).toBe(true);
    expect(isSuccessEvent("tp2", 2.5)).toBe(true);
    expect(isSuccessEvent("trail", 1.2)).toBe(true);
    expect(isSuccessEvent("be", 0.4)).toBe(true);
    expect(isSuccessEvent("be", 0)).toBe(false);
    expect(isSuccessEvent("timeout", -0.3)).toBe(false);
    expect(isSuccessEvent("sl", -1)).toBe(false);
    expect(isSuccessEvent("filled", null)).toBe(false);
  });

  it("message links: supergroup and public channel, nothing for a private chat", () => {
    expect(messageLink("@mychan", 7)).toBe("https://t.me/mychan/7");
    expect(messageLink("12345", 7)).toBeNull();
    expect(messageLink("-1005912345678", null)).toBeNull();
  });
});

