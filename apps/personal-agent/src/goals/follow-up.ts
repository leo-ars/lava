import { z } from "zod";
import { naturalPlan, permitted, threshold, urlsIn } from "./plan.ts";
import {
  goals,
  logAction,
  persist,
  type Schedule,
  type Sql,
  type Goal,
} from "./state.ts";
import { current } from "./topics.ts";

const context = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("links"), prompt: z.string(), count: z.number() }),
  z.object({ kind: z.literal("restaurant") }),
  z.object({ kind: z.literal("origin"), id: z.uuid() }),
]);
function pending(sql: Sql, value: z.infer<typeof context>) {
  sql.exec(
    "INSERT OR REPLACE INTO lava_followup VALUES(1,?,?)",
    JSON.stringify(value),
    Date.now() + 15 * 60000,
  );
}
export function clarify(sql: Sql, text: string) {
  if (!permitted(text) || urlsIn(text).length) {
    return undefined;
  }
  if (/^trouve[- ]moi un restaurant pour ce soir[.!]?$/iu.test(text)) {
    pending(sql, { kind: "restaurant" });
    return "Dans quelle ville ou quel quartier cherches-tu un restaurant pour ce soir ?";
  }
  if (
    /^(?:préviens-moi si ce produit revient en stock|surveille ce vol|préviens-moi si les conditions générales de cette page|compare ces cinq appartements)/iu.test(
      text,
    )
  ) {
    const count = /^compare/iu.test(text) ? 5 : 1;
    pending(sql, { kind: "links", prompt: text, count });
    return count === 5
      ? "Envoie les cinq liens publics des annonces dans un seul message."
      : "Envoie le lien public à surveiller. Aucun suivi lancé.";
  }
  return undefined;
}
function placeOf(text: string) {
  if (
    !permitted(text) ||
    /^(?:alors|merci|apparts?|non|oui|salut|bonjour|ok|stop|parfait|thanks|yes|no)[.!]?$/iu.test(
      text,
    )
  ) {
    return undefined;
  }
  return /^(?:(?:au départ de|depuis|je pars de|à|from) )?([\p{Lu}][\p{L}-]{1,35}(?: [\p{Lu}][\p{L}-]{1,35}){0,2})[.!]?$/u.exec(
    text.replace(/^Depuis/u, "depuis").replace(/^Je pars de/u, "je pars de"),
  )?.[1];
}
// A trip awaiting a departure city is identified by its own outstanding
// flight branch. A second plan cannot overwrite it in the clarification slot.
function departure(sql: Sql, text: string, replyId?: string) {
  const place = placeOf(text);
  if (!place) {
    return undefined;
  }
  const trips = goals(sql).filter(
    (g) =>
      g.status === "active" &&
      g.until > Date.now() &&
      (replyId ? replyId === g.id : Date.now() - g.created < 15 * 60000) &&
      g.sources.some((s) => s.input.startsWith("hébergement ")) &&
      g.sources.some(
        (s) => s.input.startsWith("vols ") && !s.input.includes(" depuis "),
      ),
  );
  const explicit = /^(?:depuis |au départ de |je pars de |from )/iu.test(text);
  const target = replyId
    ? trips[0]
    : (current(sql, trips) ??
      (explicit && trips.length === 1 ? trips[0] : undefined));
  if (target) {
    return { id: target.id, place };
  }
  if (explicit && trips.length > 1) {
    return { trips };
  }
  return undefined;
}
export function resolve(sql: Sql, text: string, replyId?: string) {
  if (replyId) {
    return departure(sql, text, replyId);
  }
  const row = sql
    .exec("SELECT data,expires FROM lava_followup WHERE slot=1")
    .toArray()[0];
  if (!row || Number(row["expires"]) <= Date.now()) {
    return departure(sql, text);
  }
  const value = context.parse(JSON.parse(String(row["data"])));
  sql.exec("DELETE FROM lava_followup WHERE slot=1");
  // A legacy origin prompt is now covered by the trip's own branch.
  if (
    value.kind === "origin" ||
    /^(?:depuis |au départ de |je pars de |from )/iu.test(text)
  ) {
    return departure(sql, text);
  }
  if (value.kind === "links") {
    const links = urlsIn(text);
    if (
      !links.length ||
      links.join(" ") !== text.replaceAll(/\s+/gu, " ").trim()
    ) {
      return undefined;
    }
    if (links.length !== value.count) {
      pending(sql, value);
      return {
        message:
          "J’attends " +
          value.count +
          " lien(s) public(s) dans le même message.",
      };
    }
    const goal = naturalPlan(value.prompt + " " + text, Date.now());
    return goal
      ? { goal }
      : {
          message:
            "Lien non pris en charge. Utilise des liens HTTPS publics sans paramètres privés.",
        };
  }
  const place = placeOf(text);
  if (!place) {
    return undefined;
  }
  const goal = naturalPlan(
    "Trouve-moi un restaurant pour ce soir à " + place,
    Date.now(),
  );
  return goal ? { goal } : undefined;
}
export async function refine(
  sql: Sql,
  text: string,
  schedule: Schedule,
  origin?: { id: string; place: string },
  selectedId?: string,
) {
  const update =
    /^(?:finalement,? |plutôt |actually,? )?(?:budget |maximum |moins de |sous |under |below )/iu.test(
      text,
    )
      ? threshold(text)
      : {};
  if (!origin && !update.below) {
    return undefined;
  }
  if (!permitted(text)) {
    return undefined;
  }
  const matches = goals(sql).filter(
    (g) =>
      g.status === "active" &&
      (origin
        ? g.id === origin.id
        : g.id === selectedId && g.below !== undefined),
  );
  const [g] = matches;
  if (!g || matches.length !== 1) {
    return undefined;
  }
  const old = structuredClone(g);
  if (origin) {
    const branch = g.sources.find((s) => s.input.startsWith("vols "));
    if (!branch) {
      return undefined;
    }
    branch.input += " depuis " + origin.place;
    branch.items = [];
    restart(g, [branch]);
    g.title += " · depuis " + origin.place;
  } else {
    if (!update.below) {
      return undefined;
    }
    g.below = update.below;
    if (update.currency) {
      g.currency = update.currency;
    }
    for (const s of g.sources) {
      s.items = [];
    }
    restart(g, g.sources);
    g.title =
      g.title.split(" · plafond ")[0] +
      " · plafond " +
      g.below +
      " " +
      (g.currency ?? "");
  }
  persist(sql, g);
  try {
    await schedule(new Date(g.next), { id: g.id, next: g.next });
  } catch {
    persist(sql, old);
    return { message: "Mise à jour impossible. Ancien suivi conservé." };
  }
  logAction(sql, "Critères modifiés", g.id);
  return { message: "Suivi mis à jour · " + g.title };
}
function restart(g: Goal, sources: Goal["sources"]) {
  delete g.lease;
  delete g.notice;
  delete g.last;
  const next = Date.now() + 1500;
  g.next = g.next === next ? next + 1 : next;
  for (const source of sources) {
    source.next = g.next;
    source.attempts = 0;
    delete source.checked;
    delete source.error;
  }
}
export function splitGoals(text: string) {
  if (!permitted(text)) {
    return [];
  }
  const parts = text.split(
    /\s*(?:;|\n|[.]\s+(?:[Ee]n parallèle,? |[Aa]ussi,? |[Aa]nd |[Ee]t ))\s*/u,
  );
  if (parts.length < 2 || parts.length > 3) {
    return [];
  }
  const plans = parts
    .map((p) => naturalPlan(p, Date.now()))
    .filter((g) => g !== undefined);
  return plans.length === parts.length &&
    new Set(plans.map((g) => g.key)).size === plans.length
    ? plans
    : [];
}
