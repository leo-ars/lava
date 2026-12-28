import { createHash } from "node:crypto";
import type { Actions } from "./buttons.ts";
import type { Sql } from "./goals/state.ts";

export type VaultView = "login" | "card" | "vinted";

// Keep the storage key separate from the Telegram ID and from all browser sessions.
export function vaultScope(tenant: string) {
  return createHash("sha256")
    .update("lava-vault-v2:" + tenant)
    .digest("hex");
}
export function storeEntry(sql: Sql, id: string, value: string) {
  if (sql.exec("SELECT id FROM lava_vault").toArray().length >= 20) {
    return false;
  }
  return (
    sql
      .exec(
        "INSERT OR IGNORE INTO lava_vault VALUES (?,?) RETURNING id",
        id,
        value,
      )
      .toArray().length === 1
  );
}

// Catch obvious pastes before durable delivery, transcript recording and tool use.
// Never echo the matching value, or use part of it in a button or URL.
export function looksLikeCard(value: string) {
  return /(?:^|[^\d])(?:\d[ \u00a0.-]?){12,18}\d(?!\d)/u.test(value);
}
export function pastedSecret(text: string) {
  if (
    looksLikeCard(text) ||
    /\b(?:cvv2?|cvc2?|cryptogramme|security code|pin)\b\s*(?:est|is|es|[:=])?\s*\d{3,8}\b/iu.test(
      text,
    )
  ) {
    return "/card";
  }
  if (
    /\b(?:password|passphrase|mot de passe|mdp|phrase secrète|contraseña|otp|code de vérification|verification code)\s*(?:est\b|is\b|es\b|c['’]est\b|[:=])\s*\S|\b(?:otp|2fa|code de vérification)\s+\d{4,8}\b|https?:\/\/[^\s/]+:[^\s/]+@/iu.test(
      text,
    )
  ) {
    return "/login";
  }
  return undefined;
}

export function vaultIntent(text: string): VaultView | undefined {
  const blocked = pastedSecret(text);
  if (blocked) {
    return blocked === "/card" ? "card" : "login";
  }
  const t = text
    .normalize("NFD")
    .replaceAll(/\p{M}/gu, "")
    .trim()
    .toLowerCase();
  if (t === "/card" || t === "/carte") {
    return "card";
  }
  if (/^\/(?:coffre|vault|login)(?: vinted)?$/u.test(t)) {
    return t.endsWith(" vinted") ? "vinted" : "login";
  }
  if (
    t.startsWith("/") ||
    t.length > 400 ||
    /^(?:forwarded text:|telegram attachment)|\b(?:ne|pas|jamais|rappelle|remind|don't|do not|no quiero)\b/u.test(
      t,
    )
  ) {
    return undefined;
  }
  const manage =
    /\b(?:ajout\w*|enregistr\w*|sauvegard\w*|garde|stock\w*|memorise|utilise|supprim\w*|coffre|vault|save|add|store|remove|use|guard\w*|anad\w*)\b/u.test(
      t,
    );
  if (
    manage &&
    /\b(?:cb|carte (?:de credit|de debit|bancaire|de paiement|visa|mastercard)|credit card|debit card|payment card|tarjeta)\b/u.test(
      t,
    )
  ) {
    return "card";
  }
  if (
    /\b(?:connecte[- ](?:toi|moi)|connexion (?:sur|a)|connecter a mon compte|(?:te |me |se |peux[- ]tu |tu peux )connecter?|connexion a mon compte|log (?:me )?in|sign (?:me )?in|inicia(?:r)? sesion|conectate)\b/u.test(
      t,
    ) ||
    (manage &&
      /\b(?:identifiants?|mot de passe|credentials?|logins?|password|contrasena|coffre|vault)\b/u.test(
        t,
      ))
  ) {
    // Only a fixed shortcut can preselect a host. Never infer one from a link.
    return /\bvinted[?!. ]*$/u.test(t) && !t.includes("://")
      ? "vinted"
      : "login";
  }
  return undefined;
}

export function vaultPrompt(view: VaultView): {
  text: string;
  actions: Actions;
} {
  if (view === "card") {
    return {
      text: "💳 Ouvre le coffre pour enregistrer ou consulter une carte. Garde son numéro hors du chat. Le cryptogramme et le code PIN ne sont jamais demandés. Tu valides le paiement sur le site marchand.",
      actions: [],
    };
  }
  const vinted = view === "vinted";
  return {
    text:
      (vinted
        ? "Je peux t’aider à te connecter sur www.vinted.fr. Vérifie que c’est bien ton site."
        : "Je peux t’aider à te connecter. Ouvre le site avec /browser open https://… ou depuis ton coffre.") +
      "\n\nEnregistre ou déverrouille ton accès dans le coffre, jamais dans le chat. Sur la page de connexion, autorise le remplissage ou saisis tes identifiants dans Live View. Valide toi-même la connexion et le code éventuel, puis envoie /browser resume.",
    actions: vinted
      ? [
          [
            {
              label: "Ouvrir Vinted.fr",
              command: "/browser open https://www.vinted.fr",
            },
          ],
        ]
      : [],
  };
}
