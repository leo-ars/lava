import { afterEach, expect, test, vi } from "vitest";
import { missingReminderTime } from "../src/direct-work.ts";
import { command } from "../src/goals/commands.ts";
import {
  goalPermission,
  change,
  runGoal,
  start,
  type Runner,
} from "../src/goals/engine.ts";
import { naturalPlan, plan } from "../src/goals/plan.ts";
import { priceOf } from "../src/goals/signals.ts";
import {
  activity,
  day,
  goals,
  hour,
  initGoals,
  shortlist,
  type Wake,
} from "../src/goals/state.ts";
import { initRoutines } from "../src/routines.ts";
import { openSqlite } from "./support/sqlite.ts";

const trip =
  "Lava, je veux partir trois jours à Medellín le mois prochain pour moins de 500 dollars. Trouve-moi les meilleures options et surveille les prix pendant une semaine.";
const flat =
  "Je cherche un appartement à Panama City, deux chambres, moins de 1 500 $, proche de la mer. Occupe-toi de la recherche cette semaine.";
const now = Date.parse("2026-04-13T15:00:00Z");
const hit = {
  title: "Hôtel à Medellín",
  url: "https://travel.test/hotel",
  snippet: "USD 412",
};
const results = {
  status: "searched",
  results: [
    hit,
    { ...hit, url: hit.url + "?utm_source=abc" },
    { ...hit, url: hit.url + "/2", snippet: "USD 600" },
  ],
};
afterEach(() => vi.useRealTimers());
function setup() {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(now);
  const sql = openSqlite();
  initGoals(sql);
  initRoutines(sql);
  const wakes: Wake[] = [];
  const schedule = vi.fn<Runner["schedule"]>((_, w) =>
    Promise.resolve(wakes.push(w)),
  );
  const research = vi.fn<Runner["research"]>().mockResolvedValue(results);
  const notify = vi.fn<Runner["notify"]>().mockResolvedValue(undefined);
  const runner = { schedule, research, notify, inactive: () => false };
  const send = (text: string, button = false) =>
    command(sql, text, schedule, button);
  const first = () => {
    const g = goals(sql)[0];
    if (!g) {
      throw new Error("Missing goal");
    }
    return g;
  };
  const fire = async () => {
    const { next, id } = first();
    vi.setSystemTime(next);
    await runGoal(sql, { id, next }, runner);
  };
  return { sql, wakes, first, fire, send, schedule, research, notify, runner };
}

test("Medellín · parallel fan-out, duplicate message, overlapping wakes, URL merge and seven-day horizon", async () => {
  const { send, first, sql, runner, wakes, notify, research, fire } = setup();
  const replies = await Promise.all([send(trip), send(trip)]);
  expect(replies[0]?.text).toContain("départ");
  expect(replies[1]?.text).toContain("déjà");
  expect(wakes).toHaveLength(1);
  const g = first();
  expect(g).toMatchObject({
    below: 500,
    currency: "USD",
    interval: day,
    until: now + 7 * day,
  });
  expect(g.sources.map((s) => s.input)).toEqual([
    "vols Medellín trois jours le mois prochain",
    "hébergement Medellín trois jours le mois prochain",
    "séjour Medellín trois jours le mois prochain",
  ]);
  const barrier = Promise.withResolvers<typeof results>();
  research.mockReturnValue(barrier.promise);
  vi.setSystemTime(g.next);
  const runs = Promise.all([runGoal(sql, g, runner), runGoal(sql, g, runner)]);
  await vi.waitFor(() => expect(research).toHaveBeenCalledTimes(3));
  barrier.resolve(results);
  await runs;
  expect(shortlist(first())).toHaveLength(1);
  expect(notify).toHaveBeenCalledTimes(1);
  await fire();
  expect(notify).toHaveBeenCalledTimes(1);
  vi.setSystemTime(g.until);
  await runGoal(sql, first(), runner);
  expect(first().status).toBe("done");
  expect(research).toHaveBeenCalledTimes(6);
});
test("Panama · preserve hard criteria, checkpoint successful branch and only retry the failed one", async () => {
  const { send, first, fire, research, sql } = setup();
  await send(flat);
  expect(first()).toMatchObject({ below: 1500, currency: "USD" });
  expect(first().sources[0]?.input).toContain("deux chambres proche de la mer");
  research.mockRejectedValueOnce(new Error("temporary"));
  await fire();
  expect(first().sources.map((s) => s.attempts)).toEqual([1, 0]);
  expect(activity(sql)[0]?.action).toContain("partielle");
  await fire();
  expect(research).toHaveBeenCalledTimes(3);
  expect(first().sources.every((s) => s.checked)).toBe(true);
});
test("A paused, resumed then stopped goal ignores late data and old scheduler deliveries", async () => {
  const { send, first, fire, sql, research, notify, runner } = setup();
  await send(trip);
  const pending = Promise.withResolvers<typeof results>();
  research.mockReturnValue(pending.promise);
  const old = first();
  const run = fire();
  await vi.waitFor(() => expect(research).toHaveBeenCalledTimes(3));
  await send("/goal pause " + old.id);
  pending.resolve(results);
  await run;
  expect(first().status).toBe("paused");
  expect(shortlist(first())).toHaveLength(0);
  await send("/goal resume " + old.id);
  expect(first().status).toBe("active");
  await send("/goal stop " + old.id);
  await runGoal(sql, old, runner);
  expect(first().status).toBe("stopped");
  expect(notify).not.toHaveBeenCalled();
});
test("Crash between checkpoints · watchdog takes over without replaying completed branches", async () => {
  const { send, first, fire, research, notify } = setup();
  await send(flat);
  const pending = Promise.withResolvers<typeof results>();
  research.mockReturnValueOnce(pending.promise);
  const run = fire();
  await vi.waitFor(() =>
    expect(first().sources[1]?.checked).toBeGreaterThanOrEqual(now + 1500),
  );
  await fire();
  pending.resolve(results);
  await run;
  expect(research).toHaveBeenCalledTimes(3);
  expect(notify).toHaveBeenCalledTimes(1);
});
test("Size M · suppress negative stock, duplicates and unrelated sizes, rearm after stockout", async () => {
  const { send, fire, research, notify } = setup();
  const text = "Préviens-moi si ce produit revient en stock en taille M.";
  expect((await send(text))?.text).toContain("lien");
  await send(text + " https://shop.test/p");
  const read = (markdown: string) =>
    research.mockResolvedValue({ status: "read", markdown });
  read("Taille S disponible\nTaille M indisponible");
  await fire();
  expect(notify).not.toHaveBeenCalled();
  read("Taille M en stock");
  await fire();
  await fire();
  expect(notify).toHaveBeenCalledTimes(1);
  read("Taille M rupture de stock");
  await fire();
  read("Taille M en stock");
  await fire();
  expect(notify).toHaveBeenCalledTimes(2);
});
test("Significant terms changes ignore clocks and layout, detect refund deadline changes", async () => {
  const { send, fire, research, notify } = setup();
  await send(
    "Préviens-moi si les conditions générales de cette page changent significativement. https://shop.test/terms",
  );
  for (const markdown of [
    "10:12\nRemboursement sous 14 jours.",
    "Barre de menu\nRemboursement sous 14 jours.",
    "Remboursement sous 7 jours.",
  ]) {
    research.mockResolvedValueOnce({ status: "read", markdown });
    // oxlint-disable-next-line no-await-in-loop -- Each observation depends on the previous baseline.
    await fire();
  }
  expect(notify).toHaveBeenCalledTimes(1);
  expect(notify.mock.calls[0]?.[1].text).toContain("7 jours");
});
test("Two-hour flight watch, no invented flight, currency ambiguity and midnight quota retry", async () => {
  const { first, send, fire, research, notify } = setup();
  const prompt = "Surveille ce vol toutes les deux heures.";
  expect((await send(prompt))?.text).toContain("lien");
  await send(prompt + " https://flights.test/abc");
  expect(first().interval).toBe(2 * hour);
  research.mockResolvedValueOnce({ status: "limited" });
  await fire();
  expect(first().next).toBe(Date.parse("2026-04-14T00:00Z"));
  expect(notify.mock.calls[0]?.[1].text).toContain("quota");
  expect(priceOf("EUR 817.99 ou USD 900")).toBeUndefined();
  expect(priceOf("1 250,50 €")).toEqual({ price: 1250.5, currency: "EUR" });
});
test("Five listings · compare cards, feedback by stable key and filtered Excel export", async () => {
  const { sql, first, send, fire, research, schedule } = setup();
  expect((await send("Compare ces cinq appartements."))?.text).toContain(
    "cinq liens",
  );
  await send(
    "Compare ces cinq appartements. " +
      [1, 2, 3, 4, 5].map((n) => "https://flats.test/" + n).join(" "),
  );
  research.mockResolvedValue({
    status: "read",
    markdown: "Apartment with balcony, 1200 USD.",
  });
  await fire();
  const g = first();
  const items = shortlist(g);
  expect(items).toHaveLength(5);
  await change(sql, g.id, "favorite", schedule, items[4]?.key);
  await change(sql, g.id, "hide", schedule, items[0]?.key);
  expect(shortlist(first())[0]?.key).toBe(items[4]?.key);
  const reply = await send("Envoie-moi le comparatif en Excel");
  expect(reply?.report?.rows).toHaveLength(5);
  expect(reply?.report?.format).toBe("xlsx");
  expect(activity(sql).length).toBeGreaterThan(2);
});
test("Travel opt-in excludes companions, cooldown, refusal and tenant boundaries", async () => {
  const { send, sql } = setup();
  const text = "Je pars au Japon en mars avec ma copine.";
  const answer = await send(text);
  expect(goals(sql)).toHaveLength(0);
  expect(JSON.stringify(answer)).not.toContain("copine");
  expect(await send(text)).toBeUndefined();
  await send("/suggest no", true);
  expect(goals(sql)).toHaveLength(0);
  const other = setup();
  await other.send(answer?.actions?.[0]?.[0]?.command ?? "", true);
  expect(other.first().sources.map((s) => s.input)).toEqual([
    "vols Japon en mars",
    "hébergement Japon en mars",
  ]);
  expect(await send("/goal view " + other.first().id)).toEqual({
    text: "Commande expirée. Consulte /goals.",
  });
});
test("Parallel objectives survive interleaved local requests, preserve criteria and reject unsafe public terms", async () => {
  const { send, sql } = setup();
  await Promise.all([
    send("Compare-moi les assurances voyage."),
    send("Trouve-moi un MacBook reconditionné sous 900 €."),
  ]);
  expect(goals(sql)).toHaveLength(2);
  expect(goals(sql)[0]).toMatchObject({ below: 900, currency: "EUR" });
  expect(
    (await send("Trouve-moi un restaurant pour ce soir."))?.text,
  ).toContain("ville");
  expect(
    missingReminderTime("Au fait, rappelle-moi d’appeler Paul demain."),
  ).toBe(true);
  expect(
    await send("Au fait, rappelle-moi d’appeler Paul demain."),
  ).toBeUndefined();
  expect(goals(sql)).toHaveLength(2);
  expect(plan("Compare appartements", ["Alice secret"], now)).toBeUndefined();
  expect(plan("Watch https://localhost/path", [], now)).toBeUndefined();
  expect(
    plan("Watch https://shop.test/page?token=123", [], now),
  ).toBeUndefined();
  expect(
    naturalPlan("Ne cherche pas un MacBook sous 900 €", now),
  ).toBeUndefined();
});
test("Allocation failure rolls back the goal before a retry", async () => {
  const { sql, schedule } = setup();
  const g = naturalPlan(flat, now);
  if (!g) {
    throw new Error("Plan missing");
  }
  schedule.mockRejectedValueOnce(new Error("schedule unavailable"));
  expect((await start(sql, g, schedule)).status).toBe("failed");
  expect(goals(sql)).toEqual([]);
});

test("A single message can start independent missions, with an unrelated alarm staying separate", async () => {
  const { sql, send, schedule } = setup();
  await send(
    "Compare-moi les assurances voyage. En parallèle, trouve-moi un MacBook reconditionné sous 900 €.",
  );
  expect(goals(sql)).toHaveLength(2);
  expect(schedule).toHaveBeenCalledTimes(2);
});
test("Short answers supply missing links, departure airport and a corrected budget without duplicating work", async () => {
  const { sql, first, send } = setup();
  await send("Préviens-moi si ce produit revient en stock en taille M.");
  await send("https://shop.test/shirt");
  expect(first()).toMatchObject({ mode: "stock", size: "m" });
  await send(trip);
  const id = first().id;
  await send("Depuis Paris");
  expect(first().sources[0]?.input).toContain("depuis Paris");
  await send("Finalement, sous 420 dollars.");
  expect(first()).toMatchObject({ id, below: 420 });
  expect(goals(sql)).toHaveLength(2);
});
test("Retry a lost acknowledgement with the same Telegram receipt, no fresh searches", async () => {
  const { first, sql, send, fire, runner, notify, research } = setup();
  await send("Compare-moi les assurances voyage.");
  notify.mockRejectedValueOnce(new Error("ack lost"));
  await expect(fire()).rejects.toThrow("ack lost");
  const { id, notice } = first();
  const next = notice?.retry ?? 0;
  expect(next).toBeGreaterThan(now);
  vi.setSystemTime(next);
  await runGoal(sql, { id, next }, runner);
  expect(notify.mock.calls.map(([n]) => n)).toEqual([notice?.id, notice?.id]);
  expect(first().notice).toBeUndefined();
  expect(research).toHaveBeenCalledTimes(2);
});
test("Refurbished means a qualifying laptop, not its case, and excludes offers over budget", async () => {
  const { send, first, fire, research } = setup();
  await send("Trouve-moi un MacBook reconditionné sous 900 €.");
  research.mockResolvedValue({
    status: "searched",
    results: [
      "MacBook reconditionné 829 €",
      "Housse MacBook reconditionné 20 €",
      "MacBook neuf 899 €",
      "MacBook reconditionné 999 €",
    ].map((title, i) => ({ title, url: "https://shop.test/" + i })),
  });
  await fire();
  expect(shortlist(first()).map((i) => i.price)).toEqual([829]);
});
test("A restaurant request can resume with one location, or expire without disclosing a later message", async () => {
  const { first, send } = setup();
  await send("Trouve-moi un restaurant pour ce soir.");
  await send("Lyon");
  expect(first().sources[0]?.input).toBe("restaurant Lyon ce soir");
  await send("Trouve-moi un restaurant pour ce soir.");
  vi.setSystemTime(now + hour);
  expect(await send("Paris")).toBeUndefined();
});

test("Disabling autonomous research blocks scheduling and stops all old wakes until explicit resume", async () => {
  const { sql, first, send, fire, research, schedule } = setup();
  await send(trip);
  const { id } = first();
  goalPermission(sql, "off");
  await fire();
  expect(research).not.toHaveBeenCalled();
  expect((await send(flat))?.text).toContain("désactivés");
  expect(await change(sql, id, "resume", schedule)).toBeUndefined();
  goalPermission(sql, "on");
  expect(first().status).toBe("paused");
  await change(sql, id, "resume", schedule);
  expect(first().status).toBe("active");
});

test("Flight monitoring notices a changed gate or delay even when no ticket price is visible", async () => {
  const { send, fire, research, notify } = setup();
  await send("Surveille ce vol toutes les deux heures. https://flight.test/aa");
  research.mockResolvedValueOnce({
    status: "read",
    markdown: "Departure on time\nGate A1",
  });
  await fire();
  research.mockResolvedValue({
    status: "read",
    markdown: "Departure delayed\nGate A2",
  });
  await fire();
  await fire();
  expect(notify).toHaveBeenCalledTimes(2);
  expect(notify.mock.calls[1]?.[1].text).toContain("Gate A2");
});
