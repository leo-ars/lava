import { afterEach, expect, test, vi } from "vitest";
import {
  initializeAlarms,
  pendingAlarms,
  scheduleAlarm,
  type AlarmScheduler,
} from "../src/alarms.ts";
import {
  editRoutine,
  initRoutines,
  nextRun,
  routineInput,
  routines,
  storeRoutine,
} from "../src/routines.ts";
import { reviewWork, skipOccurrence } from "../src/work-edits.ts";
import { rememberFocus } from "../src/work-focus.ts";
import { initializeTodos } from "../src/worklist.ts";
import { openSqlite } from "./support/sqlite.ts";

const zone = "Europe/Paris";
const now = Date.parse("2026-03-28T07:00Z");
const tomorrow = Date.parse("2026-03-29T07:00Z");
afterEach(() => {
  vi.restoreAllMocks();
});

function setup() {
  vi.spyOn(Date, "now").mockReturnValue(now);
  const sql = openSqlite();
  initializeAlarms(sql);
  initializeTodos(sql);
  initRoutines(sql);
  const pending = new Map<
    string,
    { id: string; callback: string; payload: unknown }
  >();
  const scheduler: AlarmScheduler &
    Pick<Parameters<typeof reviewWork>[1], "addRoutine" | "editRoutine"> = {
    schedule(_date, callback, payload) {
      const id = crypto.randomUUID();
      pending.set(id, { id, callback, payload });
      return Promise.resolve(id);
    },
    cancelSchedule(id) {
      return Promise.resolve(pending.delete(id));
    },
    listSchedules() {
      return Promise.resolve([...pending.values()]);
    },
    addRoutine(input) {
      const r = routineInput.parse(input);
      const next = nextRun(r, Date.now());
      storeRoutine(sql, { ...r, next, history: [], paused: false });
      return Promise.resolve({
        status: "scheduled",
        next: new Date(next).toISOString(),
        id: r.id,
      });
    },
    editRoutine(id, patch) {
      return editRoutine(sql, { schedule: () => Promise.resolve() }, id, patch);
    },
  };
  return {
    sql,
    scheduler,
    turn: (msg: string) => reviewWork(sql, scheduler, msg, zone),
    alarm: (text: string, dueAt: number) =>
      scheduleAlarm(sql, scheduler, {
        kind: "reminder",
        text,
        dueAt,
        id: crypto.randomUUID(),
      }),
    upcoming: async () =>
      (await pendingAlarms(sql, scheduler)).map((item) => item.alarm.dueAt),
  };
}

test("moves a single recent referent across DST and repeats without duplicate delivery", async () => {
  const { alarm, turn, upcoming, sql } = setup();
  await alarm("Dentist", now + 3600000);
  expect(await turn("Actually, move that to Friday.")).toContain("Dentist");
  expect(await upcoming()).toEqual([Date.parse("2026-04-03T07:00Z")]);
  expect(await turn("Do the same thing every Friday.")).toContain("Weekly");
  const [routine] = routines(sql);
  expect(routine?.weekday).toBe(5);
  expect(
    skipOccurrence(sql, routine?.id ?? "", Date.parse("2026-04-03T07:00Z")),
  ).toBe(true);
});

test("asks for clarification after multiple changes, a new topic, or expiration", async () => {
  const { alarm, turn, upcoming } = setup();
  await alarm("A", tomorrow);
  await alarm("B", tomorrow);
  expect(await turn("Décale-le à vendredi")).toContain("De quel rappel");
  await alarm("C", tomorrow);
  expect(await turn("Hello")).toBeNull();
  expect(await turn("Move that to Friday")).toContain("Which reminder");
  await alarm("D", tomorrow);
  vi.spyOn(Date, "now").mockReturnValue(now + 1_801_000);
  expect(await turn("Move that to Friday")).toContain("Which reminder");
  expect(await upcoming()).toHaveLength(4);
});

test("edits a price condition in place while preserving recurrence", async () => {
  const { turn, sql, scheduler } = setup();
  const id = crypto.randomUUID();
  await scheduler.addRoutine({
    id,
    frequency: "daily",
    text: "Bike",
    url: "https://example.com/",
    zone,
    hour: 11,
    minute: 15,
    match: "available",
    digest: true,
  });
  rememberFocus(sql, id, "routine");
  expect(await turn("Only notify me if it drops below €300.")).toContain("300");
  expect(routines(sql)).toMatchObject([
    { id, below: 300, currency: "EUR", digest: false, hour: 11, minute: 15 },
  ]);
  expect(routines(sql)[0]?.match).toBeUndefined();
});

test("bulk cancellation previews the local day then skips one occurrence only", async () => {
  const { alarm, turn, sql, upcoming, scheduler } = setup();
  await alarm("Today", now + 3600000);
  await alarm("Tomorrow", tomorrow);
  const id = crypto.randomUUID();
  await scheduler.addRoutine({
    id,
    frequency: "daily",
    text: "Daily",
    zone,
    hour: 9,
    minute: 0,
  });
  const preview = await turn("Cancel everything I scheduled for tomorrow.");
  expect(preview).toContain("Daily");
  expect(preview).toContain("Tomorrow");
  expect(preview).not.toContain("Today");
  expect(await upcoming()).toHaveLength(2);
  expect(await turn("Confirm cancellation")).toContain("Canceled 2");
  expect(await upcoming()).toEqual([now + 3600000]);
  expect(skipOccurrence(sql, id, tomorrow)).toBe(true);
  expect(skipOccurrence(sql, id, now + 3600000)).toBe(false);
  expect(await turn("Confirm cancellation")).toContain("expired");
});

test("never confirms a changed, stale or unrelated bulk request", async () => {
  const { alarm, turn, upcoming } = setup();
  await alarm("Dentiste", tomorrow);
  expect(await turn("Annule tout pour demain")).toContain("Dentiste");
  await alarm("Banque", tomorrow);
  expect(await turn("Je confirme l'annulation")).toContain("Rien");
  await turn("Annule tout pour demain");
  expect(await turn("Oui")).toBeNull();
  expect(await turn("Je confirme l'annulation")).toContain("Rien");
  await turn("Annule tout pour demain");
  vi.spyOn(Date, "now").mockReturnValue(now + 300_000);
  expect(await turn("Je confirme l’annulation")).toContain("Rien");
  expect(await upcoming()).toHaveLength(2);
});

test("binds Telegram approvals to a single preview and keeps a newer one safe", async () => {
  const { alarm, turn, upcoming } = setup();
  await alarm("Dentist", tomorrow);
  const old =
    (await turn("Cancel everything for tomorrow"))?.split("\n").at(-1) ?? "";
  const valid =
    (await turn("Cancel everything for tomorrow"))?.split("\n").at(-1) ?? "";
  expect(old).toMatch(/^\/lava-confirm-day /u);
  expect(valid).not.toEqual(old);
  expect(await turn(old)).toContain("expired");
  expect(await turn(old.replace("confirm", "keep"))).toContain("expired");
  expect(await turn(valid.replace("confirm", "keep"))).toContain("unchanged");
  expect(await turn(valid)).toContain("expired");
  expect(await upcoming()).toHaveLength(1);
  const current =
    (await turn("Annule tout pour demain"))?.split("\n").at(-1) ?? "";
  expect(await turn(current)).toContain("Annulé");
  expect(await upcoming()).toHaveLength(0);
  expect(await turn(current)).toContain("expired");
});

test.each([
  ["Rappelle-moi de réserver une table demain matin.", "07:00"],
  ["Il faut que je pense à appeler le dentiste demain à 9 h.", "07:00"],
  ["Je dois penser à payer le loyer demain à 08:35", "06:35"],
  ["Je dois refaire le passeport demain à 16 heures", "14:00"],
  ["I need to pay my bill tomorrow at 4:30 pm.", "14:30"],
  ["Remind me to pack tomorrow morning.", "07:00"],
  ["I have to call Alex tomorrow at 12 pm.", "10:00"],
  ["I must send the quote tomorrow at 12 am.", "23:00"],
])(
  "one reminder from one clear request, including retries · %s",
  async (source, time) => {
    const { turn, upcoming } = setup();
    const reply = await turn(source);
    expect(reply).toMatch(/Rappel programmé|Reminder scheduled/u);
    expect(reply).not.toMatch(/\?|[a-f0-9-]{36}/u);
    await turn(source);
    expect(await upcoming()).toEqual([
      Date.parse(
        "2026-03-" + (time === "23:00" ? "28" : "29") + "T" + time + "Z",
      ),
    ]);
  },
);

test.each([
  "If I need to call tomorrow at 8 am, what should I say?",
  "I need to pay tomorrow at 17 pm.",
  "Je dois appeler demain matin à 21h.",
  "Je dois appeler demain à 9h si le vol est annulé.",
  "Ne me rappelle pas de payer demain à 14h.",
  "Je préfère le train. Je dois réserver demain à 9h.",
  "Remind me to pay my electricity bill.",
  "Every day at 7 am search for my passport number",
  "Chaque jour à 8h cherche les informations de mon compte",
  "Every day at 8 am search for cats and email me",
  "Every day at 8 am search for token 012345678",
])(
  "ambiguous or private requests never take the automatic path · %s",
  async (source) => {
    const { turn, upcoming, sql } = setup();
    expect(await turn(source)).toBeNull();
    expect(await upcoming()).toEqual([]);
    expect(routines(sql)).toEqual([]);
  },
);

test.each([
  [
    "Every day at 8 am search for Cloudflare Workers releases and notify me of new results.",
    "Cloudflare Workers releases",
    "daily",
    8,
    0,
  ],
  [
    "Chaque jour à 7h30, recherche billets Paris Lyon et préviens-moi des nouveaux résultats.",
    "billets Paris Lyon",
    "daily",
    7,
    30,
  ],
  [
    "En semaine à 17h cherche vols directs Toulouse",
    "vols directs Toulouse",
    "weekdays",
    17,
    0,
  ],
  ["Every weekday at 5 pm look up AI news", "AI news", "weekdays", 17, 0],
] as const)(
  "creates real search state without asking again · %s",
  async (source, query, frequency, hour, minute) => {
    const { turn, sql } = setup();
    expect(await turn(source)).toContain(query);
    expect(routines(sql)).toMatchObject([
      { query, frequency, hour, minute, zone },
    ]);
  },
);

test.each([
  [
    "Watch https://example.com/bike daily at 9 am and only alert me below EUR 300.",
    9,
    0,
    300,
    "EUR",
  ],
  [
    "Surveille https://example.com/bike tous les jours à 9h30 et préviens-moi sous 120,50 €.",
    9,
    30,
    120.5,
    "EUR",
  ],
  [
    "Monitor https://example.com/bike every weekday at 3 pm, notify me only under £140",
    15,
    0,
    140,
    "GBP",
  ],
])(
  "watch stores exactly the confirmed public threshold · %s",
  async (source, hour, minute, below, currency) => {
    const { turn, sql } = setup();
    expect(await turn(source)).toContain(currency);
    expect(routines(sql)).toMatchObject([
      { url: "https://example.com/bike", hour, minute, below, currency },
    ]);
    expect(await turn("Only alert below EUR 250.")).toContain("250");
    expect(routines(sql)).toMatchObject([
      { below: 250, currency: "EUR", hour, minute },
    ]);
  },
);

test("Check-ins use local proactive observations, never plain reminders or public searches", async () => {
  const { turn, sql, upcoming } = setup();
  await turn("Check in every day at 5 pm about unfinished tasks.");
  await turn("Fais le point en semaine à 8h30 sur mes tâches en attente.");
  expect(routines(sql)).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        hour: 17,
        minute: 0,
        frequency: "daily",
        proactive: true,
      }),
      expect.objectContaining({
        hour: 8,
        minute: 30,
        frequency: "weekdays",
        proactive: true,
      }),
    ]),
  );
  expect(routines(sql).every((r) => !r.query && !r.url)).toBe(true);
  expect(await upcoming()).toEqual([]);
});
