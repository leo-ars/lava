import { expect, test } from "vitest";
import { keyboard } from "../src/buttons.ts";
import {
  previewButtons,
  quietRequest,
  startActions,
  welcome,
} from "../src/telegram-guide.ts";

test("onboarding explains attachment retention and keeps the Mini App opt-in", () => {
  for (const french of [true, false]) {
    expect(welcome(french)).toMatch(/30 (?:jours|days)/u);
    expect(
      JSON.stringify(keyboard(startActions(french), crypto.randomUUID())),
    ).not.toContain("web_app");
  }
});

test("quiet preferences only accept whole hours, including midnight", () => {
  expect(quietRequest("/quiet 00-09")).toEqual({ start: "0", end: "9" });
  expect(quietRequest("Mode silencieux de 22h à 8h")).toEqual({
    start: "22",
    end: "8",
  });
  expect(quietRequest("quiet hours from 23:00 to 6:00")).toEqual({
    start: "23",
    end: "6",
  });
  expect(quietRequest("quiet hours 24-7")).toBeUndefined();
  expect(quietRequest("quoted /quiet off")).toBeUndefined();
  expect(quietRequest("/quiet off")).toEqual({ start: "", end: "" });
});

test("batch cancellation keeps internal approval token off Telegram", () => {
  const token = crypto.randomUUID();
  const review = previewButtons(
    "Je confirme l’annulation\n/lava-confirm-day " + token,
  );
  expect(review?.text).toBe("Je confirme l’annulation");
  expect(review?.actions.flat().map((b) => b.command)).toEqual([
    "/lava-confirm-day " + token,
    "/lava-keep-day " + token,
  ]);
  expect(
    JSON.stringify(keyboard(review?.actions ?? [], crypto.randomUUID())),
  ).not.toContain(token);
  expect(previewButtons("Scheduled")).toBeUndefined();
});
