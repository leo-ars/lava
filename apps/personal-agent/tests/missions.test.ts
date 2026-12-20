import { expect, test, vi } from "vitest";
import { initializeAlarms } from "../src/alarms.ts";
import {
  briefing,
  isQuiet,
  searchChanges,
  pageChanges,
} from "../src/mission-observations.ts";
import { fireMission } from "../src/mission-runner.ts";
import {
  editRoutine,
  initRoutines,
  nextRun,
  routines,
  safeQuery,
  storeRoutine,
  validRoutine,
  type Routine,
} from "../src/routines.ts";
import { openSqlite } from "./support/sqlite.ts";

const now = Date.parse("2026-03-30T06:00:00Z");
const base: Routine = {
  id: crypto.randomUUID(),
  text: "Suivi",
  frequency: "daily",
  zone: "Europe/Paris",
  hour: 8,
  minute: 0,
  next: now,
  history: [],
  paused: false,
};

test("monthly reminders skip months missing the requested day", () => {
  expect(
    nextRun(
      { ...base, frequency: "monthly", day: 31 },
      Date.parse("2026-01-31T12:00Z"),
    ),
  ).toBe(Date.parse("2026-03-31T06:00Z"));
  expect(validRoutine({ ...base, frequency: "monthly" })).toBe(false);
});

test("limits searches to user-supplied public terms and checks incompatible options", () => {
  expect(safeQuery("Check Paris Tokyo flights", "Flights Paris Tokyo")).toBe(
    true,
  );
  expect(safeQuery("Tokyo flights", "Flights Paris Tokyo")).toBe(false);
  expect(safeQuery("Paris me@example.com", "me@example.com")).toBe(false);
  expect(safeQuery("password mystery", "mystery")).toBe(false);
  expect(validRoutine({ ...base, query: "Tokyo", briefing: true })).toBe(false);
  expect(validRoutine({ ...base, url: "https://site.test/?ticket=123" })).toBe(
    false,
  );
  expect(
    validRoutine({ ...base, query: "Tokyo", match: "Paris", below: 15 }),
  ).toBe(false);
});

test("search alerts cite new qualifying offers, ignore reshuffles and avoid persisting snippets", () => {
  const mission = { ...base, query: "Paris Tokyo", below: 650 };
  const items = [
    {
      url: "https://example.com/1?utm_id=10",
      title: "Paris Tokyo",
      snippet: "620 €",
    },
    { url: "https://example.com/2", title: "Via Rome", snippet: "700 €" },
    {
      url: "https://example.com/3",
      title: "More options",
      snippet: "410 € to 810 €",
    },
  ];
  const first = searchChanges(mission, items);
  expect(first.details).toContain("https://example.com/1");
  expect(first.details).not.toContain("utm_");
  expect(first.details).not.toContain("Rome");
  expect(first.details).not.toContain("More options");
  expect(JSON.stringify(first.state)).not.toContain("620 €");
  const saved = { ...mission, ...first.state };
  const again = items.toReversed().map((i) => ({
    title: i.title,
    snippet: i.snippet,
    url: i.url.replace("utm_id=10", "utm_id=20"),
  }));
  expect(searchChanges(saved, again).notify).toBe(false);
  expect(searchChanges({ ...saved, digest: true }, again).notify).toBe(true);
  expect(
    searchChanges(saved, [{ url: "https://example.com/4", title: "New 610 €" }])
      .notify,
  ).toBe(true);
});

test("page changes summarize only new passages and suppress tracking or order churn", () => {
  const first = pageChanges(base, "Hello world\n[Jobs](https://site.test/1)");
  const monitor = { ...base, ...first.state };
  expect(pageChanges(monitor, "Jobs\nHello world").notify).toBe(false);
  expect(
    pageChanges(monitor, "Hello world\n[Jobs](https://site.test/2)").notify,
  ).toBe(false);
  const updated = pageChanges(monitor, "Hello world\nNew vacancy");
  expect(updated.notify).toBe(true);
  expect(updated.details).toContain("New vacancy");
  expect(updated.details).not.toContain("Hello world");
  expect(pageChanges({ ...base, below: 20 }, "25 €").notify).toBe(false);
});

test("opt-in proactive check-ins suggest stale todos and interview prep without repeated daily nudges", () => {
  const mission = { ...base, proactive: true };
  const alarms = {
    upcoming: [
      {
        id: "a",
        text: "Interview",
        dueAt: now + 86400000,
        kind: "reminder" as const,
      },
    ],
    recent: [],
  };
  const todos = [
    {
      id: "b",
      text: "Call bank",
      updatedAt: now - 86400000,
      status: "pending" as const,
    },
  ];
  const response = briefing(mission, alarms, todos, now);
  expect(response.details).toContain("Interview");
  expect(response.details).toContain("Call bank");
  expect(
    briefing({ ...mission, ...response.state }, alarms, todos, now + 60000)
      .notify,
  ).toBe(false);
  expect(briefing(mission, { upcoming: [], recent: [] }, [], now).notify).toBe(
    false,
  );
  expect(isQuiet({ quiet: "on" }, base.zone, now)).toBe(false);
  expect(isQuiet({ quiet: "on" }, base.zone, now - 60000)).toBe(true);
});

function dbFor(r: Routine) {
  const sql = openSqlite();
  initializeAlarms(sql);
  initRoutines(sql);
  storeRoutine(sql, r);
  return sql;
}

test("changing a filter preserves history, clears old alerts, and keeps the original schedule on failure", async () => {
  const sql = dbFor({
    ...base,
    url: "https://example.com",
    below: 200,
    triggered: true,
    history: [{ at: 0, result: "99 €" }],
  });
  const scheduler = {
    schedule: vi
      .fn<Parameters<typeof editRoutine>[1]["schedule"]>()
      .mockResolvedValue(undefined),
  };
  expect(
    (await editRoutine(sql, scheduler, base.id, { match: "jobs" })).status,
  ).toBe("updated");
  const current = routines(sql)[0];
  expect(current?.below).toBeUndefined();
  expect(current?.triggered).toBeUndefined();
  expect(current?.history).toHaveLength(1);
  scheduler.schedule.mockRejectedValueOnce(new Error("unavailable"));
  expect(
    (await editRoutine(sql, scheduler, base.id, { hour: 12 })).status,
  ).toBe("unavailable");
  expect(routines(sql)[0]).toEqual(current);
});

test("rearms a search before I/O, retries one transient failure and ignores old wakeups", async () => {
  const clock = vi.spyOn(Date, "now").mockReturnValue(now);
  const sql = dbFor({ ...base, query: "Tokyo flights", next: Date.now() });
  const schedule = vi.fn<Parameters<typeof fireMission>[2]>(async () => {});
  const notify = vi.fn<Parameters<typeof fireMission>[6]>(async () => {});
  const run = vi
    .fn<Parameters<typeof fireMission>[7]>()
    .mockRejectedValue(new Error("transient"));
  const fire = (next: number) =>
    fireMission(
      sql,
      { id: base.id, next },
      schedule,
      () => false,
      () => Promise.resolve({ recent: [], upcoming: [] }),
      () => [],
      notify,
      run,
    );
  const start = Number(routines(sql)[0]?.next);
  await fire(start);
  const retry = Number(routines(sql)[0]?.next);
  expect(schedule).toHaveBeenCalledTimes(2);
  expect(retry).toBeGreaterThan(start);
  expect(notify).not.toHaveBeenCalled();
  clock.mockReturnValue(retry);
  await fire(retry);
  await fire(start);
  expect(schedule).toHaveBeenCalledTimes(2);
  expect(run).toHaveBeenCalledTimes(2);
  expect(notify).toHaveBeenCalledTimes(1);
  expect(routines(sql)[0]?.next).toBeGreaterThan(retry);
  clock.mockRestore();
});

test("custom quiet periods follow account time across midnight and during the day", () => {
  const prefs = { quiet: "on", quietStart: "8", quietEnd: "12" };
  expect(isQuiet(prefs, base.zone, now)).toBe(true);
  expect(isQuiet(prefs, base.zone, now + 4 * 3600000)).toBe(false);
  expect(isQuiet({ ...prefs, quietStart: "20" }, base.zone, now)).toBe(true);
  expect(isQuiet({ ...prefs, quiet: "off" }, base.zone, now)).toBe(false);
});

test("a concurrent stop wins over a schedule edit", async () => {
  const sql = dbFor(base);
  const scheduler = {
    schedule: () => {
      sql.exec("DELETE FROM lava_routines");
      return Promise.resolve();
    },
  };
  expect(
    (await editRoutine(sql, scheduler, base.id, { hour: 12 })).status,
  ).toBe("missing");
  expect(routines(sql)).toEqual([]);
});

test("page price crossing shows the prior price and ignores ambiguous amounts", () => {
  const mission = {
    ...base,
    below: 600,
    history: [{ at: 0, result: "780 €" }],
  };
  const crossing = pageChanges(mission, "EUR 590");
  expect(crossing.notify).toBe(true);
  expect(crossing.details).toContain("780 €");
  expect(pageChanges(mission, "EUR 1,990").result).toBe(
    "Prix ambigu ou introuvable",
  );
});

test("canceling while a search is in flight suppresses the result and leaves no state", async () => {
  const sql = dbFor({ ...base, query: "Tokyo" });
  const notify = vi.fn<Parameters<typeof fireMission>[6]>();
  await fireMission(
    sql,
    base,
    () => Promise.resolve(),
    () => false,
    () => Promise.resolve({ recent: [], upcoming: [] }),
    () => [],
    notify,
    () => {
      sql.exec("DELETE FROM lava_routines");
      return Promise.resolve({
        status: "searched",
        results: [
          { url: "https://site.test", title: "New result", snippet: "Tokyo" },
        ],
      });
    },
  );
  expect(notify).not.toHaveBeenCalled();
  expect(routines(sql)).toEqual([]);
});
