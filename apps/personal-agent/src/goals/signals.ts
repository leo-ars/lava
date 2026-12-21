import { publicUrl } from "../browser.ts";
import { fold, digest, type Goal, type Item, type Source } from "./state.ts";

type Hit = {
  url: string;
  title?: string | null | undefined;
  snippet?: string | undefined;
};
export type Result =
  | { status: "searched"; results: Hit[] }
  | { status: "read"; markdown: string; title?: string | undefined }
  | { status: "limited" | "failed" };
function canonical(raw: string) {
  const parsed = publicUrl.safeParse(raw);
  if (!parsed.success || raw.length > 512) {
    return undefined;
  }
  const u = parsed.data;
  u.hash = "";
  for (const key of [...u.searchParams.keys()]) {
    if (/^(?:utm_.*|gclid|fbclid|ref)$/iu.test(key)) {
      u.searchParams.delete(key);
    }
    if (/token|signature|password|auth|session|key/iu.test(key)) {
      return undefined;
    }
  }
  u.searchParams.sort();
  return u.href;
}
export function priceOf(text: string) {
  text = text.replaceAll(/(\d)[ \u202f\u00a0](?=\d{3}(?:\D|$))/gu, "$1");
  const matches = new Map<string, { price: number; currency: string }>();
  for (const m of text.matchAll(
    /(?:(USD|EUR|GBP|[$€£])\s*(\d[\d.,]*(?:[ \u202f]\d{3})*)|(\d[\d.,]*(?:[ \u202f]\d{3})*)\s*(USD|EUR|GBP|[$€£]))/giu,
  )) {
    const unit = (m[1] ?? m[4] ?? "").toUpperCase();
    const currency =
      unit === "$" ? "USD" : unit === "€" ? "EUR" : unit === "£" ? "GBP" : unit;
    const raw = (m[2] ?? m[3] ?? "")
      .replace(/[.,]$/u, "")
      .replaceAll(/\s|[.,](?=\d{3}(?:\D|$))/gu, "")
      .replace(",", ".");
    const price = Number(raw);
    if (price > 0) {
      matches.set(currency + price, { price, currency });
    }
  }
  return matches.size === 1 ? [...matches.values()][0] : undefined;
}
function available(text: string, size?: string) {
  return fold(text.replaceAll(/\n|[;|]/gu, " • "))
    .split(" • ")
    .some((line) => {
      if (size && !line.split(/\W+/u).includes(size)) {
        return false;
      }
      if (
        /rupture|epuise|indisponible|out of stock|sold out|unavailable|not (?:in stock|available)|plus disponible/u.test(
          line,
        )
      ) {
        return false;
      }
      return /en stock|disponible|in stock|available/u.test(line);
    });
}
function clean(value: string) {
  return value
    .replaceAll(/[\p{Cf}\p{Cc}]/gu, " ")
    .replaceAll(/https?:\/\/\S+/giu, "")
    .replaceAll(/\s+/gu, " ")
    .trim();
}
function passages(text: string, terms: boolean) {
  const lines = text
    .split(/\n+|(?<=[.!?])\s+/u)
    .map(clean)
    .filter(
      (line) =>
        line.length > 5 &&
        !/^(?:\d\d?:\d\d|copyright|last updated|mis à jour|accept cookies)/iu.test(
          line,
        ),
    );
  const clauses = lines.filter((line) =>
    /prix|price|paiement|refund|annulation|resili|résili|garantie|jour|days|oblig|droit|frais|liabil|responsab|return|renew|durée|rembours|interdit|must|collect|données|data|%|[$€£]/iu.test(
      line,
    ),
  );
  return terms
    ? clauses.length
      ? clauses
      : lines.filter((line) => line.length >= 45)
    : lines;
}
function compatible(g: Goal, text: string) {
  const goal = fold(g.title),
    found = fold(text);
  if (
    /macbook/u.test(goal) &&
    (!found.includes("macbook") ||
      /\b(?:case|coque|housse|charger|chargeur)\b/u.test(found))
  ) {
    return false;
  }
  if (
    /reconditionne|refurbished/u.test(goal) &&
    !/refurbished|reconditionne|renove|reacondicionado/u.test(found)
  ) {
    return false;
  }
  if (/(?:deux|two|2) (?:chambres|bedrooms)/u.test(goal)) {
    if (
      !/\b(?:2|deux|two|dos)\s*[- ]?(?:chambres?|beds?|bedrooms?|recamaras?|habitaciones?|br\b)/u.test(
        found,
      )
    ) {
      return false;
    }
  }
  return true;
}
function candidate(g: Goal, hit: Hit): Item[] {
  const url = canonical(hit.url);
  if (!url) {
    return [];
  }
  const title = clean(hit.title ?? "").slice(0, 140) || new URL(url).hostname;
  const detail = clean(hit.snippet ?? "").slice(0, 240);
  const price = priceOf(title + " " + detail);
  const eligible =
    !g.below ||
    Boolean(
      price &&
      price.price < g.below &&
      (!g.currency || price.currency === g.currency),
    );
  const active =
    compatible(g, title + " " + detail) &&
    eligible &&
    (g.mode !== "stock" || available(hit.snippet ?? "", g.size));
  const key = digest(url.replace(/\/$/u, ""));
  const terms = new Set(fold(g.title).match(/[\p{L}\d]{4,}/gu));
  const score =
    [...terms].filter((term) => fold(title + " " + detail).includes(term))
      .length + (price ? 5 : 0);
  const signal = JSON.stringify([key, active, price]);
  return [{ key, url, title, detail, score, active, signal, ...price }];
}
export function observe(
  g: Goal,
  s: Source,
  result: Extract<Result, { status: "read" | "searched" }>,
) {
  if (result.status === "searched") {
    s.items = result.results.slice(0, 5).flatMap((hit) => candidate(g, hit));
    return;
  }
  const lines = passages(result.markdown, g.mode === "terms");
  const baseline = digest([...new Set(lines.map(fold))].toSorted().join("\n"));
  const previous = new Set(s.lines);
  const changed = lines.filter((line) => !previous.has(digest(fold(line))));
  s.lines = lines.slice(0, 100).map((line) => digest(fold(line)));
  const old = s.baseline;
  s.baseline = baseline;
  const price = priceOf(result.markdown);
  const [item] = candidate(g, {
    url: s.input,
    title: result.title,
    snippet: result.markdown,
  });
  if (!item) {
    return;
  }
  delete item.price;
  delete item.currency;
  Object.assign(item, price);
  if (g.mode === "flight") {
    const statuses = lines
      .filter((line) =>
        /\b(?:delay(?:ed)?|retard|annul[ée]|cancell?ed|boarding|embarquement|gate|porte|on time|à l'heure|départ|arrival|arrivée|departure)\b/iu.test(
          line,
        ),
      )
      .slice(0, 5);
    item.active = price !== undefined || statuses.length > 0;
    item.signal = JSON.stringify([price, statuses.map(fold).toSorted()]);
    item.detail = statuses.join(" ").slice(0, 200) || item.detail;
  } else if (g.mode === "terms" || g.mode === "changes") {
    item.active = Boolean(lines.length);
    item.signal = baseline;
    item.detail =
      (old && old !== baseline ? "Changement détecté · " : "") +
      (changed.length ? changed : lines).join(" ").slice(0, 210);
  } else if (g.mode === "prices") {
    item.active = Boolean(
      price &&
      (!g.below || price.price < g.below) &&
      (!g.currency || price.currency === g.currency),
    );
    item.signal = JSON.stringify([item.key, price]);
  }
  s.items = [item];
}
