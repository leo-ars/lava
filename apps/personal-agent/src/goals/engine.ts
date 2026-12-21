import { isQuiet } from "../mission-observations.ts";
import { settings } from "../routines.ts";
import { observe, type Result } from "./signals.ts";
import {
  day,
  digest,
  goals,
  loadGoal,
  logAction,
  persist,
  shortlist,
  type Goal,
  type Sql,
  type Wake,
  type Schedule,
  type Source,
} from "./state.ts";

export type Runner = {
  schedule: Schedule;
  inactive: () => boolean;
  research: (
    kind: Source["kind"],
    input: string,
    signal: AbortSignal,
    id: string,
    sql: Sql,
    groupSize: number,
  ) => Promise<Result | { status: string }>;
  notify: (id: string, msg: { text: string; silent: boolean }) => Promise<void>;
};
const minute = 60000;
async function arm(g: Goal, schedule: Schedule) {
  await schedule(new Date(g.next), { id: g.id, next: g.next });
}
export async function start(sql: Sql, g: Goal, schedule: Schedule) {
  if (settings(sql)["autonomy"] === "off") {
    return { status: "disabled" };
  }
  const all = goals(sql);
  const prior = all.find(
    (a) =>
      a.key === g.key &&
      (a.status === "active" ||
        a.status === "paused" ||
        (a.status === "done" && Date.now() - a.created < 10 * minute)),
  );
  if (prior) {
    return { status: "duplicate", goal: prior };
  }
  if (all.filter((a) => ["active", "paused"].includes(a.status)).length >= 8) {
    return { status: "full" };
  }
  if (all.length >= 20) {
    const oldest = all.findLast(
      (a) => !["active", "paused"].includes(a.status) && !a.notice,
    );
    if (!oldest) {
      return { status: "full" };
    }
    sql.exec("DELETE FROM lava_goals WHERE id=?", oldest.id);
  }
  g.next = Math.max(g.next, Date.now() + 1500);
  persist(sql, g);
  logAction(sql, "Objectif créé", g.id);
  try {
    await arm(g, schedule);
  } catch {
    sql.exec("DELETE FROM lava_goals WHERE id=?", g.id);
    logAction(sql, "Planification impossible", g.id);
    return { status: "failed" };
  }
  return { status: "created", goal: g };
}

export async function change(
  sql: Sql,
  id: string,
  action: string,
  schedule: Schedule,
  key?: string,
) {
  const g = loadGoal(sql, id);
  if (!g) {
    return undefined;
  }
  if (action === "favorite" || action === "hide" || action === "clear") {
    if (!key || !shortlist(g, true).some((i) => i.key === key)) {
      return undefined;
    }
    if (action === "clear") {
      delete g.feedback[key];
    } else {
      g.feedback[key] = action;
    }
    g.last = signature(g);
  } else {
    if (
      action === "resume" &&
      settings(sql)["autonomy"] !== "off" &&
      (g.status === "paused" || g.status === "failed") &&
      Date.now() < g.until
    ) {
      g.status = "active";
      g.next = Date.now() + 1500;
      for (const s of g.sources) {
        s.next = g.next;
        s.attempts = 0;
      }
    } else if (action === "pause" && g.status === "active") {
      g.status = "paused";
    } else if (
      action === "stop" &&
      ["paused", "active", "failed"].includes(g.status)
    ) {
      g.status = "stopped";
    } else {
      return undefined;
    }
    delete g.lease;
    delete g.notice;
  }
  persist(sql, g);
  logAction(sql, "Objectif · " + action, id);
  if (action === "resume") {
    try {
      await arm(g, schedule);
    } catch {
      const current = loadGoal(sql, id);
      if (current?.next === g.next && current.status === "active") {
        current.status = "paused";
        persist(sql, current);
        logAction(sql, "Reprise impossible", id);
      }
      return undefined;
    }
  }
  return g;
}
function signature(g: Goal) {
  return digest(
    shortlist(g)
      .map((i) => i.signal)
      .toSorted()
      .join("|"),
  );
}
const labels = {
  active: "en cours",
  paused: "en pause",
  done: "terminé",
  stopped: "arrêté",
  failed: "interrompu",
};
const time = (ms: number) =>
  new Date(ms).toISOString().slice(0, 16).replace("T", " ") + " UTC";
export function describe(g: Goal) {
  const items = shortlist(g);
  const errors = g.sources.filter((s) => s.error);
  const checked = g.sources.filter((s) => s.checked && !s.error).length;
  const latest = Math.max(...g.sources.map((s) => s.checked ?? 0));
  return [
    g.title + " · " + labels[g.status],
    checked +
      "/" +
      g.sources.length +
      " pistes consultées" +
      (g.interval
        ? " · toutes les " +
          g.interval / 3600000 +
          " h jusqu’au " +
          new Date(g.until).toISOString().slice(0, 10)
        : ""),
    latest
      ? "Dernière vérification réussie · " + time(latest)
      : errors.length
        ? "Aucune vérification réussie."
        : "Première vérification en attente.",
    g.status === "active" && g.next > Date.now() && g.next <= g.until
      ? "Prochaine vérification prévue · " + time(g.next)
      : "",
    errors.length
      ? errors.length +
        " source(s) en attente ou indisponibles" +
        (errors.some((s) => s.error === "limited") ? " · quota atteint" : "")
      : "",
    !items.length && checked
      ? "Aucun résultat confirmé pour ces critères."
      : "",
    ...items
      .slice(0, 5)
      .map(
        (i, n) =>
          n +
          1 +
          ". " +
          (g.feedback[i.key] === "favorite" ? "★ " : "") +
          i.title +
          (i.price ? " · " + i.price + " " + i.currency : "") +
          "\n« " +
          i.detail.slice(0, 125) +
          " »\n" +
          i.url,
      ),
    g.below
      ? "Prix indicatifs par résultat. Disponibilité et coût total à vérifier."
      : "",
  ]
    .filter(Boolean)
    .join("\n\n");
}
function owned(sql: Sql, id: string, lease: string, r: Runner) {
  if (r.inactive()) {
    return undefined;
  }
  const current = loadGoal(sql, id);
  return current?.lease === lease ? current : undefined;
}
async function check(
  sql: Sql,
  g: Goal,
  index: number,
  lease: string,
  r: Runner,
) {
  const source = g.sources[index];
  if (!source || !owned(sql, g.id, lease, r)) {
    return;
  }
  const signal = AbortSignal.timeout(27000);
  let result: Result | { status: string };
  try {
    result = await r.research(
      source.kind,
      source.input,
      signal,
      g.id,
      sql,
      g.sources.length,
    );
  } catch {
    result = { status: "failed" };
  }
  const current = owned(sql, g.id, lease, r);
  const s = current?.sources[index];
  if (!current || !s) {
    return;
  }
  const now = Date.now();
  if (now >= current.until) {
    return;
  }
  if (
    (result.status === "read" && "markdown" in result) ||
    (result.status === "searched" && "results" in result)
  ) {
    observe(current, s, result);
    s.attempts = 0;
    s.checked = now;
    s.next = g.interval
      ? Math.min(current.until, now + g.interval)
      : current.until;
    delete s.error;
  } else {
    s.error = result.status === "limited" ? "limited" : "failed";
    s.attempts++;
    const wait =
      s.error === "limited"
        ? (Math.floor(now / day) + 1) * day
        : now + minute * 2 ** Math.min(s.attempts, 5);
    s.next = Math.min(
      current.until,
      s.attempts >= 3 ? now + (g.interval || day) : wait,
    );
  }
  persist(sql, current);
}
async function deliver(sql: Sql, g: Goal, r: Runner) {
  if (!g.notice || r.inactive()) {
    return;
  }
  const { id, text } = g.notice;
  if (!g.notice.retry) {
    const retry = Date.now() + 3 * minute;
    g.notice.retry = retry;
    persist(sql, g);
    await r.schedule(new Date(retry), { id: g.id, next: retry });
  }
  if (r.inactive() || loadGoal(sql, g.id)?.notice?.id !== id) {
    return;
  }
  await r.notify(id, {
    text,
    silent: isQuiet(settings(sql), "Europe/Paris", Date.now()),
  });
  if (r.inactive()) {
    return;
  }
  const current = loadGoal(sql, g.id);
  if (current?.notice?.id === id) {
    delete current.notice;
    persist(sql, current);
  }
}
function settle(g: Goal, now: number) {
  const failed = g.sources.every((s) => s.error);
  const pending = g.sources.some(
    (s) => s.error && s.attempts < 3 && s.next < g.until,
  );
  if (now >= g.until || (!g.interval && !pending)) {
    g.status = failed ? "failed" : "done";
  }
  const sig = signature(g);
  const initial = g.last === undefined;
  const changed = sig !== g.last;
  const matched = shortlist(g).length > 0;
  const baseline = g.mode === "terms" || g.mode === "changes";
  const notify = initial
    ? !g.interval || failed || (!baseline && (matched || g.mode !== "stock"))
    : changed && matched && !failed;
  if (notify) {
    g.notice = {
      id: "goal:" + g.id + ":" + crypto.randomUUID(),
      text: describe(g),
    };
  }
  if (!g.sources.some((s) => s.error) || initial || notify) {
    g.last = sig;
  }
  g.next = Math.min(g.until, ...g.sources.map((s) => s.next));
  delete g.lease;
}
export async function runGoal(sql: Sql, wake: Wake, r: Runner) {
  if (r.inactive()) {
    return;
  }
  const g = loadGoal(sql, wake.id);
  if (g?.notice?.retry === wake.next && wake.next !== g.next) {
    await deliver(sql, g, r);
    return;
  }
  if (!g || wake.next !== g.next) {
    return;
  }
  if (g.notice) {
    await deliver(sql, g, r);
    if (r.inactive()) {
      return;
    }
  }
  const current = loadGoal(sql, wake.id);
  if (
    !current ||
    current.next !== wake.next ||
    current.status !== "active" ||
    r.inactive()
  ) {
    return;
  }
  const now = Date.now();
  if (now < current.next - 1000) {
    await arm(current, r.schedule);
    return;
  }
  const lease = crypto.randomUUID();
  current.lease = lease;
  current.next = Math.max(now + 2 * minute, wake.next + 1);
  persist(sql, current);
  // A persistent lease wake survives eviction between successful and failed reads.
  try {
    await arm(current, r.schedule);
  } catch {
    const item = owned(sql, current.id, lease, r);
    if (item) {
      item.next = wake.next;
      delete item.lease;
      persist(sql, item);
    }
    throw new Error("Goal recovery scheduling failed");
  }
  const due = current.sources.flatMap((s, i) =>
    s.next <= now + 1000 && now < current.until ? [i] : [],
  );
  for (let i = 0; i < due.length; i += 3) {
    // oxlint-disable-next-line no-await-in-loop -- Each wave holds at most three network slots.
    await Promise.all(
      due.slice(i, i + 3).map((index) => check(sql, current, index, lease, r)),
    );
  }
  const updated = owned(sql, current.id, lease, r);
  if (!updated) {
    return;
  }
  settle(updated, Date.now());
  persist(sql, updated);
  logAction(
    sql,
    updated.status === "done"
      ? "Objectif terminé"
      : updated.sources.some((s) => s.error)
        ? "Lecture partielle"
        : "Sources vérifiées",
    updated.id,
  );
  if (updated.status === "active") {
    try {
      await arm(updated, r.schedule);
    } catch {
      // Fallback to the recovery wake already armed before research.
      if (r.inactive()) {
        return;
      }
      const latest = loadGoal(sql, updated.id);
      if (latest?.status !== "active" || latest.next !== updated.next) {
        return;
      }
      latest.next = current.next;
      persist(sql, latest);
      return;
    }
  }
  if (r.inactive()) {
    return;
  }
  const latest = loadGoal(sql, updated.id);
  if (latest?.notice) {
    await deliver(sql, latest, r);
  }
}

export function goalPermission(sql: Sql, value: "on" | "off") {
  sql.exec("INSERT OR REPLACE INTO lava_settings VALUES('autonomy',?)", value);
  if (value === "off") {
    sql.exec("DELETE FROM lava_followup");
    for (const g of goals(sql)) {
      if (g.status === "active") {
        g.status = "paused";
      }
      delete g.lease;
      delete g.notice;
      persist(sql, g);
    }
  }
  logAction(
    sql,
    value === "on" ? "Objectifs autorisés" : "Objectifs suspendus",
  );
}
