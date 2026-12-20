import { createHash } from "node:crypto";
import type { AlarmList } from "./alarms.ts";
import type { Todo } from "./worklist.ts";
import { publicUrl } from "./browser.ts";
import { observePage, type Routine } from "./routines.ts";

const hour = 3600000;
const fingerprint = (text: string) =>
  createHash("sha256").update(text).digest("hex").slice(0, 24);

export interface Observation {
  result: string;
  notify: boolean;
  details?: string;
  state?: Pick<Routine, "seen" | "last" | "triggered" | "nudged">;
  transient?: boolean;
}

// Untrusted sources never go to an agent or become stored instructions.
// A notification may include a short, clearly marked plain-text excerpt.
function plain(value: string) {
  return value
    .replaceAll(/[\p{Cf}]/gu, "")
    .replaceAll(/!?\[([^\]]*)\]\([^)]*\)/gu, "$1")
    .replaceAll(/https?:\/\/\S+/giu, "")
    .replaceAll(/\s+/gu, " ")
    .trim();
}

function excerpt(value: string) {
  return "« " + value.replaceAll(/[«»]/gu, "").slice(0, 180) + " »";
}

export function pageChanges(r: Routine, markdown: string): Observation {
  const passages = [
    ...new Set(
      markdown
        .split(/\n+|(?<=[.!?])\s+/u)
        .map(plain)
        .filter((line) => line && !/^\d{1,2}:\d\d(?::\d\d)?$/u.test(line)),
    ),
  ];
  if (!passages.length) {
    return { result: "Lecture impossible", notify: true, transient: true };
  }
  const check = observePage(r, passages.join(" "));
  if (!check.last) {
    return {
      result: check.result,
      notify: r.history[0]?.result !== check.result,
    };
  }
  const seen = passages.slice(0, 100).map(fingerprint);
  const old = new Set(r.seen);
  const changed = passages
    .slice(0, 100)
    .filter((_, i) => !old.has(seen[i] ?? ""));
  const state = { seen, last: check.last, triggered: check.triggered };
  if (r.below || r.match) {
    const prior = r.history[0]?.result;
    const comparison =
      prior &&
      r.below &&
      prior !== check.result &&
      /^\d+(?:\.\d+)? [€$£]$/u.test(prior) &&
      prior.at(-1) === check.result.at(-1)
        ? "Lecture précédente · " + prior
        : "";
    return {
      state,
      result: check.result,
      details: comparison,
      notify: check.notify || Boolean(r.digest && check.triggered),
    };
  }
  const removed = (r.seen ?? []).filter((line) => !seen.includes(line)).length;
  const hasChanges =
    check.notify &&
    (!r.seen || changed.length > 0 || removed > 0 || passages.length > 100);
  const summary = hasChanges
    ? `Page modifiée · ${changed.length} ajout(s), ${removed} retrait(s)`
    : r.last
      ? "Aucun changement"
      : "Première lecture";
  const samples = (changed.length ? changed : r.digest ? passages : []).slice(
    0,
    3,
  );
  return {
    result: summary,
    state,
    notify: hasChanges || Boolean(r.digest) || !r.last,
    details: samples.map(excerpt).join("\n"),
  };
}

interface Hit {
  url: string;
  title?: string | undefined;
  snippet?: string | undefined;
}

function normalizedHit(hit: Hit, r: Routine) {
  const source = publicUrl.safeParse(hit.url);
  if (!source.success || hit.url.length > 512) {
    return null;
  }
  const url = source.data;
  url.hash = "";
  for (const key of [...url.searchParams.keys()]) {
    if (/^(?:utm_|fbclid|gclid|msclkid)/iu.test(key)) {
      url.searchParams.delete(key);
    }
  }
  url.searchParams.sort();
  const title = plain(hit.title ?? "");
  const snippet = plain(hit.snippet ?? "");
  if (!title && !snippet) {
    return null;
  }
  const check = observePage(r, title + " " + snippet);
  if ((r.below || r.match) && !check.triggered) {
    return null;
  }
  const key = fingerprint(
    JSON.stringify([
      url.href,
      title.toLowerCase(),
      r.below ? check.result : "",
    ]),
  );
  const price = r.below ? check.result + " · " : "";
  return {
    key,
    url: url.href,
    detail:
      price +
      excerpt([title, snippet].filter(Boolean).join(" — ")) +
      "\n" +
      url.href,
  };
}

export function searchChanges(r: Routine, items: Hit[]): Observation {
  const known = new Set(r.seen);
  const used = new Set<string>();
  const results = items.flatMap((item) => {
    const hit = normalizedHit(item, r);
    if (!hit || used.has(hit.url)) {
      return [];
    }
    used.add(hit.url);
    return [hit];
  });
  const selected = results.filter(
    (item) => Boolean(r.digest) || !known.has(item.key),
  );
  // Preserve unseen overflow for the next run when more than three match.
  const shown = selected.slice(0, 3);
  const seen = [...new Set([...shown.map((item) => item.key), ...known])].slice(
    0,
    50,
  );
  return {
    state: { seen },
    notify: shown.length > 0,
    result: shown.length
      ? (r.digest ? "Sélection" : "Nouveautés") +
        " · " +
        shown.length +
        " résultat(s)"
      : "Aucune nouveauté",
    details: shown.map((hit) => hit.detail).join("\n\n"),
  };
}

export function briefing(
  r: Routine,
  alarms: AlarmList,
  todos: Todo[],
  now: number,
): Observation {
  const date = new Intl.DateTimeFormat("en-CA", {
    timeZone: r.zone,
    day: "2-digit",
    month: "2-digit",
    year: "numeric",
  });
  const upcoming = alarms.upcoming.filter(
    (a) => a.dueAt > now && a.dueAt <= now + (r.proactive ? 36 : 24) * hour,
  );
  const tasks = todos.filter((t) => t.status === "pending");
  const stale = tasks.filter(
    (t) => date.format(t.updatedAt) !== date.format(now),
  );
  const prep = upcoming.find((a) =>
    /\b(?:interview|entretien|meeting|réunion|rdv|rendez-vous|examen|exam|présentation|presentation|vol|flight)\b/iu.test(
      a.text,
    ),
  );
  const signature = fingerprint(
    JSON.stringify([prep?.id, stale.map((t) => t.id)]),
  );
  const fresh =
    signature !== r.last || !r.nudged || now - r.nudged >= 72 * hour;
  const suggest = fresh && Boolean(prep ?? stale.length);
  const summary = [];
  if (!r.proactive) {
    const time = new Intl.DateTimeFormat("fr-FR", {
      timeZone: r.zone,
      weekday: "short",
      hour: "2-digit",
      minute: "2-digit",
    });
    summary.push(
      ...upcoming
        .slice(0, 8)
        .map((a) => time.format(a.dueAt) + " · " + a.text.slice(0, 125)),
      ...tasks.slice(0, 8).map((t) => "• " + t.text.slice(0, 125)),
    );
    if (!upcoming.length && !tasks.length) {
      summary.push("Rien de prévu dans les prochaines 24 heures.");
    }
  }
  if (suggest && prep) {
    summary.push("On prépare ensemble « " + prep.text.slice(0, 140) + " » ?");
  }
  if (suggest && stale.length) {
    summary.push(
      "À reprendre · " +
        stale
          .slice(0, 3)
          .map((t) => t.text.slice(0, 100))
          .join(", ") +
        ". Tu veux que je les reprogramme ?",
    );
  }
  return {
    notify: !r.proactive || suggest,
    result: suggest ? "Suggestion" : "Briefing",
    details: summary.join("\n"),
    state: { last: signature, nudged: suggest ? now : r.nudged },
  };
}

export function isQuiet(
  prefs: Record<string, string>,
  zone: string,
  now: number,
) {
  const localHour = Number(
    new Intl.DateTimeFormat("en-GB", {
      timeZone: prefs["zone"] ?? zone,
      hour: "2-digit",
      hourCycle: "h23",
    }).format(now),
  );
  const start = Number(prefs["quietStart"] ?? 22);
  const end = Number(prefs["quietEnd"] ?? 8);
  return (
    prefs["quiet"] === "on" &&
    (start < end
      ? localHour >= start && localHour < end
      : localHour >= start || localHour < end)
  );
}
