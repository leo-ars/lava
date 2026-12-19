import type { CloudflareContext } from "@flue/runtime/cloudflare";
import { createHash } from "node:crypto";
import { z } from "zod";
type Sql = CloudflareContext["storage"]["sql"];

export const routineInput = z.object({
  id: z.uuid(),
  text: z.string().trim().min(1).max(350),
  frequency: z.enum(["daily", "weekdays", "weekly"]),
  hour: z.number().int().min(0).max(23),
  minute: z.number().int().min(0).max(59),
  zone: z.string().max(64),
  weekday: z.number().int().min(0).max(6).optional(),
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
  for (let d = 0; d <= 8; d++) {
    const date = new Date(local + d * 86400000);
    const day = date.getUTCDay();
    if (
      (r.frequency === "weekdays" && (day === 0 || day === 6)) ||
      (r.frequency === "weekly" && day !== r.weekday)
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
      /\d[., ]\d{3}(?:[.,]\d+)?\s*(?:€|\$|£|EUR|GBP|USD)|[€$£]\s*\d+[., ]\d{3}/iu.test(
        text,
      )
    ) {
      return { result: "Prix ambigu ou introuvable", notify: false };
    }
    const prices = new Set(
      [
        ...text.matchAll(
          /([€$£])\s*(\d+(?:[.,]\d{1,2})?)|(\d+(?:[.,]\d{1,2})?)\s*(€|\$|£|EUR\b|USD\b|GBP\b)/giu,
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
  if (!safeFact(text, text)) {
    return null;
  }
  const match =
    /^(je préfère |j'habite à |j’habite à |je vis à |i prefer |i live in )([^.!?\n]{2,100})(?:[.!]|$)/iu.exec(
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
      createHash("sha256").update(match[2]).digest("hex").slice(0, 6)
    : "Ville";
  return { label, quote: match[1] + match[2] };
}

export function impliedReminder(text: string, zone: string, now: number) {
  const match =
    /(?:^|[.!]\s+)(?:il faut que je pense à|je dois penser à|je dois|il faut que je) ([^.!?\n]{2,180}) demain(?: matin)?(?: à ([01]?\d|2[0-3])(?:\s*h|:)([0-5]\d)?| à ([01]?\d|2[0-3]) heures?)?[.!]?$/iu.exec(
      text.trim(),
    );
  if (
    !match?.[1] ||
    (!match[2] && !match[4] && !/demain matin/iu.test(text)) ||
    /ne (?:me |pas )|sans rappel|si |\?|(?:^|\s)pas\s/iu.test(text)
  ) {
    return null;
  }
  const hour = Number(match[2] ?? match[4] ?? 9);
  const minute = Number(match[3] ?? 0);
  const day = new Intl.DateTimeFormat("en-US", {
    timeZone: zone,
    weekday: "short",
  }).format(now);
  const weekday =
    (["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"].indexOf(day) + 1) % 7;
  const dueAt = nextRun(
    {
      id: "",
      text: match[1],
      zone,
      hour,
      minute,
      weekday,
      frequency: "weekly",
    },
    now,
  );
  const digest = createHash("sha256")
    .update(JSON.stringify([match[1], dueAt]))
    .digest("hex");
  return {
    id: `${digest.slice(0, 8)}-${digest.slice(8, 12)}-8${digest.slice(13, 16)}-a${digest.slice(17, 20)}-${digest.slice(20, 32)}`,
    text: match[1],
    dueAt,
    kind: "reminder" as const,
  };
}
