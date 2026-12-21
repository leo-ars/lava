import type { CloudflareContext } from "@flue/runtime/cloudflare";
import { createHash } from "node:crypto";
import { z } from "zod";
import { publicUrl } from "./browser.ts";
import { topic } from "./context-links.ts";
type Sql = CloudflareContext["storage"]["sql"];

export const routineInput = z.object({
  id: z.uuid(),
  text: z.string().trim().min(1).max(350),
  frequency: z.enum(["daily", "weekdays", "weekly", "monthly"]),
  hour: z.number().int().min(0).max(23),
  minute: z.number().int().min(0).max(59),
  zone: z.string().max(64),
  weekday: z.number().int().min(0).max(6).optional(),
  day: z.number().int().min(1).max(31).optional(),
  query: z.string().trim().min(2).max(200).optional(),
  digest: z.boolean().optional(),
  proactive: z.boolean().optional(),
  url: z
    .url({ protocol: /^https$/, hostname: z.regexes.domain })
    .max(2048)
    .optional(),
  below: z.number().positive().optional(),
  currency: z.enum(["EUR", "USD", "GBP"]).optional(),
  match: z.string().trim().min(1).max(100).optional(),
  briefing: z.boolean().optional(),
  until: z.number().int().optional(),
});
export type RoutineInput = z.infer<typeof routineInput>;
const routine = routineInput.extend({
  next: z.number(),
  paused: z.boolean(),
  history: z.array(z.object({ at: z.number(), result: z.string() })),
  last: z.string().optional(),
  triggered: z.boolean().optional(),
  seen: z.array(z.string()).optional(),
  retry: z.boolean().optional(),
  nudged: z.number().optional(),
});
export type Routine = z.infer<typeof routine>;
export function nextRun(r: RoutineInput, now: number) {
  const fmt = new Intl.DateTimeFormat("en-GB", {
    timeZone: r.zone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  });
  const wall = (ms: number) => {
    const fields = Object.fromEntries(
      fmt.formatToParts(ms).map((p) => [p.type, Number(p.value)]),
    );
    return Date.UTC(
      Number(fields["year"]),
      Number(fields["month"]) - 1,
      fields["day"],
      fields["hour"],
      fields["minute"],
    );
  };
  const local = wall(now);
  for (let d = 0; d <= (r.frequency === "monthly" ? 62 : 8); d++) {
    const date = new Date(local + d * 86400000);
    const day = date.getUTCDay();
    if (
      (r.frequency === "weekdays" && (day === 0 || day === 6)) ||
      (r.frequency === "weekly" && day !== r.weekday) ||
      (r.frequency === "monthly" && date.getUTCDate() !== r.day)
    ) {
      continue;
    }
    const target = date.setUTCHours(r.hour, r.minute, 0, 0);
    const candidate = target - (wall(target) - target);
    const corrected = target - (wall(candidate) - candidate);
    const at =
      wall(corrected) === target ? corrected : Math.max(candidate, corrected);
    if (at > now && wall(at) >= target) {
      return at;
    }
    if (corrected > now && wall(corrected) === target) {
      return corrected;
    }
  }
  throw new Error("Invalid schedule");
}

export function initRoutines(sql: Sql) {
  sql.exec(
    "CREATE TABLE IF NOT EXISTS lava_routines(id TEXT PRIMARY KEY, data TEXT NOT NULL)",
  );
  sql.exec(
    "CREATE TABLE IF NOT EXISTS lava_settings(key TEXT PRIMARY KEY, value TEXT NOT NULL)",
  );
}
export function settings(sql: Sql) {
  return Object.fromEntries(
    sql
      .exec("SELECT key,value FROM lava_settings")
      .toArray()
      .map((r) => [String(r["key"]), String(r["value"])]),
  );
}
export function routines(sql: Sql) {
  return sql
    .exec("SELECT data FROM lava_routines")
    .toArray()
    .map((row) => routine.parse(JSON.parse(String(row["data"]))));
}
export function storeRoutine(sql: Sql, r: Routine) {
  sql.exec(
    "INSERT OR REPLACE INTO lava_routines VALUES (?,?)",
    r.id,
    JSON.stringify(r),
  );
}
export function observePage(r: Routine, markdown: string) {
  const text = markdown.replace(/\s+/gu, " ").trim();
  const key = createHash("sha256").update(text).digest("hex");
  if (r.below !== undefined) {
    const symbol = { EUR: "€", USD: "$", GBP: "£" }[r.currency ?? "EUR"];
    if (
      /\d[., ]\d{3}(?:[.,]\d+)?\s*(?:€|\$|£|EUR|GBP|USD)|(?:[€$£]|\bEUR|\bGBP|\bUSD)\s*\d+[., ]\d{3}/iu.test(
        text,
      )
    ) {
      return { result: "Prix ambigu ou introuvable", notify: false };
    }
    const prices = new Set(
      [
        ...text.matchAll(
          /([€$£]|\bEUR|\bGBP|\bUSD)\s*(\d+(?:[.,]\d{1,2})?)|(\d+(?:[.,]\d{1,2})?)\s*(€|\$|£|EUR\b|USD\b|GBP\b)/giu,
        ),
      ]
        .filter((m) =>
          [symbol, r.currency ?? "EUR"].includes(
            (m[1] ?? m[4] ?? "").toUpperCase(),
          ),
        )
        .map((m) => Number((m[2] ?? m[3] ?? "").replace(",", "."))),
    );
    if (prices.size !== 1) {
      return { result: "Prix ambigu ou introuvable", notify: false };
    }
    const price = Number([...prices][0]);
    const triggered = price < r.below;
    return {
      result: `${price} ${symbol}`,
      notify: triggered && !r.triggered,
      triggered,
      last: key,
    };
  }
  if (r.match) {
    const triggered = (
      " " +
      text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ") +
      " "
    ).includes(
      " " +
        r.match
          .toLowerCase()
          .replace(/[^\p{L}\p{N}]+/gu, " ")
          .trim() +
        " ",
    );
    return {
      result: triggered ? "Expression détectée" : "Expression absente",
      notify: triggered && !r.triggered,
      triggered,
      last: key,
    };
  }
  const notify = Boolean(r.last && r.last !== key);
  return {
    result: !r.last
      ? "Première lecture"
      : notify
        ? "Page modifiée"
        : "Aucun changement",
    last: key,
    notify,
  };
}

export function safeFact(source: string, fact: string) {
  return (
    fact.length >= 4 &&
    fact.length <= 250 &&
    source.includes(fact) &&
    !/[\r\n@]|\d{4}|https?:|mot de passe|password|secret|iban|carte bancaire|card number|passcode|token|\bcode\b|cvv|cvc|santé|maladie|diagnostic|religion|politique|n['’]?(?:enregistre|oublie)|do not|don't/iu.test(
      fact,
    ) &&
    !/ne (?:retiens|garde|mémorise)|ne pas (?:retenir|garder|mémoriser)|don.t (?:save|remember)|do not (?:save|remember)/iu.test(
      source,
    )
  );
}

// A narrow deterministic path for unambiguous French statements. The agent
// handles other phrasings and asks for clarification on uncertain requests.
export function preference(text: string) {
  if (
    !safeFact(text, text) ||
    /[«»“”"]|\b(?:forget|oublie|hypothetical|imagine|example|exemple)\b/iu.test(
      text,
    )
  ) {
    return null;
  }
  const match =
    /^(?:(?:actually|correction|en fait|finalement),? )?(je préfère |j'habite à |j’habite à |je vis à |i prefer |i live in )([^.!?\n]{2,100})(?:[.!]|$)/iu.exec(
      text.trim(),
    );
  if (
    !match?.[1] ||
    !match[2] ||
    /\b(si|if|mais|peut-être)\b/iu.test(match[2])
  ) {
    return null;
  }
  const label = /préfère|prefer/iu.test(match[1])
    ? "Préférence " +
      (topic(match[2]) ??
        createHash("sha256").update(match[2]).digest("hex").slice(0, 6))
    : "Ville";
  return { label, quote: match[1] + match[2] };
}

export function impliedReminder(text: string, zone: string, now: number) {
  const match =
    /(?:^|[.!]\s+)(?:il faut que je pense à|je dois penser à|je dois|il faut que je|rappelle[- ]moi de|pense à me rappeler de) ([^.!?\n]{2,180}) demain(?: matin)?(?: à ([01]?\d|2[0-3])(?:\s*h|:)([0-5]\d)?| à ([01]?\d|2[0-3]) heures?)?[.!]?$/iu.exec(
      text.trim(),
    );
  const en =
    /(?:^|[.!]\s+)(?:i need to|i must|remind me to|i have to) ([^.!?\n]{2,180}) tomorrow(?: morning)?(?: at (\d{1,2})(?::([0-5]\d))?\s*(am|pm)?)?[.!]?$/iu.exec(
      text.trim(),
    );
  const task = match?.[1] ?? en?.[1];
  const clock = match?.[2] ?? match?.[4] ?? en?.[2];
  const meridian = en?.[4]?.toLowerCase();
  if (
    !task ||
    (!clock &&
      !/(?:demain matin|tomorrow morning)[.!]?$/iu.test(text.trim())) ||
    /ne (?:me |pas )|sans rappel|\b(?:if|si|pas|not|without|never|unless|jamais|hypothetical|imagine|every|chaque)\b|\?|[«»“”"]/iu.test(
      text,
    )
  ) {
    return null;
  }
  let hour = Number(clock ?? 9);
  if (hour > 23 || (meridian && (hour === 0 || hour > 12))) {
    return null;
  }
  if (meridian) {
    hour = (hour % 12) + (meridian === "pm" ? 12 : 0);
  }
  if (/tomorrow morning|demain matin/iu.test(text) && hour >= 12) {
    return null;
  }
  const minute = Number(match?.[3] ?? en?.[3] ?? 0);
  const day = new Intl.DateTimeFormat("en-US", {
    timeZone: zone,
    weekday: "short",
  }).format(now);
  const weekday =
    (["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"].indexOf(day) + 1) % 7;
  const dueAt = nextRun(
    {
      id: "",
      text: task,
      zone,
      hour,
      minute,
      weekday,
      frequency: "weekly",
    },
    now,
  );
  const digest = createHash("sha256")
    .update(JSON.stringify([task, dueAt]))
    .digest("hex");
  return {
    id: `${digest.slice(0, 8)}-${digest.slice(8, 12)}-8${digest.slice(13, 16)}-a${digest.slice(17, 20)}-${digest.slice(20, 32)}`,
    text: task,
    dueAt,
    kind: "reminder" as const,
  };
}

const tokens = (s: string) =>
  s
    .normalize("NFKC")
    .toLowerCase()
    .match(/[\p{L}\p{N}]+/gu) ?? [];

// Restrict recurring provider calls to public terms the user actually supplied.
// Reject extracted account details even if they appeared in that same message.
export function safeQuery(source: string, query: string) {
  const allowed = new Set(tokens(source));
  const terms = tokens(query);
  return (
    terms.length > 0 &&
    terms.every((t) => allowed.has(t)) &&
    !/[\r\n:=/?#\p{Cf}]/u.test(query.normalize("NFKC")) &&
    !/@|(?:\d[ .-]?){8}|\b(?:passcode|secret|iban|token|password|login|cvv|email|address|adresse|identifiant|passport|passeport)\b|mot de passe|carte bancaire|card number/iu.test(
      source.normalize("NFKC"),
    )
  );
}

export function validRoutine(r: RoutineInput) {
  try {
    new Intl.DateTimeFormat("en", { timeZone: r.zone }).format();
  } catch {
    return false;
  }
  return !(
    (r.frequency === "weekly" && r.weekday === undefined) ||
    (r.frequency === "monthly" && !r.day) ||
    [r.briefing, r.proactive, r.url, r.query].filter(Boolean).length > 1 ||
    (Boolean(r.match ?? r.below ?? r.digest) && !r.url && !r.query) ||
    (r.match !== undefined && r.below !== undefined) ||
    (r.match !== undefined && !/[\p{L}\p{N}]/u.test(r.match)) ||
    (r.query !== undefined && !safeQuery(r.query, r.query)) ||
    (r.url !== undefined &&
      (!publicUrl.safeParse(r.url).success || Boolean(new URL(r.url).search)))
  );
}

export function sameRoutine(a: RoutineInput, b: RoutineInput) {
  const fields = (r: RoutineInput) => [
    r.url || r.query || r.proactive || r.briefing ? null : r.text,
    r.zone,
    r.hour,
    r.minute,
    r.frequency,
    r.frequency === "weekly" ? r.weekday : null,
    r.frequency === "monthly" ? r.day : null,
    Boolean(r.digest),
    Boolean(r.proactive),
    Boolean(r.briefing),
    r.url,
    r.query,
    r.match,
    r.below,
    r.below ? (r.currency ?? "EUR") : null,
  ];
  return JSON.stringify(fields(a)) === JSON.stringify(fields(b));
}

const patchInput = routineInput
  .omit({ id: true })
  .partial()
  .extend({
    below: routineInput.shape.below.nullable(),
    match: routineInput.shape.match.nullable(),
    currency: routineInput.shape.currency.nullable(),
    until: routineInput.shape.until.nullable(),
    query: routineInput.shape.query.nullable(),
    url: routineInput.shape.url.nullable(),
    day: routineInput.shape.day.nullable(),
    weekday: routineInput.shape.weekday.nullable(),
  })
  .strict();

export function reviseRoutine(current: Routine, patch: unknown, now: number) {
  const parsed = patchInput.safeParse(patch);
  if (!parsed.success || Object.keys(parsed.data).length === 0) {
    return null;
  }
  const edits = parsed.data;
  if ((edits.match && edits.below) || (edits.url && edits.query)) {
    return null;
  }
  if (edits.match) {
    edits.below = null;
  }
  if (edits.below) {
    edits.match = null;
  }
  if (edits.url) {
    edits.query = null;
  }
  if (edits.query) {
    edits.url = null;
  }
  const values = { ...current, ...edits };
  const revised = routineInput.safeParse(
    Object.fromEntries(Object.entries(values).filter(([, v]) => v !== null)),
  );
  if (!revised.success || !validRoutine(revised.data)) {
    return null;
  }
  const r = revised.data;
  const item: Routine = {
    ...r,
    next: nextRun(r, now),
    history: current.history,
    paused: current.paused,
  };
  if (
    r.url === current.url &&
    r.query === current.query &&
    r.match === current.match &&
    r.below === current.below &&
    r.currency === current.currency
  ) {
    item.seen = current.seen;
    item.last = current.last;
    item.triggered = current.triggered;
    item.nudged = current.nudged;
  }
  return item;
}

export async function editRoutine(
  sql: Sql,
  scheduler: {
    schedule(
      when: Date,
      callback: "fireRoutine",
      payload: { id: string; next: number },
    ): Promise<unknown>;
  },
  id: string,
  patch: unknown,
) {
  const items = routines(sql);
  const old = items.find((r) => r.id === id);
  if (!old) {
    return { status: "missing" };
  }
  const item = reviseRoutine(old, patch, Date.now());
  if (!item || (item.until !== undefined && item.next > item.until)) {
    return { status: "invalid" };
  }
  if (items.some((r) => r.id !== id && sameRoutine(r, item))) {
    return { status: "exists" };
  }
  // Existing queued callbacks validate next before doing any work.
  if (!item.paused && item.next !== old.next) {
    try {
      await scheduler.schedule(new Date(item.next), "fireRoutine", {
        id,
        next: item.next,
      });
    } catch {
      return { status: "unavailable" };
    }
    const latest = routines(sql);
    const current = latest.find((r) => r.id === id);
    if (!current) {
      return { status: "missing" };
    }
    if (
      JSON.stringify(current) !== JSON.stringify(old) ||
      latest.some((r) => r.id !== id && sameRoutine(r, item))
    ) {
      return { status: "conflict" };
    }
  }
  storeRoutine(sql, item);
  return {
    status: item.paused ? "updated_paused" : "updated",
    next: new Date(item.next).toISOString(),
    zone: item.zone,
  };
}
