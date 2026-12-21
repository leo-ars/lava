import {
  impliedReminder,
  routineInput,
  safeQuery,
  validRoutine,
} from "./routines.ts";

// Only complete, single-purpose requests. Leave compound turns to Flue so
// creating one reminder cannot silently discard a second request or preference.
export function directReminder(source: string, zone: string, now: number) {
  if (
    /[.!?].+|[;,:][^0-9]|\b(?:and|et|then|puis|if|si|not|jamais|without|sauf|every|chaque|unless)\b|[«»“”"@]/iu.test(
      source.trim(),
    )
  ) {
    return null;
  }
  return impliedReminder(source, zone, now);
}

export function directSearch(source: string, zone: string) {
  const match =
    /^(every day|every weekday|chaque jour|tous les jours|en semaine) (?:at|à) (\d{1,2})(?::([0-5]\d)|\s*h([0-5]\d)?|\s*(am|pm))?,? (?:search for|look up|cherche|recherche) ([\p{L}\p{N} +'-]{2,100}?)(?: and notify me of new results| et préviens-moi des nouveaux résultats)?[.!]?$/iu.exec(
      source.trim(),
    );
  const query = match?.[6]?.trim();
  if (
    !match ||
    !query ||
    !safeQuery(source, query) ||
    /\b(?:and|if|only|et|si|sauf|pour|but|every|at|à|avant|après|before|after|my|mon|ma|mes|your|me)\b/iu.test(
      query,
    )
  ) {
    return null;
  }
  const meridian = match[5]?.toLowerCase();
  const clock = Number(match[2]);
  if (meridian && (clock < 1 || clock > 12)) {
    return null;
  }
  const hour = meridian ? (clock % 12) + (meridian === "pm" ? 12 : 0) : clock;
  const input = routineInput.safeParse({
    id: crypto.randomUUID(),
    text: query,
    query,
    zone,
    hour,
    minute: Number(match[3] ?? match[4] ?? 0),
    frequency: /weekday|semaine/iu.test(match[1] ?? "") ? "weekdays" : "daily",
  });
  return input.success && validRoutine(input.data) ? input.data : null;
}

// A bare reminder has no defensible default date. Keep the turn in the
// conversation for the follow-up, but withhold tools that could invent a time.
export function missingReminderTime(source: string) {
  if (
    /^(?:au fait,? )?rappelle[- ]moi (?:de |d['’])[^.!?\d]+ demain[.!]?$/iu.test(
      source.trim(),
    )
  ) {
    return true;
  }
  const body = /^(?:please )?(?:remind me to|rappelle[- ]moi de) (.+)$/iu.exec(
    source.trim(),
  )?.[1];
  return Boolean(
    body &&
    !/\d|\b(?:today|tomorrow|tonight|next|every|in|on|before|after|at|when|morning|afternoon|evening|noon|midnight|minutes?|hours?|days?|weeks?|months?|mondays?|tuesdays?|wednesdays?|thursdays?|fridays?|saturdays?|sundays?|demain|aujourd|soir|prochain|chaque|dans|avant|après|quand|matin|midi|minuit|heures?|jours?|semaines?|mois|lundis?|mardis?|mercredis?|jeudis?|vendredis?|samedis?|dimanches?)\b|\sà\s/iu.test(
      body,
    ),
  );
}

export function directPriceWatch(source: string, zone: string) {
  const match =
    /^(?:watch|monitor|track|surveille|suis) (https:\/\/[^\s]+) (daily|every day|every weekday|tous les jours|chaque jour|en semaine) (?:at|à) (\d{1,2})(?::([0-5]\d)|\s*h([0-5]\d)?|\s*(am|pm))?[, ]+(?:(?:and )?(?:only )?(?:alert|notify|tell) me (?:only )?(?:if (?:the price|it) (?:drops |falls |goes )?)?(?:below|under)|(?:et )?(?:préviens|alerte)-moi (?:seulement )?(?:si (?:le prix|ça) (?:passe |tombe )?)?(?:sous|en dessous de)) (EUR|USD|GBP|[$£€])?\s*(\d+(?:[.,]\d{1,2})?)\s*(EUR|USD|GBP|[$£€])?[.!]?$/iu.exec(
      source.trim(),
    );
  if (!match || Boolean(match[7]) === Boolean(match[9])) {
    return null;
  }
  const unit = (match[7] ?? match[9])?.toUpperCase();
  const currency =
    unit === "€" ? "EUR" : unit === "$" ? "USD" : unit === "£" ? "GBP" : unit;
  const meridian = match[6]?.toLowerCase();
  const clock = Number(match[3]);
  if (meridian && (clock < 1 || clock > 12)) {
    return null;
  }
  const hour = meridian ? (clock % 12) + (meridian === "pm" ? 12 : 0) : clock;
  const below = Number(match[8]?.replace(",", "."));
  const input = routineInput.safeParse({
    id: crypto.randomUUID(),
    text: match[1],
    url: match[1],
    zone,
    hour,
    minute: Number(match[4] ?? match[5] ?? 0),
    below,
    currency,
    frequency: /weekday|semaine/iu.test(match[2] ?? "") ? "weekdays" : "daily",
  });
  return input.success && validRoutine(input.data) ? input.data : null;
}

export function directCheckIn(source: string, zone: string) {
  const match =
    /^(?:check[- ]in|check in with me|fais (?:le|un) point) (every day|every weekday|chaque jour|tous les jours|en semaine) (?:at|à) (\d{1,2})(?::([0-5]\d)|\s*h([0-5]\d)?|\s*(am|pm))? (?:about|on|sur) (?:mes |les |my )?(?:unfinished tasks|pending tasks|open tasks|tâches (?:en attente|inachevées|non terminées))[.!]?$/iu.exec(
      source.trim(),
    );
  if (!match) {
    return null;
  }
  const meridian = match[5]?.toLowerCase();
  const clock = Number(match[2]);
  if (meridian && (clock < 1 || clock > 12)) {
    return null;
  }
  const input = routineInput.safeParse({
    id: crypto.randomUUID(),
    zone,
    text: /^fais/iu.test(source)
      ? "Point sur les tâches en attente"
      : "Unfinished tasks",
    proactive: true,
    hour: meridian ? (clock % 12) + (meridian === "pm" ? 12 : 0) : clock,
    minute: Number(match[3] ?? match[4] ?? 0),
    frequency: /weekday|semaine/iu.test(match[1] ?? "") ? "weekdays" : "daily",
  });
  return input.success && validRoutine(input.data) ? input.data : null;
}
