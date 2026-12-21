import { createHash } from "node:crypto";
import type { Memory } from "./memory.ts";
import { sensitive } from "./memory-policy.ts";

function normalize(value: string) {
  return value.normalize("NFD").replaceAll(/\p{M}/gu, "").toLowerCase();
}
export function topic(value: string) {
  const text = normalize(value);
  if (
    /\b(train|trains|bus|metro|avion|voiture|plane|car|velo|bike)\b/u.test(text)
  ) {
    return "Transport";
  }
  if (/\b(couloir|fenetre|aisle|window)\b/u.test(text)) {
    return "Siège";
  }
  if (/\b(french|english|spanish|francais|anglais|espagnol)\b/u.test(text)) {
    return "Langue";
  }
  return undefined;
}
// Explicit names connect one hop only. Recompute on read so expiry and deletion sever edges immediately.
function entities(entry: Memory) {
  const names = entry.note.match(/\b\p{Lu}[\p{L}-]{2,}/gu) ?? [];
  return names
    .filter(
      (n) =>
        !/^(?:Mon|Mes|Pour|The|This|Elle|Les|Nous|Auto|Remember|Lundi|Parisien)$/u.test(
          n,
        ),
    )
    .map(normalize);
}
export function linkedNotes(hits: Memory[], notes: Memory[]) {
  const names = new Set(hits.flatMap(entities));
  if (!names.size) {
    return [];
  }
  return notes
    .filter(
      (n) =>
        !sensitive(n.note) &&
        !hits.some((h) => h.label === n.label) &&
        entities(n).some((term) => names.has(term)),
    )
    .slice(0, 2);
}
export function photoQuery(text: string) {
  return (
    !sensitive(text) &&
    /\b(?:photo|image|picture|capture)\b/iu.test(text) &&
    /souviens|retrouve|montr[ée]|envoy[ée]|remember|showed|sent|last month|mois dernier/iu.test(
      text,
    )
  );
}
// R2 metadata expires and is deleted with its object. Keep no independent copy of the caption.
export function photoTerms(tenant: string, text: string) {
  if (sensitive(text)) {
    return [];
  }
  const terms = normalize(text).match(/[a-z]{4,}/gu) ?? [];
  const words = terms.filter(
    (w) =>
      !/^(?:avec|pour|dans|that|this|from|have|photo|image|picture|mois|dernier|montre|envoye|souviens|remember|sent|last|month|retrouve|showed|capture|cette|voici)$/u.test(
        w,
      ),
  );
  return [
    ...new Set(
      words.map((w) =>
        createHash("sha256")
          .update(tenant + "\n" + w.replace(/s$/u, ""))
          .digest("hex")
          .slice(0, 12),
      ),
    ),
  ].slice(0, 96);
}
