import type { runResearch } from "./agents/research-tools.ts";
import type { AlarmList } from "./alarms.ts";
import type { Todo } from "./worklist.ts";
import {
  briefing,
  isQuiet,
  pageChanges,
  searchChanges,
  type Observation,
} from "./mission-observations.ts";
import {
  nextRun,
  routines,
  settings,
  storeRoutine,
  type Routine,
} from "./routines.ts";
import { skipOccurrence } from "./work-edits.ts";

type Sql = Parameters<typeof routines>[0];
type Wakeup = { id: string; next: number };
type Schedule = (when: Date, payload: Wakeup) => Promise<unknown>;

async function observe(
  sql: Sql,
  run: typeof runResearch,
  r: Routine,
  now: number,
  alarms: () => Promise<AlarmList>,
  todos: () => Todo[],
): Promise<Observation> {
  if (r.proactive || r.briefing) {
    return briefing(r, await alarms(), todos(), now);
  }
  const input = r.url ?? r.query;
  if (!input) {
    return { result: "Rappel", notify: true };
  }
  const research = await run(
    r.url ? "read" : "search",
    input,
    AbortSignal.timeout(25000),
    r.id,
    sql,
  );
  if (research.status === "read" && "markdown" in research) {
    return pageChanges(r, research.markdown);
  }
  if (research.status === "searched" && "results" in research) {
    return searchChanges(r, research.results);
  }
  return research.status === "limited"
    ? { result: "Quota atteint", notify: true }
    : { result: "Lecture impossible", notify: true, transient: true };
}

function notification(r: Routine, observation: Observation) {
  return [
    r.text,
    r.url || r.query || observation.transient ? observation.result : "",
    observation.details,
    r.url,
  ]
    .filter(Boolean)
    .join("\n");
}

export async function fireMission(
  sql: Sql,
  { id, next }: Wakeup,
  schedule: Schedule,
  inactive: () => boolean,
  alarms: () => Promise<AlarmList>,
  todos: () => Todo[],
  notify: (
    eventId: string,
    payload: { text: string; silent: boolean },
  ) => Promise<void>,
  run: typeof runResearch,
) {
  const current = () =>
    inactive() ? undefined : routines(sql).find((i) => i.id === id);
  const r = current();
  if (!r || r.paused || r.next !== next) {
    return;
  }
  const now = Date.now();
  if (r.until !== undefined && now > r.until) {
    storeRoutine(sql, { ...r, paused: true });
    return;
  }
  const following = nextRun(r, Math.max(next, now));
  const paused = r.until !== undefined && following > r.until;
  // Arm before making a network request. A transient failure can add one
  // earlier retry, without removing this next regular wakeup.
  const unchanged = (expected: Routine) =>
    JSON.stringify(current()) === JSON.stringify(expected);
  if (!paused && (!r.retry || nextRun(r, next) !== following)) {
    await schedule(new Date(following), { id, next: following });
    if (!unchanged(r)) {
      return;
    }
  }
  storeRoutine(sql, { ...r, next: following, paused, retry: false });
  const armed = current();
  if (!armed) {
    return;
  }
  if (skipOccurrence(sql, id, next)) {
    return;
  }
  const check: Observation = await observe(
    sql,
    run,
    r,
    now,
    alarms,
    todos,
  ).catch(() => ({
    result: "Vérification impossible",
    notify: true,
    transient: true,
  }));
  if (!unchanged(armed)) {
    return;
  }
  const retry = Date.now() + 5 * 60000;
  if (
    check.transient &&
    !r.retry &&
    retry < following &&
    (r.until === undefined || retry <= r.until)
  ) {
    const accepted = await schedule(new Date(retry), { id, next: retry }).then(
      () => true,
      () => false,
    );
    if (!unchanged(armed)) {
      return;
    }
    if (accepted) {
      storeRoutine(sql, { ...r, next: retry, retry: true });
      return;
    }
  }
  storeRoutine(sql, {
    ...armed,
    ...check.state,
    history: [{ at: now, result: check.result }, ...r.history].slice(0, 20),
  });
  const blocked = Boolean(check.transient) || check.result === "Quota atteint";
  if ((blocked && r.history[0]?.result === check.result) || !check.notify) {
    return;
  }
  await notify(id + ":" + next, {
    text: notification(r, check),
    silent: isQuiet(settings(sql), r.zone, now),
  });
}
