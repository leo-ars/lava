import type { CloudflareContext } from "@flue/runtime/cloudflare";
import { createHash } from "node:crypto";
import {
  scheduleAlarm,
  moveAlarm,
  pendingAlarms,
  type AlarmScheduler,
} from "./alarms.ts";
import {
  directPriceWatch,
  directCheckIn,
  directReminder,
  directSearch,
} from "./direct-work.ts";
import { nextRun, routines, type Routine } from "./routines.ts";
import { beginWorkTurn, rememberFocus } from "./work-focus.ts";

type Sql = CloudflareContext["storage"]["sql"];
type RoutineResult = Promise<{ status: string; next?: string; id?: string }>;
interface Scheduler extends AlarmScheduler {
  editRoutine(id: string, patch: unknown): RoutineResult;
  addRoutine(input: unknown): RoutineResult;
}

const weekdays = [
  [
    "sunday",
    "monday",
    "tuesday",
    "wednesday",
    "thursday",
    "friday",
    "saturday",
  ],
  ["dimanche", "lundi", "mardi", "mercredi", "jeudi", "vendredi", "samedi"],
];
const day = 86_400_000;
const stale = [
  "The list changed or the confirmation expired. Nothing canceled.",
  "Liste modifiée ou confirmation expirée. Rien n’a été annulé.",
];
const unclear = [
  "Which reminder or routine do you mean? Please give its name.",
  "De quel rappel ou suivi s’agit-il ? Donne-moi son nom.",
];
const unavailable = [
  "I couldn't make this change. Check the schedule.",
  "Modification impossible. Vérifie le planning.",
];

function local(ms: number, zone: string) {
  const values = Object.fromEntries(
    new Intl.DateTimeFormat("en-GB", {
      timeZone: zone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
    })
      .formatToParts(ms)
      .map((p) => [p.type, Number(p.value)]),
  );
  const date = Date.UTC(
    Number(values["year"]),
    Number(values["month"]) - 1,
    Number(values["day"]),
  );
  return {
    date,
    weekday: new Date(date).getUTCDay(),
    hour: Number(values["hour"]),
    minute: Number(values["minute"]),
  };
}

export function skipOccurrence(sql: Sql, id: string, occurrence: number) {
  return (
    sql
      .exec(
        "SELECT id FROM lava_skipped_runs WHERE id=? AND occurrence=?",
        id,
        occurrence,
      )
      .toArray().length > 0
  );
}

// A tomorrow preview may also need to skip a routine that still runs today.
function plannedOccurrence(
  sql: Sql,
  r: Routine,
  date: number,
  zone: string,
  now: number,
) {
  let at = r.next;
  if (local(at, zone).date < date) {
    at = nextRun(r, Math.max(at, now));
  }
  if (
    at <= now ||
    (r.until && at > r.until) ||
    local(at, zone).date !== date ||
    skipOccurrence(sql, r.id, at)
  ) {
    return null;
  }
  return { kind: "routine", id: r.id, at, text: r.text, scheduleId: null };
}

async function targets(
  sql: Sql,
  scheduler: Scheduler,
  date: number,
  zone: string,
) {
  const scheduled = await pendingAlarms(sql, scheduler);
  const now = Date.now();
  const result = scheduled
    .filter(
      ({ alarm }) =>
        alarm.dueAt > now && local(alarm.dueAt, zone).date === date,
    )
    .map(({ alarm, scheduleId }) => ({
      kind: "alarm",
      at: alarm.dueAt,
      id: alarm.id,
      text: alarm.text,
      scheduleId,
    }));
  const runs = routines(sql)
    .filter((r) => !r.paused)
    .map((r) => plannedOccurrence(sql, r, date, zone, now))
    .filter((r) => r !== null);
  return [...result, ...runs].toSorted(
    (a, b) => a.at - b.at || a.id.localeCompare(b.id),
  );
}

async function cancelDay(
  sql: Sql,
  scheduler: Scheduler,
  date: number,
  zone: string,
  fr: boolean,
  expected?: string,
) {
  const items = await targets(sql, scheduler, date, zone);
  const digest = createHash("sha256")
    .update(JSON.stringify(items))
    .digest("hex");
  if (expected !== undefined) {
    if (expected !== digest) {
      return stale[Number(fr)] ?? null;
    }
    // Tombstones suppress firing even if removing a scheduler callback fails.
    for (const item of items) {
      if (item.scheduleId) {
        sql.exec(
          "INSERT OR REPLACE INTO panama_todos VALUES (?,?,'canceled',?)",
          item.id,
          item.text,
          Date.now(),
        );
      } else {
        sql.exec(
          "INSERT OR IGNORE INTO lava_skipped_runs VALUES (?,?)",
          item.id,
          item.at,
        );
      }
    }
    await Promise.all(
      items.map((item) =>
        item.scheduleId
          ? scheduler.cancelSchedule(item.scheduleId).catch(() => false)
          : Promise.resolve(false),
      ),
    );
    return fr
      ? `Annulé pour cette journée uniquement · ${items.length} éléments.`
      : `Canceled ${items.length} items for that day only.`;
  }
  if (!items.length) {
    return fr ? "Rien de programmé ce jour-là." : "Nothing scheduled that day.";
  }
  const lines = items.map((item) => {
    const time = new Date(item.at).toLocaleTimeString("en-GB", {
      timeZone: zone,
      hour: "2-digit",
      minute: "2-digit",
    });
    return time + " · " + item.text.replace(/\s+/gu, " ").slice(0, 42);
  });
  const title = new Date(date).toISOString().slice(0, 10) + " · " + zone;
  const token = crypto.randomUUID();
  sql.exec(
    "INSERT INTO lava_cancel_preview VALUES(1,?,?,?,?,?,?)",
    String(date),
    zone,
    digest,
    Date.now() + 300_000,
    token,
    Number(fr),
  );
  return [
    title,
    ...lines,
    fr
      ? "Pour annuler cette journée seulement, réponds « Je confirme l’annulation » dans les 5 minutes. Les autres occurrences restent programmées."
      : "To cancel this day only, reply “Confirm cancellation” within 5 minutes. Other occurrences stay scheduled.",
    "/lava-confirm-day " + token,
  ].join("\n");
}

function editRequest(input: string) {
  const move =
    /^(?:move|reschedule|postpone) (?:it|that|this|my reminder) to (\w+)$|^(?:decale|deplace|reporte)(?:[- ](?:le|la|ca|mon rappel))? (?:a |au |pour )?(\w+)$/u.exec(
      input,
    );
  const repeat =
    /^(?:do the same(?: thing)?|repeat (?:it|that|this)) every (\w+)$|^(?:fais (?:pareil|la meme chose)|repete[- ](?:le|ca)) tous les (\w+)$/u.exec(
      input,
    );
  const match = move ?? repeat;
  if (match) {
    const fr = Boolean(match[2]);
    const when = match[2] ?? match[1] ?? "";
    const weekday =
      weekdays[Number(fr)]?.indexOf(
        fr && repeat ? when.replace(/s$/u, "") : when,
      ) ?? -1;
    const tomorrow = move && when === (fr ? "demain" : "tomorrow");
    if (weekday >= 0 || tomorrow) {
      return {
        type: move ? ("move" as const) : ("repeat" as const),
        fr,
        weekday,
      };
    }
  }
  const limit =
    /^only (?:notify|tell|alert)(?: me if (?:it|the price) (?:goes|drops|falls))? below ([€£$]?\s*\d+(?:[.,]\d{1,2})?\s*[€£$]?)$|^(?:previens|alerte|notifie)[- ]moi (?:seulement|uniquement) si (?:le prix|ca|il) (?:passe|descend|tombe) (?:sous|en dessous de) (\d+(?:[.,]\d{1,2})?\s*€?)$/u.exec(
      input.replace(/\b(eur|usd|gbp) (?=\d)/gu, (_, code: string) =>
        code === "eur" ? "€" : code === "usd" ? "$" : "£",
      ),
    );
  const value = limit?.[1] ?? limit?.[2];
  if (value && (value.match(/[€£$]/gu)?.length ?? 0) <= 1) {
    const currency = value.includes("€")
      ? "EUR"
      : value.includes("£")
        ? "GBP"
        : value.includes("$")
          ? "USD"
          : undefined;
    return {
      type: "price" as const,
      fr: Boolean(limit?.[2]),
      below: Number(value.replace(/[€£$]/gu, "").trim().replace(",", ".")),
      currency,
    };
  }
  return null;
}

type Edit = NonNullable<ReturnType<typeof editRequest>>;

async function applyPrice(
  sql: Sql,
  scheduler: Scheduler,
  routine: Routine | undefined,
  request: Extract<Edit, { type: "price" }>,
) {
  const ambiguous = unclear[Number(request.fr)] ?? null;
  const failed = unavailable[Number(request.fr)] ?? null;
  if (!routine || (!routine.url && !routine.query)) {
    return ambiguous;
  }
  const currency = request.currency ?? routine.currency;
  if (!currency) {
    return request.fr ? "Quelle devise ?" : "Which currency?";
  }
  const result = await scheduler.editRoutine(routine.id, {
    currency,
    below: request.below,
    match: null,
    digest: false,
  });
  if (result.status !== "updated") {
    return failed;
  }
  rememberFocus(sql, routine.id, "routine");
  return [
    routine.text,
    request.fr ? "Alerte sous" : "Alert below",
    request.below,
    currency,
  ].join(" · ");
}

async function applyEdit(
  sql: Sql,
  scheduler: Scheduler,
  zone: string,
  request: Edit,
  focus: ReturnType<typeof beginWorkTurn>,
) {
  const lang = Number(request.fr);
  const ambiguous = unclear[lang] ?? null;
  const failed = unavailable[lang] ?? null;
  if (!focus) {
    return ambiguous;
  }
  const routine = routines(sql).find((r) => r.id === focus.id && !r.paused);
  if (request.type === "price") {
    return applyPrice(sql, scheduler, routine, request);
  }
  const alarm = (await pendingAlarms(sql, scheduler)).find(
    (i) => i.alarm.id === focus.id,
  )?.alarm;
  if (request.type === "repeat" && routine) {
    const result = await scheduler.editRoutine(routine.id, {
      frequency: "weekly",
      weekday: request.weekday,
      day: null,
    });
    if (result.status !== "updated" || !result.next) {
      return failed;
    }
    rememberFocus(sql, routine.id, "routine");
    return summary(
      request.fr,
      routine.text,
      Date.parse(result.next),
      routine.zone,
      true,
    );
  }
  if (!alarm || alarm.dueAt <= Date.now()) {
    return ambiguous;
  }
  const { hour, minute } = local(alarm.dueAt, zone);
  const today = local(Date.now(), zone);
  const weekday =
    request.weekday < 0 ? (today.weekday + 1) % 7 : request.weekday;
  const schedule = {
    id: crypto.randomUUID(),
    zone,
    text: alarm.text,
    hour,
    minute,
    weekday,
    frequency: "weekly" as const,
  };
  const dueAt = nextRun(schedule, Date.now());
  const target = local(dueAt, zone);
  if (
    target.hour !== hour ||
    target.minute !== minute ||
    (request.weekday < 0 && target.date !== today.date + day)
  ) {
    return request.fr
      ? "Précise une heure locale valide."
      : "Please choose a valid local time.";
  }
  if (request.type === "move") {
    const result = await moveAlarm(
      sql,
      scheduler,
      focus.id,
      dueAt,
      crypto.randomUUID(),
    );
    return result === "scheduled"
      ? summary(request.fr, alarm.text, dueAt, zone, false)
      : failed;
  }
  if (alarm.kind !== "reminder") {
    return request.fr
      ? "Seuls les rappels et suivis peuvent se répéter."
      : "Only reminders and monitors can recur.";
  }
  const result = await scheduler.addRoutine(schedule);
  if (result.status !== "scheduled" || !result.next) {
    return failed;
  }
  rememberFocus(sql, schedule.id, "routine");
  // Keep the original one-shot. Do not send a duplicate on its day.
  if (
    local(alarm.dueAt, zone).weekday === weekday &&
    alarm.dueAt >= Date.parse(result.next)
  ) {
    sql.exec(
      "INSERT OR IGNORE INTO lava_skipped_runs VALUES (?,?)",
      schedule.id,
      Math.floor(alarm.dueAt / 60000) * 60000,
    );
  }
  return summary(request.fr, alarm.text, Date.parse(result.next), zone, true);
}

function summary(
  fr: boolean,
  text: string,
  dueAt: number,
  zone: string,
  weekly: boolean,
  created = false,
) {
  const date = new Date(dueAt).toLocaleString(fr ? "fr-FR" : "en-GB", {
    timeZone: zone,
    dateStyle: "full",
    timeStyle: "short",
  });
  const label = created
    ? fr
      ? "Rappel programmé"
      : "Reminder scheduled"
    : weekly
      ? fr
        ? "Chaque semaine"
        : "Weekly"
      : fr
        ? "Déplacé"
        : "Moved";
  return `${label} · ${text}\n${date} (${zone})`;
}

// Only call for trusted private Telegram text. Unmatched requests continue
// through the model, with the freshly touched item's internal reference.
export async function reviewWork(
  sql: Sql,
  scheduler: Scheduler,
  source: string,
  zone: string,
): Promise<string | null> {
  if (source.startsWith("/")) {
    const match = /^\/lava-(confirm|keep)-day ([0-9a-f-]{36})$/u.exec(source);
    if (!match?.[2]) {
      return null;
    }
    const current = sql
      .exec(
        "DELETE FROM lava_cancel_preview WHERE token=? RETURNING *",
        match[2],
      )
      .toArray()[0];
    if (
      !current ||
      Number(current["expires"]) <= Date.now() ||
      current["zone"] !== zone
    ) {
      return stale[Number(current?.["french"] ?? 0)] ?? null;
    }
    const fr = Boolean(current["french"]);
    if (match[1] === "keep") {
      return fr ? "Planning conservé." : "Schedule unchanged.";
    }
    return cancelDay(
      sql,
      scheduler,
      Number(current["day"]),
      zone,
      fr,
      String(current["digest"]),
    );
  }
  const input = source
    .normalize("NFD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .trim()
    .replace(/\s+/gu, " ")
    .replace(/[.!]$/u, "")
    .replace(/^(?:actually|finalement|en fait),? /u, "");
  const focus = beginWorkTurn(sql);
  const preview = sql
    .exec("DELETE FROM lava_cancel_preview RETURNING *")
    .toArray()[0];
  if (/^(?:confirm cancellation|je confirme l['’]annulation)$/u.test(input)) {
    const fr = input.startsWith("je ");
    if (
      !preview ||
      Number(preview["expires"]) <= Date.now() ||
      preview["zone"] !== zone
    ) {
      return stale[Number(fr)] ?? null;
    }
    return cancelDay(
      sql,
      scheduler,
      Number(preview["day"]),
      zone,
      fr,
      String(preview["digest"]),
    );
  }
  const all =
    /^cancel everything (?:(?:i scheduled |scheduled )?for )?(today|tomorrow)$|^annule tout (?:ce (?:que j['’]ai |qui est )?(?:programme|prevu|planifie) )?(?:pour )?(demain|aujourd['’]hui)$/u.exec(
      input,
    );
  if (all) {
    const date =
      local(Date.now(), zone).date + (/demain|tomorrow/u.test(input) ? day : 0);
    return cancelDay(sql, scheduler, date, zone, Boolean(all[2]));
  }
  const created = await createWork(sql, scheduler, source, zone);
  if (created) {
    return created;
  }
  const request = editRequest(input);
  return request ? applyEdit(sql, scheduler, zone, request, focus) : null;
}

async function createWork(
  sql: Sql,
  scheduler: Scheduler,
  source: string,
  zone: string,
) {
  const fr =
    /^(?:je |il |rappelle|pense|chaque|tous|en semaine|surveille|suis )/iu.test(
      source.trim(),
    );
  const reminder = directReminder(source, zone, Date.now());
  if (reminder) {
    const status = await scheduleAlarm(sql, scheduler, reminder);
    if (status !== "scheduled") {
      return unavailable[Number(fr)] ?? null;
    }
    rememberFocus(sql, reminder.id, "alarm");
    return summary(fr, reminder.text, reminder.dueAt, zone, false, true);
  }
  const search =
    directCheckIn(source, zone) ??
    directSearch(source, zone) ??
    directPriceWatch(source, zone);
  if (search) {
    const result = await scheduler.addRoutine(search);
    if (result.status === "exists") {
      return fr
        ? "Cette veille est déjà programmée."
        : "This watch is already scheduled.";
    }
    if (result.status !== "scheduled" || !result.next) {
      return unavailable[Number(fr)] ?? null;
    }
    rememberFocus(sql, search.id, "routine");
    const label =
      search.frequency === "weekdays"
        ? fr
          ? "En semaine"
          : "Weekdays"
        : fr
          ? "Chaque jour"
          : "Daily";
    return (
      label +
      " · " +
      search.text +
      (search.below ? " < " + search.below + " " + search.currency : "") +
      "\n" +
      new Date(result.next).toLocaleString(fr ? "fr-FR" : "en-GB", {
        timeZone: zone,
      }) +
      " (" +
      zone +
      ")"
    );
  }
  return null;
}
