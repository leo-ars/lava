export const categories = [
  "profile",
  "preferences",
  "projects",
  "history",
] as const;
export type Category = (typeof categories)[number];

export function classify(note: string): Category {
  if (
    /\b(completed|finished|booked|paid|visited|history|historique|réservé|terminé|effectué)\b|j['’]ai (?:fini|réservé|terminé)/iu.test(
      note,
    )
  ) {
    return "history";
  }
  if (
    /\b(prefer|preferences?|like|love|hate|favorite|favourite|préfère|préférences?|adore|déteste)\b|j['’]aime/iu.test(
      note,
    )
  ) {
    return "preferences";
  }
  if (
    /\b(projects?|projets?|building|working on|travaille sur|planifie|planning|launching|développe)\b/iu.test(
      note,
    )
  ) {
    return "projects";
  }
  return "profile";
}

// Block obvious credentials even in explicit Remember requests and panel edits.
export function sensitive(text: string) {
  return /(?:password|mot de passe|passphrase|api[ _-]?key|secret|iban|carte bancaire|card number|passcode|token|\b(?:cvv|cvc|otp|pin)\b|(?:\d[ -]?){13,19}|:\/\/[^/\s]+@)/iu.test(
    text.normalize("NFKC"),
  );
}

const day = 86_400_000;

export function timedNote(body: string, now: number) {
  const match =
    /^(?:for|pour|pendant)\s+(\d{1,4})\s*(minutes?|min|hours?|heures?|h|days?|jours?|weeks?|semaines?)\s*(?::|,|that\b|que\b)\s*(.*)$/iu.exec(
      body,
    );
  if (!match) {
    return { text: body };
  }
  const unit = match[2]?.toLowerCase() ?? "";
  const scale = unit.startsWith("m")
    ? 60_000
    : unit.startsWith("h")
      ? 3_600_000
      : /^(w|s)/u.test(unit)
        ? 7 * day
        : day;
  const duration = Number(match[1]) * scale;
  return { text: match[3] ?? "", expiresAt: now + duration };
}

export function inferredExpiry(note: string, now: number) {
  if (
    /\b(today|tonight|ce soir|aujourd['’]hui|for now|pour le moment|temporairement|temporarily)\b/iu.test(
      note,
    )
  ) {
    return now + day;
  }
  if (/\b(this week|cette semaine)\b/iu.test(note)) {
    return now + 7 * day;
  }
  return undefined;
}

export function literalTopic(text: string) {
  return text
    .replace(
      /^(?:(?:what I (?:said|told you) about|about|ce que je t['’]ai dit (?:sur|à propos de)|tout ce qui concerne) )?(?:(?:my|ma|mon|mes|le|la) )?/iu,
      "",
    )
    .trim();
}
