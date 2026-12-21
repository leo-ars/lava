import type { Actions } from "../buttons.ts";
import { settings } from "../routines.ts";
import { change, describe, start } from "./engine.ts";
import { clarify, refine, resolve, splitGoals } from "./follow-up.ts";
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
import {
  current,
  focus,
  progress,
  shortLabel,
  selectTopic,
  namedGoals,
} from "./topics.ts";

export type Format = "csv" | "xlsx" | "pdf";
export type Answer = {
  text: string;
  goalId?: string;
  questionFor?: string;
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
  if (!shortlist(g).length) {
    actions[0] = [{ label: "Voir le suivi", command: "/goal view " + g.id }];
  }
  return { text, actions, goalId: g.id };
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
        goalId: g.id,
        report: {
          format,
          rows: [
            ["Option", "Prix", "Devise", "Détails", "Source", "Avis"],
            ...rows,
          ],
        },
      }
    : details(g, "Aucun résultat à exporter pour le moment.\n\n" + describe(g));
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
  focus(sql, result.goal.id);
  if (result.status === "duplicate") {
    return details(
      result.goal,
      "Objectif déjà enregistré.\n" + describe(result.goal),
    );
  }
  const terms = g.sources.map((s) => "• " + s.input).join("\n");
  const trip = terms.includes("hébergement");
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
function list(sql: Sql, all = goals(sql), title = "Objectifs récents"): Answer {
  return {
    text: all.length
      ? [title, ...all.slice(0, 8).map(progress)].join("\n\n")
      : "Aucun objectif en cours.",
    actions: all
      .slice(0, 8)
      .map((g) => [{ label: shortLabel(g), command: "/goal view " + g.id }]),
  };
}
export async function command(
  sql: Sql,
  text: string,
  schedule: Schedule,
  button = false,
  replyId?: string | null,
): Promise<Answer | undefined> {
  const answer = await route(sql, text, schedule, button, replyId);
  if (answer?.goalId) {
    focus(sql, answer.goalId);
  } else if (
    !text.startsWith("/") ||
    text === "/goals" ||
    text.startsWith("/browser")
  ) {
    focus(sql, null);
  }
  if (answer) {
    // A goal interaction also ends an implicit reminder-edit window.
    sql.exec("DELETE FROM lava_work_focus");
  }
  return answer;
}

async function route(
  sql: Sql,
  text: string,
  schedule: Schedule,
  button = false,
  replyId?: string | null,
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
    const candidates = goals(sql);
    const named = namedGoals(candidates, text);
    if (replyId && !candidates.some((g) => g.id === replyId)) {
      return { text: "Ce suivi n’est plus disponible. Consulte /goals." };
    }
    if (replyId === null && !named.length && candidates.length) {
      return list(sql, candidates, "Quel objectif veux-tu exporter ?");
    }
    const target = replyId
      ? candidates.find((g) => g.id === replyId)
      : current(sql, candidates);
    const all = named.length ? named : target ? [target] : candidates;
    if (all.length === 1 && all[0]) {
      return report(all[0], fmt);
    }
    if (all.length > 1) {
      return list(sql, all, "Quel objectif veux-tu exporter ?");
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
  return handleText(sql, text, schedule, replyId);
}
async function handleText(
  sql: Sql,
  text: string,
  schedule: Schedule,
  replyId?: string | null,
): Promise<Answer | undefined> {
  const follow = replyId === null ? undefined : resolve(sql, text, replyId);
  if (follow && "trips" in follow) {
    return list(
      sql,
      follow.trips,
      "Pour quel voyage ? Choisis le suivi puis précise la ville de départ.",
    );
  }
  if (follow && "message" in follow && follow.message) {
    return { text: follow.message };
  }
  if (follow && "goal" in follow) {
    return submit(sql, follow.goal, schedule);
  }
  if (follow && "id" in follow && follow.id) {
    const edit = await refine(sql, text, schedule, {
      id: follow.id,
      place: follow.place,
    });
    if (edit) {
      return { text: edit.message, goalId: follow.id };
    }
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
  const newGoal = naturalPlan(text, Date.now());
  if (newGoal) {
    return submit(sql, newGoal, schedule);
  }
  const question = clarify(sql, text);
  if (question) {
    return { text: question };
  }
  const topic = selectTopic(sql, text, replyId);
  if (!topic) {
    return suggestion(sql, text);
  }
  if (topic.kind === "expired") {
    return { text: "Ce suivi n’est plus disponible. Consulte /goals." };
  }
  if (topic.kind === "unknown") {
    return list(
      sql,
      topic.options,
      "Je ne retrouve pas ce sujet. Voici tes suivis disponibles.",
    );
  }
  if (topic.kind === "choose") {
    return list(
      sql,
      topic.options,
      "Plusieurs suivis correspondent. Lequel veux-tu consulter ?",
    );
  }
  if (topic.kind === "overview") {
    return list(sql, topic.options, "Voici où en sont tes recherches.");
  }
  if (topic.kind === "budget") {
    const target = topic.goal;
    if (!target) {
      return list(
        sql,
        topic.options,
        "À quelle recherche appliquer ce budget ?",
      );
    }
    const edit = await refine(sql, text, schedule, undefined, target.id);
    return edit ? { text: edit.message, goalId: target.id } : details(target);
  }
  const target = topic.goal;
  if (topic.kind === "question" && shortlist(target).length) {
    return { text, questionFor: target.id, goalId: target.id };
  }
  const result = details(target);
  const others = topic.options.filter((o) => o.id !== target.id);
  if (others.length) {
    result.text +=
      "\n\nAutres suivis\n" + others.slice(0, 4).map(progress).join("\n\n");
    for (const g of others.slice(0, 4)) {
      result.actions?.push([
        { label: shortLabel(g), command: "/goal view " + g.id },
      ]);
    }
  }
  return result;
}
