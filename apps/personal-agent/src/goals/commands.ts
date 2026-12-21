import type { Actions } from "../buttons.ts";
import { settings } from "../routines.ts";
import { change, describe, start } from "./engine.ts";
import { clarify, pending, refine, resolve, splitGoals } from "./follow-up.ts";
import { naturalPlan, permitted, plan } from "./plan.ts";
import {
  activity,
  day,
  goals,
  loadGoal,
  logAction,
  shortlist,
  type Goal,
  type Schedule,
  type Sql,
} from "./state.ts";

export type Format = "csv" | "xlsx" | "pdf";
export type Answer = {
  text: string;
  actions?: Actions;
  report?: { format: Format; rows: string[][] };
};
export function formatFor(text: string): Format | undefined {
  if (
    text.startsWith("Telegram attachment") ||
    text.startsWith("/") ||
    !/(?:export|comparatif|rapport|tableau|fichier|itinéraire|liste|génère|crée|fais|prépare|envoie|make|generate|create|report|spreadsheet|itinerary|shopping list)/iu.test(
      text,
    )
  ) {
    return undefined;
  }
  if (/\b(?:excel|xlsx)\b/iu.test(text)) {
    return "xlsx";
  }
  if (/\bcsv\b/iu.test(text)) {
    return "csv";
  }
  if (/\bpdf\b/iu.test(text)) {
    return "pdf";
  }
  return undefined;
}
export function goalButtons(id: string): Actions {
  return [
    [
      { label: "Voir les résultats", command: "/goal view " + id },
      { label: "Comparer", command: "/panel" },
    ],
  ];
}
function details(g: Goal, text = describe(g)): Answer {
  const actions: Actions = [
    [
      { label: "Comparer", command: "/panel" },
      ...["pdf", "xlsx", "csv"].map((f) => ({
        label: f.toUpperCase(),
        command: "/report " + g.id + " " + f,
      })),
    ],
  ];
  const control = (label: string, op: string) => ({
    label,
    command: "/goal " + op + " " + g.id,
  });
  if (g.status === "active") {
    actions.push([control("Pause", "pause"), control("Arrêter", "stop")]);
  }
  if (g.status === "paused" || g.status === "failed") {
    actions.push([control("Reprendre", "resume"), control("Arrêter", "stop")]);
  }
  return { text, actions };
}
function report(g: Goal, format: Format): Answer {
  const rows = shortlist(g).map((i) => [
    i.title,
    i.price?.toString() ?? "",
    i.currency ?? "",
    i.detail,
    i.url,
    g.feedback[i.key] ?? "",
  ]);
  return rows.length
    ? {
        text: g.title,
        report: {
          format,
          rows: [
            ["Option", "Prix", "Devise", "Détails", "Source", "Avis"],
            ...rows,
          ],
        },
      }
    : { text: "Aucun résultat à exporter pour le moment." };
}
function suggestion(sql: Sql, text: string): Answer | undefined {
  const p = settings(sql);
  if (
    p["autonomy"] === "off" ||
    p["suggestions"] === "off" ||
    p["memory"] === "off" ||
    !permitted(text)
  ) {
    return undefined;
  }
  const m =
    /^(?:je pars|je vais voyager|i am going|i'm going) (?:au|aux|à|en|to) ([\p{Lu}][\p{L}-]{2,32})(?: (en|in) ([\p{L}]{3,10}))?(?: avec [^.!?]+| with [^.!?]+)?[.!]?$/u.exec(
      text.replace(/^Je /u, "je ").replace(/^I/u, "i"),
    );
  if (!m?.[1] || Number(p["suggestAfter"] ?? 0) > Date.now()) {
    return undefined;
  }
  const place = [m[1], m[2], m[3]].filter(Boolean).join(" ");
  sql.exec(
    "INSERT OR REPLACE INTO lava_settings VALUES('suggestAfter',?)",
    String(Date.now() + 7 * day),
  );
  logAction(sql, "Suggestion proposée");
  return {
    text:
      "Pour " +
      place +
      ", je peux comparer les vols et les hébergements. Lancer cette recherche publique ?",
    actions: [
      [
        { label: "Comparer", command: "/suggest yes " + place },
        { label: "Non merci", command: "/suggest no" },
      ],
    ],
  };
}
export async function submit(
  sql: Sql,
  g: Goal,
  schedule: Schedule,
): Promise<Answer> {
  const result = await start(sql, g, schedule);
  if (result.status === "disabled") {
    return {
      text: "Objectifs désactivés dans /panel. Aucune recherche lancée.",
    };
  }
  if (!result.goal) {
    return {
      text:
        result.status === "full"
          ? "Huit objectifs maximum. Arrête un suivi depuis /goals."
          : "Impossible de programmer la recherche.",
    };
  }
  if (result.status === "duplicate") {
    return details(
      result.goal,
      "Objectif déjà enregistré.\n" + describe(result.goal),
    );
  }
  const terms = g.sources.map((s) => "• " + s.input).join("\n");
  const trip = terms.includes("hébergement");
  if (trip) {
    pending(sql, { kind: "origin", id: g.id });
  }
  return details(
    g,
    "Je lance ces recherches en parallèle.\n" +
      terms +
      (g.interval
        ? "\n\nSuivi toutes les " +
          g.interval / 3600000 +
          " h pendant " +
          Math.round((g.until - g.created) / day) +
          " jours, dans la limite des quotas."
        : "") +
      (trip
        ? "\nPour chiffrer le transport aller-retour, précise ta ville de départ."
        : "") +
      "\nJe te préviens ici. /goals pour suivre l’avancement.",
  );
}
function list(sql: Sql): Answer {
  const all = goals(sql);
  return {
    text: all.length ? "Objectifs récents" : "Aucun objectif en cours.",
    actions: all.map((g) => [
      { label: g.title.slice(0, 46), command: "/goal view " + g.id },
    ]),
  };
}
export async function command(
  sql: Sql,
  text: string,
  schedule: Schedule,
  button = false,
): Promise<Answer | undefined> {
  if (
    text.startsWith("Telegram attachment") ||
    text.startsWith("Forwarded text:")
  ) {
    return undefined;
  }
  if (
    text === "/goals" ||
    /^(?:mes objectifs|my goals|où en est ma recherche)[ ?.!]*$/iu.test(text)
  ) {
    return list(sql);
  }
  if (text === "/activity") {
    return {
      text:
        activity(sql)
          .slice(0, 15)
          .map(
            (row) =>
              new Date(row.at).toISOString().slice(0, 16) +
              " UTC · " +
              row.action,
          )
          .join("\n") || "Aucune activité.",
    };
  }
  const [, op, id, key] = text.split(" ");
  if (text.startsWith("/goal ") && id && op) {
    const g =
      op === "view"
        ? loadGoal(sql, id)
        : await change(sql, id, op, schedule, key);
    return g ? details(g) : { text: "Commande expirée. Consulte /goals." };
  }
  if (
    text.startsWith("/report ") &&
    op &&
    (id === "csv" || id === "pdf" || id === "xlsx")
  ) {
    const g = loadGoal(sql, op);
    return g ? report(g, id) : { text: "Objectif introuvable." };
  }
  const fmt = formatFor(text);
  if (
    fmt &&
    /comparatif|résultats|shortlist|ces options|these results/iu.test(text)
  ) {
    const all = goals(sql);
    if (all.length === 1 && all[0]) {
      return report(all[0], fmt);
    }
    if (all.length > 1) {
      return list(sql);
    }
  }
  if (text.startsWith("/suggest ") && button) {
    if (op === "no" || settings(sql)["suggestions"] === "off") {
      sql.exec(
        "INSERT OR REPLACE INTO lava_settings VALUES('suggestAfter',?)",
        String(Date.now() + 30 * day),
      );
      logAction(sql, "Suggestion refusée");
      return { text: "Compris, aucune recherche lancée." };
    }
    const place = text.slice("/suggest yes ".length);
    const g = plan(
      "Voyage " + place,
      ["vols " + place, "hébergement " + place],
      Date.now(),
    );
    if (g) {
      return submit(sql, g, schedule);
    }
  }
  if (text.startsWith("/")) {
    return undefined;
  }
  return handleText(sql, text, schedule);
}
async function handleText(
  sql: Sql,
  text: string,
  schedule: Schedule,
): Promise<Answer | undefined> {
  const follow = resolve(sql, text);
  if (follow?.message) {
    return { text: follow.message };
  }
  if (follow?.goal) {
    return submit(sql, follow.goal, schedule);
  }
  const edit = await refine(
    sql,
    text,
    schedule,
    follow?.id ? { id: follow.id, place: follow.place } : undefined,
  );
  if (edit) {
    return { text: edit.message };
  }
  const parallel = splitGoals(text);
  if (parallel.length) {
    const replies = await Promise.all(
      parallel.map((g) => submit(sql, g, schedule)),
    );
    return {
      text: replies.map((r) => r.text).join("\n\n"),
      actions: [[{ label: "Mes objectifs", command: "/goals" }]],
    };
  }
  const g = naturalPlan(text, Date.now());
  if (g) {
    return submit(sql, g, schedule);
  }
  const question = clarify(sql, text);
  if (question) {
    return { text: question };
  }
  return suggestion(sql, text);
}
