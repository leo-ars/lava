import { expect, test } from "vitest";
import { telegramReplyText } from "../src/telegram-api.ts";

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
