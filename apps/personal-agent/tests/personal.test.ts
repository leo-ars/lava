import { createHmac } from "node:crypto";
import { expect, test } from "vitest";
import {
  callbackUpdate,
  keyboard,
  reviewActions,
  resolveButton,
} from "../src/buttons.ts";
import { telegramUser, panelAction } from "../src/panel.ts";
import {
  impliedReminder,
  preference,
  nextRun,
  observePage,
  safeFact,
  type Routine,
} from "../src/routines.ts";
const r: Routine = {
  id: crypto.randomUUID(),
  frequency: "daily",
  text: "Suivi",
  next: 0,
  paused: false,
  hour: 9,
  minute: 0,
  zone: "Europe/Paris",
  history: [],
};
test.each([
  ["2026-03-28T13:00Z", "2026-03-29T07:00Z"],
  ["2026-10-24T11:00Z", "2026-10-25T08:00Z"],
])("daily routines preserve local wall clock from %s", (from, to) => {
  expect(nextRun(r, Date.parse(from))).toBe(Date.parse(to));
});
test("skips weekends and supports weekdays and weekly", () => {
  const friday = Date.parse("2026-12-18T10:00Z");
  expect(nextRun({ ...r, frequency: "weekdays" }, friday)).toBe(
    Date.parse("2026-12-21T08:00Z"),
  );
  expect(nextRun({ ...r, frequency: "weekly", weekday: 5 }, friday)).toBe(
    Date.parse("2026-12-25T08:00Z"),
  );
});
test("only notifies on threshold crossings and rejects ambiguous prices", () => {
  const t = { ...r, below: 100 };
  expect(observePage(t, "99,50 €").notify).toBe(true);
  expect(observePage({ ...t, triggered: true }, "98 €").notify).toBe(false);
  expect(observePage(t, "100 €").notify).toBe(false);
  expect(observePage(t, "45 € ou 120 €").notify).toBe(false);
  expect(observePage(t, "$85").notify).toBe(false);
});
test("compares public pages against a baseline", () => {
  const first = observePage(r, "Hello   world");
  expect(first.notify).toBe(false);
  const saved = { ...r, last: first.last ?? "" };
  expect(observePage(saved, "Hello world").notify).toBe(false);
  expect(observePage(saved, "Hello Paris").notify).toBe(true);
  expect(observePage({ ...r, match: "Disponible" }, "DISPONIBLE").notify).toBe(
    true,
  );
});
test("rejects invented or sensitive automatic memories", () => {
  expect(safeFact("Je préfère le train", "Je préfère le train")).toBe(true);
  expect(safeFact("Je préfère le train", "Je préfère le bus")).toBe(false);
  expect(safeFact("mot de passe azerty", "mot de passe azerty")).toBe(false);
  expect(safeFact("Ne retiens pas ma ville", "ma ville")).toBe(false);
});
test("scopes Telegram actions to message, sender and link", () => {
  const actions = reviewActions("browser", r.id),
    token = crypto.randomUUID();
  const receipt = { actions, expires: 1000, messageId: 8, version: "owner" };
  const kb = keyboard(actions, token);
  expect(kb.inline_keyboard.flat()).toHaveLength(3);
  expect(JSON.stringify(kb)).not.toContain("web_app");
  expect(
    keyboard([], token, "https://example.com").inline_keyboard.flat(),
  ).toEqual([
    {
      text: "🔥 Mon espace",
      web_app: { url: "https://example.com/browser-control?panel=1" },
    },
  ]);
  expect(JSON.stringify(kb)).not.toContain(r.id);
  expect(resolveButton(receipt, 0, 8, "owner", 1)).toBe(
    "/confirm-browser " + r.id,
  );
  expect(resolveButton(receipt, 0, 9, "owner", 1)).toBeUndefined();
  expect(resolveButton(receipt, 0, 8, "other", 1)).toBeUndefined();
  expect(resolveButton(receipt, 0, 8, "owner", 1000)).toBeUndefined();
  expect(resolveButton(undefined, 0, 8, "owner", 1)).toBeUndefined();
  const click = {
    update_id: 3,
    callback_query: {
      id: "abc",
      data: "lava:0:" + token,
      from: { id: 4, is_bot: false },
      message: { message_id: 8, chat: { type: "private", id: 4 } },
    },
  };
  expect(callbackUpdate.safeParse(click).success).toBe(true);
  click.callback_query.from.id = 5;
  expect(callbackUpdate.safeParse(click).success).toBe(false);
});
test("checks Telegram init data signature and expiry", () => {
  const token = "12345:example";
  const raw = new URLSearchParams({
    auth_date: "1000",
    user: JSON.stringify({ id: 42 }),
  });
  const key = createHmac("sha256", "WebAppData").update(token).digest();
  raw.set(
    "hash",
    createHmac("sha256", key)
      .update('auth_date=1000\nuser={"id":42}')
      .digest("hex"),
  );
  expect(telegramUser(raw.toString(), token, 1000000)).toBe(42);
  expect(telegramUser(raw.toString(), token, 2000000)).toBeNull();
  raw.set("user", '{"id":43}');
  expect(telegramUser(raw.toString(), token, 1000000)).toBeNull();
  expect(panelAction.safeParse({ op: "zone", value: "invalid" }).success).toBe(
    false,
  );
  expect(
    panelAction.safeParse({ op: "vault", id: r.id, value: "password" }).success,
  ).toBe(false);
});
test("combines a personal preference and an implied reminder in French", () => {
  const text =
    "Je préfère les trains directs. Il faut que je pense à appeler mon dentiste demain à 9 heures.";
  expect(preference(text)?.quote).toBe("Je préfère les trains directs");
  const now = Date.parse("2026-03-28T07:30:00Z");
  const item = impliedReminder(text, "Europe/Paris", now);
  expect(item?.dueAt).toBe(Date.parse("2026-03-29T07:00Z"));
  expect(item?.text).toBe("appeler mon dentiste");
  expect(
    impliedReminder("Je dois aller au marché demain ?", "Europe/Paris", now),
  ).toBeNull();
  expect(
    impliedReminder("Je dois appeler demain matin", "Europe/Paris", now)?.dueAt,
  ).toBe(item?.dueAt);
});
test("does not mistake an unavailable product or a thousands separator for a match", () => {
  expect(
    observePage({ ...r, match: "disponible" }, "Indisponible").notify,
  ).toBe(false);
  expect(observePage({ ...r, below: 100 }, "1 025 €").notify).toBe(false);
});
