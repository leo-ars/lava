import { createHash } from "node:crypto";
import PostalMime from "postal-mime";
import { z } from "zod";
import type { Actions } from "./buttons.ts";

type KV = Pick<SyncKvStorage, "get" | "put" | "delete">;
type Verification = {
  email: string;
  digest: string;
  attempts: number;
  expires: number;
};
type Draft = {
  key: string;
  code: string;
  to: string;
  from: string;
  cc: string;
  subject: string;
  text: string;
  expires: number;
};
export type Letter = {
  id: string;
  from: string;
  subject: string;
  text: string;
};
export type MailAnswer = { text: string; actions?: Actions; expires?: number };
export type MailService = {
  domain: string;
  owner?: string;
  guest: boolean;
  send: (message: EmailMessageBuilder) => Promise<EmailSendResult>;
  reserve: () => Promise<boolean>;
  register: (alias: string) => Promise<boolean>;
  active: () => boolean;
  sync: () => Promise<void>;
};
const minute = 60000;
const address = z.email().max(254);
export const mailKey = (s: string) =>
  createHash("sha256").update(s).digest("hex");
const setup =
  "Indique ton adresse personnelle avec /email moi@example.com pour recevoir le code de vérification. Elle sera visible en copie de chaque envoi.";
const expired = "Brouillon absent, remplacé ou expiré. Aucun nouvel envoi.";
const limited = "Limite d’envoi atteinte. Réessaie plus tard.";
const unsafe = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u;
function external(email: string, domain: string) {
  return (
    address.safeParse(email).success &&
    !email.toLowerCase().endsWith("@" + domain)
  );
}
export function mailTarget(to: string, domain: string) {
  const [alias, host, ...extra] = to.toLowerCase().split("@");
  return domain &&
    host === domain &&
    !extra.length &&
    alias &&
    /^[gu]-[0-9a-f]{24}$/u.test(alias)
    ? alias
    : null;
}

const clean = (s: string) =>
  s
    .replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, " ")
    .replace(/ +/gu, " ")
    .trim();
export async function parseLetter(
  raw: ReadableStream<Uint8Array>,
  size: number,
): Promise<Letter | null> {
  if (size < 1 || size > 1024 * 1024) {
    return null;
  }
  const parsed = await PostalMime.parse(raw, {
    maxNestingDepth: 8,
    maxHeadersSize: 32768,
    maxPartCount: 32,
    maxRfc822NestingDepth: 1,
  });
  const sender = parsed.from?.address;
  if (!sender || !address.safeParse(sender).success) {
    return null;
  }
  const subject = clean(parsed.subject ?? "").slice(0, 160) || "(sans objet)";
  const body = clean(parsed.text ?? "");
  const text =
    (body.length > 2600
      ? body.slice(0, 2599) + "…"
      : body || "(sans texte lisible)") +
    (parsed.attachments.length ? "\nPièces jointes ignorées." : "");
  return {
    from: sender,
    subject,
    text,
    id: mailKey(
      JSON.stringify([sender, parsed.messageId ?? [subject, text]]),
    ).slice(0, 24),
  };
}
export function incomingText(letter: Letter) {
  return (
    "📩 E-mail reçu · expéditeur non vérifié\n" +
    letter.from +
    "\n" +
    letter.subject +
    "\n\n" +
    letter.text
  );
}

export function eraseMailbox(kv: KV) {
  for (const key of ["alias", "verify", "cc", "inbox", "draft"]) {
    kv.delete("mail:" + key);
  }
}

export function expireMail(kv: KV, now: number) {
  let next = Infinity;
  for (const key of ["mail:verify", "mail:draft"]) {
    const item = kv.get<{ expires: number }>(key);
    if (item && item.expires <= now) {
      kv.delete(key);
    } else if (item) {
      next = Math.min(next, item.expires);
    }
  }
  return next;
}
export function receive(kv: KV, alias: string, letter: Letter) {
  if (kv.get("mail:alias") !== alias) {
    return "unknown";
  }
  const list = kv.get<Letter[]>("mail:inbox") ?? [];
  if (list.some((x) => x.id === letter.id)) {
    return "duplicate";
  }
  if (!quota(kv, "inbound", 40)) {
    return "full";
  }
  kv.put("mail:inbox", [letter, ...list.slice(0, 19)]);
  return "accepted";
}
function quota(kv: KV, key: string, limit: number) {
  const day = Math.floor(Date.now() / 86400000);
  const prev = kv.get<{ day: number; count: number }>("mail-limit:" + key);
  const count = prev?.day === day ? prev.count : 0;
  if (count >= limit) {
    return false;
  }
  kv.put("mail-limit:" + key, { day, count: count + 1 });
  return true;
}
export function mailPreview(kv: KV, key: string): MailAnswer | undefined {
  const draft = kv.get<Draft>("mail:draft");
  if (!draft || draft.key !== key || draft.expires <= Date.now()) {
    return undefined;
  }
  return {
    text: [
      "✉️ Brouillon · aucun envoi effectué",
      "De · " + draft.from,
      "À · " + draft.to,
      "Copie visible · " + draft.cc,
      "Objet · " + draft.subject,
      "",
      draft.text,
    ].join("\n"),
    expires: draft.expires,
    actions: [
      [
        { label: "Envoyer", command: "/send-mail " + draft.code },
        { label: "Annuler", command: "/cancel-mail " + draft.code },
      ],
    ],
  };
}

export function replyText(source: string) {
  return /^(?:réponds? au dernier (?:(?:e-?)?mail|courriel)|reply to (?:my |the )?(?:last|latest) email)\s*[:：]\s*(.+)$/isu
    .exec(source.trim())?.[1]
    ?.trim();
}
export function mailCommand(source: string) {
  if (
    /^\/(?:email|inbox|verify|send-mail|cancel-mail)(?:\s|$)/iu.test(source)
  ) {
    return source;
  }
  if (
    /^(?:quelle est (?:mon|ton) adresse (?:e-?)?mail(?: lava)?|what(?:'s| is) my lava email address)\s*[?]?$/iu.test(
      source,
    )
  ) {
    return "/email";
  }
  if (
    /^(?:(?:montre|lis)(?:-moi)? mes (?:derniers )?(?:(?:e-?)?mails|courriels)(?: lava)?|show (?:me )?my (?:latest )?(?:lava )?emails)[.!]?$/iu.test(
      source,
    )
  ) {
    return "/inbox";
  }
  return replyText(source) ? source : undefined;
}

export class Mailbox {
  private readonly kv: KV;
  private readonly service: MailService;
  constructor(kv: KV, service: MailService) {
    this.kv = kv;
    this.service = service;
  }
  private cc() {
    const { guest, domain, owner } = this.service;
    const value = guest ? this.kv.get<string>("mail:cc") : owner;
    return value && external(value, domain) ? value : undefined;
  }
  private async sender() {
    let alias = this.kv.get<string>("mail:alias");
    if (!alias) {
      alias =
        (this.service.guest ? "g-" : "u-") +
        crypto.randomUUID().replaceAll("-", "").slice(0, 24);
      if (!(await this.service.register(alias)) || !this.service.active()) {
        throw new Error("Mailbox unavailable");
      }
      this.kv.put("mail:alias", alias);
    }
    return alias + "@" + this.service.domain;
  }
  async prepare(
    key: string,
    input: { to: string; subject: string; text: string },
  ) {
    const cc = this.cc();
    if (!cc) {
      return "verification_required";
    }
    const { to, subject, text } = input;
    if (
      !external(to, this.service.domain) ||
      to.toLowerCase() === cc.toLowerCase() ||
      !subject.trim() ||
      !text.trim() ||
      subject.length > 150 ||
      text.length > 2300 ||
      unsafe.test(subject) ||
      unsafe.test(text.replaceAll("\n", ""))
    ) {
      return "invalid";
    }
    const from = await this.sender();
    if (!this.service.active() || cc !== this.cc()) {
      return "unavailable";
    }
    this.kv.put("mail:draft", {
      key,
      code: crypto.randomUUID(),
      to,
      cc,
      from,
      subject,
      text,
      expires: Date.now() + 10 * minute,
    } satisfies Draft);
    return "prepared";
  }
  private async verify(email: string) {
    if (!this.service.guest || !external(email, this.service.domain)) {
      return {
        text: "Adresse de copie invalide ou déjà gérée par le compte propriétaire.",
      };
    }
    const now = Date.now();
    if (
      (this.kv.get<number>("mail-limit:cooldown") ?? 0) > now ||
      !quota(this.kv, "verify", 3)
    ) {
      return { text: limited };
    }
    this.kv.put("mail-limit:cooldown", now + minute);
    if (!(await this.service.reserve()) || !this.service.active()) {
      return { text: limited };
    }
    const code = crypto.randomUUID().replaceAll("-", "").slice(0, 8);
    // Automatic replies to a challenge must never reach a guest mailbox.
    const from = "verify@" + this.service.domain;
    this.kv.put("mail:verify", {
      email,
      attempts: 0,
      digest: mailKey(code),
      expires: now + 10 * minute,
    } satisfies Verification);
    await this.service.sync();
    try {
      await this.service.send({
        from: { name: "Lava", email: from },
        to: email,
        subject: "Vérification de votre adresse Lava",
        text:
          "Saisissez /verify " +
          code +
          " dans votre conversation privée Lava dans les dix minutes. Vous recevrez en copie les messages que vous approuvez. Si vous n’avez rien demandé, ignorez ce message et ne partagez pas ce code.",
      });
      return {
        text: "Code envoyé. Suis les instructions de l’e-mail sous 10 minutes.",
      };
    } catch {
      return {
        text: "Envoi du code non confirmé. Vérifie ta boîte avant de réessayer.",
      };
    }
  }
  private check(code: string) {
    const v = this.kv.get<Verification>("mail:verify");
    if (!v || v.expires <= Date.now() || mailKey(code) !== v.digest) {
      if (v && v.expires > Date.now() && v.attempts < 4) {
        this.kv.put("mail:verify", { ...v, attempts: v.attempts + 1 });
      } else {
        this.kv.delete("mail:verify");
      }
      return { text: "Code invalide ou expiré." };
    }
    this.kv.delete("mail:verify");
    this.kv.delete("mail:draft");
    this.kv.put("mail:cc", v.email);
    return {
      text: "Adresse vérifiée. Tu seras en copie visible de chaque envoi.",
    };
  }
  private async decide(command: string, code: string, button: boolean) {
    const draft = this.kv.get<Draft>("mail:draft");
    if (
      !button ||
      !draft ||
      draft.code !== code ||
      draft.expires <= Date.now() ||
      this.cc() !== draft.cc ||
      draft.from !==
        this.kv.get<string>("mail:alias") + "@" + this.service.domain
    ) {
      return { text: expired };
    }
    this.kv.delete("mail:draft");
    if (command === "/cancel-mail") {
      return { text: "Brouillon annulé." };
    }
    if (
      !quota(this.kv, "send", this.service.guest ? 5 : 50) ||
      !(await this.service.reserve())
    ) {
      return { text: limited };
    }
    // Commit consumption before external delivery, including timeouts and restarts.
    await this.service.sync();
    if (!this.service.active() || draft.expires <= Date.now()) {
      return { text: expired };
    }
    try {
      const { from, to, cc, subject, text } = draft;
      await this.service.send({
        from: { name: "Lava", email: from },
        to,
        cc,
        subject,
        text,
        replyTo: from,
      });
      return {
        text:
          "Cloudflare a accepté l’envoi à " + to + " avec copie à " + cc + ".",
      };
    } catch {
      return {
        text: "Envoi non confirmé. Vérifie ta copie avant toute nouvelle tentative.",
      };
    }
  }
  async command(source: string, button = false): Promise<MailAnswer> {
    const reply = replyText(source);
    if (reply) {
      const letter = this.kv.get<Letter[]>("mail:inbox")?.[0];
      if (!letter) {
        return { text: "Aucun e-mail reçu." };
      }
      const key = crypto.randomUUID();
      const status = await this.prepare(key, {
        to: letter.from,
        subject: ("Re: " + letter.subject.replace(/^re: */iu, "")).slice(
          0,
          150,
        ),
        text: reply,
      });
      if (status === "verification_required") {
        return { text: setup };
      }
      return (
        mailPreview(this.kv, key) ?? {
          text: "Réponse impossible. Vérifie l’adresse et le texte.",
        }
      );
    }
    const [cmd, ...parts] = source.trim().split(/\s+/u);
    const arg = parts.join(" ");
    if (cmd === "/verify") {
      return this.check(arg);
    }
    if (cmd === "/send-mail" || cmd === "/cancel-mail") {
      return this.decide(cmd, arg, button);
    }
    if (cmd === "/email" && arg) {
      return this.verify(arg);
    }
    if (cmd === "/inbox") {
      const list = this.kv.get<Letter[]>("mail:inbox") ?? [];
      if (arg) {
        const item = list.find((l) => l.id === arg);
        return { text: item ? incomingText(item) : "E-mail introuvable." };
      }
      return {
        text: list.length
          ? "Derniers e-mails · expéditeurs non vérifiés"
          : "Aucun e-mail reçu.",
        actions: list.map((l) => [
          {
            label: (l.from + " · " + l.subject).slice(0, 55),
            command: "/inbox " + l.id,
          },
        ]),
      };
    }
    const cc = this.cc();
    return {
      text:
        "Ton adresse Lava\n" +
        (await this.sender()) +
        "\n\n" +
        (cc ? "Copie visible · " + cc : setup) +
        "\n/inbox · 20 derniers e-mails",
    };
  }
}
