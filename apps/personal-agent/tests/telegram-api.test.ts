import { expect, test } from "vitest";
import { telegramReplyText, telegramUpdate } from "../src/telegram-api.ts";

test("removes Markdown bold markers from assistant prose", () => {
  expect(
    telegramReplyText("🔥 **Ready for review**\n• ***Table for two***"),
  ).toBe("🔥 Ready for review\n• Table for two");
});

test("keeps literal asterisks in code and plain text", () => {
  const text =
    "Use `**literal**`, calculate 2 ** 3, or copy:\n```\n**exact**\n```";
  expect(telegramReplyText(text)).toBe(text);
});

test("a private Telegram reply keeps only the quoted ID", () => {
  const input = {
    update_id: 2,
    message: {
      chat: { id: 12, type: "private" },
      from: { id: 12, is_bot: false },
      text: "Alors ?",
      date: 1,
      reply_to_message: { message_id: 42, text: "private", from: { id: 13 } },
    },
  };
  expect(telegramUpdate.parse(input).message.reply_to_message).toEqual({
    message_id: 42,
  });
});
