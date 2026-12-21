import { publicUrl } from "../browser.ts";
import { sensitive } from "../memory-policy.ts";
import { safeQuery } from "../routines.ts";
import { day, digest, fold, hour, type Goal, type Source } from "./state.ts";

export function urlsIn(source: string) {
  return [
    ...new Set(
      (source.match(/https?:\/\/\S+/giu) ?? []).map((u) =>
        u.replace(/[.,!)]+$/u, ""),
      ),
    ),
  ];
}
function publicInput(input: string) {
  const u = publicUrl.safeParse(input);
  return u.success && !u.data.search && !u.data.hash && input.length <= 512;
}
export function permitted(text: string) {
  return (
    text.length <= 700 &&
    !sensitive(text) &&
    !/\b(?:ne|n[’\x27])\s*[^.!?]*\b(?:pas|plus|jamais)\b|\b(?:do not|don[’\x27]t|stop|cancel|annule|arrête|forget|oublie)\b/iu.test(
      text,
    ) &&
    !/@|[«»“”"]|\b(?:ignore|never|jamais|pas de|pas un|pas une|sans recherche|ne pas|don't|do not|imagine|hypoth[ée]tique|exemple|example of)\b/iu.test(
      text,
    )
  );
}
export function threshold(text: string) {
  const m =
    /(?:moins de|sous|under|below|<|budget(?: de)?|maximum)\s*([$£€]|USD|EUR|GBP)?\s*(\d{1,3}(?:[ ,.\u202f]\d{3})+|\d+)(?:[.,](\d{1,2}))?\s*([$£€]|USD|EUR|GBP|dollars?|euros?)?/iu.exec(
      text,
    );
  if (!m?.[2]) {
    return {};
  }
  const unit = (m[1] ?? m[4] ?? "").toUpperCase();
  const currency = /USD|DOLLAR|\$/u.test(unit)
    ? "USD"
    : /EUR|€/u.test(unit)
      ? "EUR"
      : unit
        ? "GBP"
        : undefined;
  return {
    below: Number(m[2].replaceAll(/\D/gu, "") + "." + (m[3] ?? "0")),
    currency,
  };
}
function timing(t: string) {
  const recurring =
    /surveill|watch|track|monitor|previens|alert|chaque|tous les|every|daily|cette semaine|pendant|notify|suis le|suivi/u.test(
      t,
    );
  const span =
    /(?:pendant|pour|for)\s+(\d+|une?|one|a)\s+(jours?|semaines?|days?|weeks?)/u.exec(
      t,
    );
  const duration = span ? Number.parseInt(span[1] ?? "", 10) || 1 : 1;
  const days =
    span && /jour|day/u.test(span[2] ?? "") ? duration : duration * 7;
  const every =
    /(?:toutes les|every)\s+(\d+|deux|two|une|one)\s*(?:heures?|hours?|h\b)/u.exec(
      t,
    );
  const hours = every
    ? Number(every[1]) || (/two|deux/u.test(every[1] ?? "") ? 2 : 1)
    : 24;
  return {
    interval: recurring ? Math.max(1, Math.min(24, hours)) * hour : 0,
    duration: recurring ? Math.min(30, days) * day : hour,
  };
}
function modeFor(t: string, links: string[]): Goal["mode"] {
  if (/stock|taille|back in|availability/u.test(t)) {
    return "stock";
  }
  if (/conditions generales|terms (?:and|of)|cgu|cgv/u.test(t)) {
    return "terms";
  }
  if (
    links.length &&
    /\b(?:vol|flight)\b/u.test(t) &&
    !/prix|price|below|moins de|sous |under /u.test(t)
  ) {
    return "flight";
  }
  if (/prix|price|vol\b|flight|below|moins de|sous |under /u.test(t)) {
    return "prices";
  }
  return links.length === 1 ? "changes" : "compare";
}
export function plan(
  text: string,
  queries: string[],
  now: number,
): Goal | undefined {
  const links = urlsIn(text);
  if (!permitted(text) || links.some((u) => !publicInput(u))) {
    return undefined;
  }
  const tasks = [
    ...new Map(
      [...links, ...queries].map((q) => [
        links.includes(q) ? q : fold(q),
        q.trim(),
      ]),
    ).values(),
  ];
  if (!tasks.length || tasks.length > 5) {
    return undefined;
  }
  const sources: Source[] = [];
  for (const input of tasks) {
    const read = links.includes(input);
    if (
      !read &&
      (input.length > 160 ||
        !safeQuery(
          text + " vols hébergement séjour location prix tarifs garanties",
          input,
        ))
    ) {
      return undefined;
    }
    sources.push({
      kind: read ? "read" : "search",
      input,
      next: now,
      attempts: 0,
      items: [],
    });
  }
  const title =
    links
      .reduce((s, u) => s.replaceAll(u, ""), text)
      .replaceAll(/\s+/gu, " ")
      .trim()
      .slice(0, 240) || "Suivi web";
  const t = fold(title);
  const mode = modeFor(t, links);
  const size = /(?:taille|size)\s+(xxs|xs|s|m|l|xl|xxl|\d{1,2})\b/u.exec(
    t,
  )?.[1];
  const { interval, duration } = timing(t);
  const criteria = { mode, size, interval, ...threshold(title) };
  const key = digest(
    JSON.stringify([
      tasks.map((q) => (links.includes(q) ? q : fold(q))).toSorted(),
      criteria,
      duration,
    ]),
  );
  return {
    id: crypto.randomUUID(),
    created: now,
    key,
    title,
    status: "active",
    sources,
    until: now + duration,
    next: now,
    feedback: {},
    ...criteria,
  };
}

// Only extract bounded public noun phrases. All other queries use the agent tool.
export function naturalPlan(text: string, now: number) {
  if (
    !permitted(text) ||
    text.startsWith("/") ||
    /\b(?:rappelle|remind|oublie|envoie|send|book|reserve|réserve|achète)\b/iu.test(
      text,
    ) ||
    /ne .*pas|n['’].*pas|sans suivi/iu.test(text)
  ) {
    return undefined;
  }
  const links = urlsIn(text);
  const t = fold(text);
  if (links.length) {
    if (
      (links.length > 1 ||
        /taille|stock|conditions generales|toutes les \d+ h|toutes les deux heures|every (?:two|\d+) hours|significativ/u.test(
          t,
        )) &&
      /surveill|compar|previens|alert|track|watch|notify/u.test(t)
    ) {
      return plan(text, [], now);
    }
    return undefined;
  }
  if (
    !/trouve|cherche|compar|surveill|find|look for|track|watch|occupe-toi/u.test(
      t,
    )
  ) {
    return undefined;
  }
  const restaurant =
    /^trouve[- ]moi un restaurant pour ce soir à ([\p{L}-]+(?: [\p{L}-]+){0,2})[.!]?$/iu.exec(
      text,
    );
  if (restaurant?.[1]) {
    return plan(text, ["restaurant " + restaurant[1] + " ce soir"], now);
  }
  const place =
    /(?:partir|passer|voyager|trip|spend|stay)\s+(?:(?:trois|three|\d+)\s+(?:jours|days)\s+)?(?:à|au|en|in|to)\s+([\p{Lu}][\p{L}-]+(?: [\p{Lu}][\p{L}-]+)?)/u.exec(
      text,
    );
  if (place?.[1] && /surveill|watch|track/u.test(t)) {
    const period =
      text.match(
        /(?:le mois prochain|next month|en \p{L}+|in [A-Z]\w+)/u,
      )?.[0] ?? "";
    const stay = text.match(/(?:trois|three|\d+) (?:jours|days)/u)?.[0] ?? "";
    const where = [place[1], stay, period].filter(Boolean).join(" ");
    return plan(
      text,
      ["vols " + where, "hébergement " + where, "séjour " + where],
      now,
    );
  }
  const home =
    /(appartement|apartment|flat)\s+(?:à|in|sur)\s+([\p{Lu}][\p{L}-]+(?: [\p{Lu}][\p{L}-]+)?)/u.exec(
      text,
    );
  if (home && /semaine|week|surveill|watch|recherche/u.test(t)) {
    const bedrooms =
      text.match(/(?:deux|two|\d+) (?:chambres|bedrooms?)/iu)?.[0] ?? "";
    const sea = text.match(/proche de la mer|near the sea/iu)?.[0] ?? "";
    const what = [home[0], bedrooms, sea].filter(Boolean).join(" ");
    return plan(text, [what, "location " + what], now);
  }
  const shopping =
    /(macbook|ordinateur|iphone|laptop)(?: (?:air|pro|reconditionné|refurbished|\d+)){0,3}/iu.exec(
      text,
    )?.[0];
  if (shopping && threshold(text).below) {
    return plan(text, [shopping, shopping + " prix"], now);
  }
  if (/assurances? voyage|travel insurance/u.test(t) && /compar/u.test(t)) {
    const term = text.match(/assurances? voyage|travel insurance/iu)?.[0] ?? "";
    return plan(text, [term + " tarifs", term + " garanties"], now);
  }
  return undefined;
}
