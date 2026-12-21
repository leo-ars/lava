import { threshold } from "./plan.ts";
import { day, fold, goals, shortlist, type Goal, type Sql } from "./state.ts";

// Only direct user interactions may change focus. A completed background
// search must never change the meaning of the next "it".
export function focus(sql: Sql, id: string | null) {
  sql.exec(
    "INSERT OR REPLACE INTO lava_goal_focus VALUES(1,?,?)",
    id,
    Date.now(),
  );
}
export function current(sql: Sql, all: Goal[]) {
  const row = sql
    .exec("SELECT id,touched FROM lava_goal_focus WHERE slot=1")
    .toArray()[0];
  if (!row || Number(row["touched"]) < Date.now() - day) {
    return undefined;
  }
  return all.find((g) => g.id === row["id"]);
}

const groups = [
  /\b(?:apparts?|appartements?|appts?|apartments?|apartamentos?|flats?|logements?|locations?|loyers?|annonces?|immobilier|rents?|rentals?|condos?)\b/u,
  /\b(?:voyages?|vols?|avions?|sejours?|billets?|flights?|trips?|airfare|hotels?)\b/u,
  /\b(?:assurances?|insurance)\b/u,
  /\b(?:ordinateur|macbooks?|laptops?)\b/u,
  /\b(?:restos?|restaurants?)\b/u,
];
const noise =
  /^(?:alors|mais|plutot|sujet|concernant|pour|avec|moi|mes|sur|des|dans|sous|moins|plus|dollars?|euros?|semaine|jours?|prix|les|tes|une|non|pas|que|qui|est|meme|donne|chercher?|recherche[s]?|trouve|suivi|options?|resultats?|point|rapport|quoi|neuf|nouveau|elles|cette|fais|peux|avoir|sont|ville|jour|hier|merci|your|what|about|results?|update|that|price|watch|the|for|and|from|this|best|find|show|status|any)$/u;
const words = (text: string) =>
  new Set(
    (fold(text).match(/[\p{L}]{3,}/gu) ?? []).filter((w) => !noise.test(w)),
  );
function score(g: Goal, terms: Set<string>, topics: RegExp[]) {
  const subject = fold(g.title + " " + g.sources.map((s) => s.input).join(" "));
  const matches = topics.filter((r) => r.test(subject));
  if (topics.length && !matches.length) {
    return 0;
  }
  const keywords = words(subject);
  return matches.length * 4 + [...terms].filter((w) => keywords.has(w)).length;
}
export function namedGoals(all: Goal[], text: string) {
  const normalized = fold(text);
  const terms = words(normalized);
  const topics = groups.filter((r) => r.test(normalized));
  const ranked = all.map((g) => ({ g, points: score(g, terms, topics) }));
  const best = Math.max(0, ...ranked.map((r) => r.points));
  if (!best) {
    return [];
  }
  const matches = ranked.filter((r) => r.points === best).map((r) => r.g);
  const active = matches.filter(
    (g) => g.status === "active" || g.status === "paused",
  );
  return active.length ? active : matches;
}

function statusRequest(text: string) {
  const t = fold(text).replace(/[?!.,…\s]+$/gu, "");
  return /^(?:alors(?:,? (?:ca donne quoi|du nouveau|des nouvelles|ca avance))?|du nouveau|ca (?:avance|donne quoi)|quoi de neuf|du neuf|des (?:news|nouvelles|resultats)|(?:tu (?:en es ou|as trouve (?:quoi|quelque chose))|t['’]en es ou|t['’]as trouve quoi)|ou (?:en est-on|on en est|en es[- ]tu|ca en est|en est ma recherche)|fais[- ]moi un point|mes recherches|status|updates?|any (?:news|updates?|results?)|how['’]s it going|what did you find|so|and now)$/u.test(
    t,
  );
}
const otherTask =
  /\b(?:images?|photos?|voix|vocaux|fichiers?|documents?|formulaire|form|ferry|navigateur|browser|passeport|passport|mot de passe|rappel|rappelle|remind|reminder|remember|retiens|oublie|alarme|todo|paiement|payment|remplis|submit|reserver|reserve|acheter|achete|book|envoie un mail)\b|https?:\/\//u;
function followUpKind(text: string) {
  const t = fold(text);
  if (otherTask.test(t)) {
    return undefined;
  }
  if (statusRequest(t)) {
    return "status";
  }
  if (
    /^(?:finalement[, ]+|plutot |actually,? )?(?:budget |maximum |moins de |sous |under |below )/u.test(
      t,
    ) &&
    threshold(text).below
  ) {
    return "budget";
  }
  if (
    /^(?:non\b|je (?:parle|parlais|voulais dire|disais)|je te parl(?:e|ais)|c['’]est (?:pour|a propos)|et\b|alors\b|des nouvelles|du nouveau|concernant\b|ou en (?:est|sont|es)|t['’]en es|tu en es|fais[- ]moi (?:un|le) point|qu['’]en est|qu[’']est.ce que tu as trouve|tu as trouve|t['’]as trouve|montre[- ]moi (?:les |tes )?resultats|what about|any (?:news|updates)|i meant|how about|status of)\b/u.test(
      t,
    )
  ) {
    return "named";
  }
  if (
    /(?:\?|^(?:pour|sur|les?|la|l['’]|mes|mon|ma|which|why|compare|explique|combien|quel|comment|pourquoi|classe|donne|affiche|montre|detaille|peux|parle|et le|favoris?|lequel))/u.test(
      t,
    )
  ) {
    return "question";
  }
  return t.split(" ").length <= 4 && groups.some((r) => r.test(t))
    ? "named"
    : undefined;
}
function topicOnly(text: string) {
  const t = fold(text)
    .replace(
      /^[\s,]*(?:(?:non|mais|et|pour|sur|du|de|l['’]|les?|la|mes|mon|ma|des|plutot|d['’]hier|alors|au sujet|concernant)[\s,]+)*/u,
      "",
    )
    .replace(/[?!.,…\s]+$/gu, "");
  return (
    t.split(" ").length <= 3 &&
    !/\b(?:quel|moins|cher|prix|meilleur|combien|pourquoi|comparer|budget)\b/u.test(
      t,
    )
  );
}
export function selectTopic(sql: Sql, text: string, replyId?: string | null) {
  const kind = followUpKind(text);
  if (!kind && !replyId) {
    return undefined;
  }
  const all = goals(sql);
  const reply = all.find((g) => g.id === replyId);
  if (replyId && !reply) {
    return { kind: "expired" as const, options: [] };
  }
  if (!all.length || otherTask.test(fold(text))) {
    return undefined;
  }
  const named = kind === "status" ? [] : namedGoals(all, text);
  // null means a quote without a live mapping. It must not implicitly edit the focused goal.
  const recent = replyId === null ? undefined : current(sql, all);
  const open = all.filter(
    (g) => g.status === "active" || g.status === "paused",
  );
  if (
    !named.length &&
    groups.some((r) => r.test(fold(text))) &&
    (kind === "budget" || kind === "named" || reply)
  ) {
    return { kind: "unknown" as const, options: open };
  }
  // An explicit correction overrides recency. A reply can break a tie.
  const target =
    named.length === 1
      ? named[0]
      : reply && (!named.length || named.includes(reply))
        ? reply
        : undefined;
  if (named.length > 1 && !target) {
    return { kind: "choose" as const, options: named };
  }
  const selected = target ?? recent;
  if (kind === "budget") {
    // A price alone may refine the current goal. An unrecognized subject
    // after the amount must never silently edit that goal.
    if (!target && /\b(?:pour|for|concernant|sur)\b/u.test(fold(text))) {
      return { kind: "unknown" as const, options: open };
    }
    return {
      kind: "budget" as const,
      goal: selected,
      options: open.filter((g) => g.below !== undefined),
    };
  }
  if (kind === "status") {
    if (selected) {
      return {
        kind: "status" as const,
        goal: selected,
        options: reply ? [] : open,
      };
    }
    return {
      kind: "overview" as const,
      options: open.length ? open : all.slice(0, 3),
    };
  }
  if (
    !target &&
    (!recent ||
      !/(?:lesquels?|laquelle|lequel|les autres|moins cher|tes resultats|tes options|plus de details|tu as trouve|tes trouvailles|quelle option|which one|cheapest|les liens|ces annonces|les offres|les resultats)/u.test(
        fold(text),
      ))
  ) {
    return undefined;
  }
  if (!selected) {
    return undefined;
  }
  if (
    (kind === "named" &&
      !/\b(?:moins cher|la moins|le moins|meilleure?|pourquoi|combien|lequel|laquelle|cheapest|which)\b/u.test(
        fold(text),
      )) ||
    topicOnly(text)
  ) {
    return { kind: "status" as const, goal: selected, options: [] };
  }
  return { kind: "question" as const, goal: selected, options: [] };
}
export function shortLabel(g: Goal) {
  const label = g.title.replace(
    /^(?:lava[, ]+)?(?:je (?:cherche|veux)|trouve[- ]moi|compare[- ]moi|surveille|je souhaite|find me|watch|compare)\s+/iu,
    "",
  );
  return label.length <= 58 ? label : label.slice(0, 55) + "…";
}
export function progress(g: Goal) {
  const labels = {
    active: "en cours",
    paused: "en pause",
    done: "terminé",
    stopped: "arrêté",
    failed: "interrompu",
  };
  const usable = g.sources.filter((s) => s.checked && !s.error).length;
  const count = shortlist(g).length;
  return (
    shortLabel(g) +
    " · " +
    labels[g.status] +
    "\n" +
    usable +
    "/" +
    g.sources.length +
    " sources lues · " +
    count +
    " résultat" +
    (count === 1 ? "" : "s") +
    " confirmé" +
    (count === 1 ? "" : "s") +
    (g.sources.some((s) => s.error === "limited") ? " · quota atteint" : "")
  );
}
