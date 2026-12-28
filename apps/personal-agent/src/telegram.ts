import { readSubmissionReply } from "@flue/sdk";
import { DurableObject } from "cloudflare:workers";
import { createHash } from "node:crypto";
import { z } from "zod";
import type { PanelAction } from "./panel.ts";
import {
  conversationClient,
  type ConversationObject,
} from "./agents/assistant.ts";
import {
  isBrowserConfirmation,
  isResearchCommand,
} from "./agents/chat-command.ts";
import { alarmInput, alarmMessages, parseAlarmTime } from "./alarms.ts";
import { sendFile } from "./browser-files.ts";
import { browserHandoffLink, browserTicketSeconds } from "./browser-handoff.ts";
import {
  keyboard,
  reviewActions,
  routineActions,
  resolveButton,
  type Actions,
  type Receipt,
} from "./buttons.ts";
import { photoQuery } from "./context-links.ts";
import {
  currentAlarms,
  exportConversation,
  readHistory,
} from "./conversation-storage.ts";
import { chatDelivery } from "./conversation.ts";
import { formatFor, goalButtons, type Format } from "./goals/commands.ts";
import { reportIssue } from "./issues.ts";
import {
  mailCommand,
  mailKey,
  Mailbox,
  eraseMailbox,
  expireMail,
  receive,
  mailPreview,
  incomingText,
  type Letter,
} from "./mail.ts";
import { getReport, findPhoto, saveMedia } from "./media-store.ts";
import {
  mediaInput,
  mediaCommand,
  readMedia,
  eraseMedia,
  speakReply,
  getMediaFile,
} from "./media.ts";
import { isPublicModelBudgetExhausted } from "./model.ts";
import {
  publicTelegram,
  TelegramApiError,
  telegramCall,
  telegramConversationId,
  telegramEnabled,
  telegramPairingStart,
  telegramReplyText,
  telegramTextChunks,
  telegramWebhookPath,
  type TelegramUpdate,
} from "./telegram-api.ts";
import {
  guide,
  startActions,
  welcome,
  quietRequest,
  previewButtons,
} from "./telegram-guide.ts";
import { utcDay, usageText, usageToday, allowBurst } from "./usage.ts";
import {
  vaultIntent,
  vaultPrompt,
  pastedSecret,
  type VaultView,
} from "./vault.ts";
import { transcribeVoice } from "./voice.ts";

const minute = 60_000;
const day = 24 * 60 * minute;
const pendingLimit = 30;
const publicDailyMessages = 40;
const jobPrefix = "job:";
const botProfile = z.object({ username: z.string().regex(/^\w{5,32}$/u) });
const webhookInfo = z.object({
  url: z.string(),
  pending_update_count: z.number(),
});
type Link = {
  conversationId: string;
  chatId: number;
  version: string;
  linkedAt: number;
  pairingMessageId?: number;
  pairingBot?: string;
};
type Pairing = {
  conversationId: string;
  hash: string;
  expires: number;
  bot?: string;
};
type TopicReceipt = { version: string; expires: number; goalId: string };
type Payload =
  | {
      kind: "media";
      media: NonNullable<ReturnType<typeof mediaInput>>;
      idempotencyKey: string;
      receivedAt: number;
    }
  | {
      kind: "voice";
      replyGoal?: string | null | undefined;
      incomingId?: number | undefined;
      forwarded: boolean;
      voice: NonNullable<TelegramUpdate["message"]["voice"]>;
      idempotencyKey: string;
      receivedAt: number;
    }
  | {
      kind: "input";
      replyGoal?: string | null | undefined;
      incomingId?: number | undefined;
      button?: boolean;
      photoAnswer?: string;
      text: string;
      idempotencyKey: string;
      receivedAt?: number;
    }
  | {
      kind: "reply";
      goalId?: string | undefined;
      format?: Format | undefined;
      mailKey?: string;
      photoAnswer?: string;
      submissionId: string;
      task?: boolean;
    }
  | {
      kind: "message";
      goalId?: string | undefined;
      text: string;
      download?: string;
      report?: { format: Format; rows: string[][] };
      part: number;
      browserControlUrl?: string;
      actions?: Actions;
      spoken?: boolean;
      silent?: boolean;
      openPanel?: true;
      vault?: VaultView;
      validUntil?: number;
    }
  | { kind: "export" };
type Job = {
  version: string;
  due: number;
  expires: number;
  sending?: boolean;
  payload: Payload;
};
type NextJob = Pick<Job, "due" | "payload"> & Partial<Pick<Job, "expires">>;

function messageJob(text: string, browserControlUrl?: string): NextJob {
  return {
    due: Date.now(),
    payload: {
      kind: "message",
      text,
      part: 0,
      ...(browserControlUrl ? { browserControlUrl } : {}),
    },
  };
}

function choices(
  text: string,
  actions: Actions = [],
  validUntil = Date.now() + 15 * minute,
): NextJob {
  return {
    due: Date.now(),
    payload: {
      kind: "message",
      part: 0,
      text,
      actions,

      validUntil,
    },
  };
}

export class PanamaTelegram extends DurableObject {
  #running: Promise<void> | undefined;
  #resetting = false;
  #delivery: AbortController | undefined;

  constructor(ctx: DurableObjectState, env: Cloudflare.Env) {
    super(ctx, env);
    ctx.storage.sql.exec(
      "CREATE TABLE IF NOT EXISTS telegram_updates (id INTEGER PRIMARY KEY, expires INTEGER NOT NULL)",
    );
  }

  // Route objects use a separate name prefix. Only a bound chat can accept a letter.
  mailRoute(): string | undefined {
    return this.ctx.storage.kv.get<string>("mail-route");
  }
  setMailRoute(target: string, remove = false): boolean {
    const kv = this.ctx.storage.kv;
    if (this.#link() || (this.mailRoute() && this.mailRoute() !== target)) {
      return false;
    }
    if (remove) {
      kv.delete("mail-route");
    } else {
      kv.put("mail-route", target);
    }
    return true;
  }
  #mailbox(link: Link) {
    const { EMAIL, MAIL_DOMAIN } = this.env;
    if (!EMAIL || !MAIL_DOMAIN) {
      return null;
    }
    const target = publicTelegram ? link.conversationId : "owner";
    return new Mailbox(this.ctx.storage.kv, {
      domain: MAIL_DOMAIN,
      guest: publicTelegram,
      ...(!publicTelegram && { owner: this.env.OWNER_EMAIL }),
      active: () => this.#acceptsLink(link),
      send: (message) => EMAIL.send(message),
      sync: () => this.ctx.storage.sync(),
      reserve: async () =>
        !publicTelegram ||
        (await this.env.PUBLIC_MODEL_BUDGET.getByName("mail").reserveMail()),
      register: (alias) =>
        this.env.PANAMA_TELEGRAM.getByName("route:" + alias).setMailRoute(
          target,
        ),
    });
  }
  async #forgetMail(link: Link) {
    const kv = this.ctx.storage.kv;
    const alias = kv.get<string>("mail:alias");
    if (alias) {
      await this.env.PANAMA_TELEGRAM.getByName("route:" + alias).setMailRoute(
        publicTelegram ? link.conversationId : "owner",
        true,
      );
    }
    eraseMailbox(kv);
  }
  async prepareEmail(
    conversationId: string,
    key: string,
    data: { to: string; subject: string; text: string },
  ): Promise<string> {
    const link = this.#link();
    if (!link || link.conversationId !== conversationId || this.#resetting) {
      return "unavailable";
    }
    const box = this.#mailbox(link);
    if (!box) {
      return "unavailable";
    }
    const result = await box.prepare(key, data);
    if (result === "prepared") {
      await this.#wakeAt(Date.now() + 10 * minute);
    }
    return result;
  }
  async receiveMail(alias: string, letter: Letter): Promise<boolean> {
    const link = this.#link();
    if (!link || this.#resetting) {
      return false;
    }
    await this.#wakeAt(Date.now());
    if (!this.#acceptsLink(link)) {
      return false;
    }
    const kv = this.ctx.storage.kv;
    const result = receive(kv, alias, letter);
    if (result === "accepted") {
      this.#putJob(
        "mail:" + letter.id,
        link,
        messageJob(incomingText(letter)).payload,
      );
    }
    return result === "accepted" || result === "duplicate";
  }

  #link() {
    return this.ctx.storage.kv.get<Link>("link");
  }

  #acceptsLink(link: Link | undefined) {
    const current = this.#link();
    return (
      !this.#resetting &&
      current?.version === link?.version &&
      current?.linkedAt === link?.linkedAt
    );
  }

  status(conversationId: string) {
    return {
      enabled: telegramEnabled(this.env),
      connected: this.#link()?.conversationId === conversationId,
      deliveryFailed:
        this.ctx.storage.kv.get<string>("delivery-failed") === conversationId,
    };
  }

  isLinkedUser(userId: number) {
    return this.#link()?.chatId === userId;
  }
  async panel(userId: number, action: PanelAction) {
    const link = this.#link();
    if (!link || link.chatId !== userId || this.#resetting) {
      return null;
    }
    const result = await this.env.FLUE_ASSISTANT_AGENT.getByName(
      link.conversationId,
    ).panel(action);
    return this.#acceptsLink(link) ? result : null;
  }

  async enableButtons() {
    const kv = this.ctx.storage.kv;
    if (publicTelegram || kv.get("buttons-v1") || !telegramEnabled(this.env)) {
      return;
    }
    const url = this.env.TELEGRAM_WEBHOOK_ORIGIN + telegramWebhookPath;
    const info = webhookInfo
      .extend({ allowed_updates: z.array(z.string()).optional() })
      .parse(await telegramCall(this.env, "getWebhookInfo"));
    if (info.url !== url) {
      return;
    }
    if (
      info.allowed_updates?.length &&
      !info.allowed_updates.includes("callback_query")
    ) {
      await telegramCall(this.env, "setWebhook", {
        url,
        secret_token: this.env.TELEGRAM_WEBHOOK_SECRET,
        allowed_updates: [...info.allowed_updates, "callback_query"],
        max_connections: 1,
      });
    }
    kv.put("buttons-v1", true);
  }

  async prepareLink(conversationId: string, origin: string) {
    const profile = botProfile.parse(await telegramCall(this.env, "getMe"));
    const current = webhookInfo.parse(
      await telegramCall(this.env, "getWebhookInfo"),
    );
    const webhook = `${origin}${telegramWebhookPath}`;
    if (
      profile.username.toLowerCase() !== this.env.TELEGRAM_BOT_USERNAME ||
      (current.url && current.url !== webhook)
    ) {
      return { conflict: true } as const;
    }
    if (!current.url && current.pending_update_count !== 0) {
      return { conflict: true } as const;
    }
    await telegramCall(this.env, "setWebhook", {
      url: webhook,
      secret_token: this.env.TELEGRAM_WEBHOOK_SECRET,
      allowed_updates: ["message", "callback_query"],
      max_connections: 1,
    });
    const code = crypto.randomUUID();
    const hash = createHash("sha256").update(code).digest("hex");
    if (this.#link() || this.#resetting) {
      return { conflict: true } as const;
    }
    const expires = Date.now() + 5 * minute;
    await this.#wakeAt(expires);
    this.ctx.storage.kv.put("pairing", {
      conversationId,
      hash,
      expires,
      bot: this.env.TELEGRAM_BOT_USERNAME,
    } satisfies Pairing);
    return { link: `https://t.me/${profile.username}?start=${code}` } as const;
  }

  #clearJobs() {
    const { kv } = this.ctx.storage;
    for (const [key] of kv.list({ prefix: jobPrefix })) {
      kv.delete(key);
    }
    kv.delete("pairing");
    kv.delete("erase");
    kv.delete("voiceReplies");
    for (const [k] of kv.list({ prefix: "button:" })) {
      kv.delete(k);
    }
    for (const [k] of kv.list({ prefix: "topic:" })) {
      kv.delete(k);
    }
    kv.delete("delivery-failed");
    this.#delivery?.abort();
  }

  async disconnect(conversationId: string) {
    const pairing = this.ctx.storage.kv.get<Pairing>("pairing");
    if (
      this.#link()?.conversationId === conversationId ||
      pairing?.conversationId === conversationId
    ) {
      const link = this.#link();
      if (link?.conversationId === conversationId) {
        this.ctx.storage.kv.put("reserved-chat", link.chatId);
      }
      this.ctx.storage.kv.delete("link");
      this.#clearJobs();
      await this.#running;
      if (link) {
        await this.#forgetMail(link);
      }
    }
  }

  async accept(update: TelegramUpdate) {
    const { update_id: id, message } = update;
    const bot = this.env.TELEGRAM_BOT_USERNAME;
    const receipt = `seen:update:${bot}:${id}`;
    const now = Date.now();
    const sent = message.date * 1000;
    if (
      message.chat.id !== message.from.id ||
      sent < now - day ||
      sent > now + minute
    ) {
      return true;
    }
    const conversationId = publicTelegram
      ? telegramConversationId(message.from.id)
      : null;
    if (conversationId && this.ctx.id.name !== conversationId) {
      return true;
    }
    const code =
      !publicTelegram && telegramPairingStart.exec(message.text ?? "")?.[1];
    const hash = code && createHash("sha256").update(code).digest("hex");
    const pairing = this.ctx.storage.kv.get<Pairing>("pairing");
    const link = this.#link();
    if (
      !publicTelegram &&
      !code &&
      link?.chatId !== message.chat.id &&
      this.ctx.storage.kv.get<number>("reserved-chat") !== message.chat.id
    ) {
      return false;
    }
    const canPair =
      !link &&
      pairing?.bot === bot &&
      pairing.hash === hash &&
      pairing.expires > now;
    if (
      this.#resetting ||
      (!canPair &&
        ((!link && !conversationId) ||
          (link &&
            (link.chatId !== message.chat.id ||
              sent + 999 < link.linkedAt ||
              (message.message_id !== undefined &&
                link.pairingMessageId !== undefined &&
                link.pairingBot === bot &&
                message.message_id <= link.pairingMessageId))) ||
          code))
    ) {
      return true;
    }
    await this.#wakeAt(now);
    if (
      !this.#acceptsLink(link) ||
      (canPair && this.ctx.storage.kv.get<Pairing>("pairing")?.hash !== hash)
    ) {
      return true;
    }
    const { kv } = this.ctx.storage;
    if (
      [...kv.list({ prefix: jobPrefix, limit: pendingLimit })].length >=
      pendingLimit
    ) {
      throw new Error("Lava Telegram inbox is full.");
    }
    const secret = pastedSecret(message.text ?? message.caption ?? "");
    if (secret && !update.action) {
      // Drop the original payload, including any associated attachment.
      update = {
        update_id: id,
        message: {
          date: message.date,
          chat: message.chat,
          from: message.from,
          text: secret,
        },
      };
    }
    this.#admit(
      update,
      receipt,
      now,
      link,
      conversationId,
      canPair ? pairing : undefined,
    );
    return true;
  }
  #admit(
    update: TelegramUpdate,
    receipt: string,
    now: number,
    link: Link | undefined,
    conversationId: string | null,
    pairing: Pairing | undefined,
  ) {
    const { kv } = this.ctx.storage;
    const { message, update_id: id } = update;
    const bot = this.env.TELEGRAM_BOT_USERNAME;
    this.ctx.storage.transactionSync(() => {
      if (kv.get(receipt)) {
        return;
      }
      if (update.action) {
        const { token, index, messageId } = update.action;
        const key = "button:" + token;
        const command =
          link &&
          resolveButton(
            kv.get<Receipt>(key),
            index,
            messageId,
            link.version,
            now,
          );
        if (!command || !link) {
          return;
        }
        kv.delete(key);
        message.text = command;
      }
      const privacyCommand =
        /^\/(?:export|erase|files|download|deletefile|usage|vault|login|coffre|card|carte)(?: |$)/u.test(
          message.text ?? "",
        );
      if (
        !update.action &&
        conversationId &&
        !this.#reservePublicMessage(privacyCommand, now)
      ) {
        if (link && Number(kv.get("limitNotice") ?? 0) < now) {
          kv.put("limitNotice", now + minute);
          kv.put(receipt, now + 2 * day);
          this.#putJob(
            "limit",
            link,
            messageJob(
              "Message limit reached. Try in a minute or after midnight UTC for the daily limit. See /usage.",
            ).payload,
          );
        }
        return;
      }
      kv.put(receipt, now + 2 * day);
      if (!link && conversationId) {
        link = {
          conversationId,
          chatId: message.chat.id,
          version: crypto.randomUUID(),
          linkedAt: 0,
        };
        kv.put("link", link);
      }
      if (pairing) {
        this.#linkOwner(pairing, update, now);
      } else if (link) {
        const media = mediaInput(message);
        const topic = {
          replyGoal: this.#replyGoal(message, link, now),
          incomingId: update.action ? undefined : message.message_id,
        };
        this.#putJob(`update:${bot}:${id}`, link, {
          ...(message.voice
            ? {
                kind: "voice" as const,
                voice: message.voice,
                ...topic,
                forwarded: Boolean(message.forward_origin),
              }
            : media
              ? { kind: "media" as const, media }
              : {
                  kind: "input" as const,
                  button: Boolean(update.action),
                  ...topic,
                  text:
                    message.text === "/start" &&
                    message.from.language_code?.startsWith("fr")
                      ? "/start-fr"
                      : (message.text ?? ""),
                }),
          idempotencyKey: crypto.randomUUID(),
          receivedAt: now,
        });
      }
    });
  }

  #replyGoal(message: TelegramUpdate["message"], link: Link, now: number) {
    if (!message.reply_to_message || message.forward_origin) {
      return undefined;
    }
    const reply = this.ctx.storage.kv.get<TopicReceipt>(
      "topic:" + message.reply_to_message.message_id,
    );
    return reply?.version === link.version && reply.expires > now
      ? reply.goalId
      : null;
  }

  #linkOwner(
    pairing: Pairing,
    { message, update_id: id }: TelegramUpdate,
    now: number,
  ) {
    const { kv } = this.ctx.storage;
    const link: Link = {
      conversationId: pairing.conversationId,
      chatId: message.chat.id,
      version: crypto.randomUUID(),
      linkedAt: now,
      ...(message.message_id !== undefined && {
        pairingMessageId: message.message_id,
        pairingBot: this.env.TELEGRAM_BOT_USERNAME,
      }),
    };
    kv.put("link", link);
    kv.put("reserved-chat", link.chatId);
    kv.delete("pairing");
    this.#putJob(`update:${this.env.TELEGRAM_BOT_USERNAME}:${id}`, link, {
      kind: "message",
      part: 0,
      text: "Connected to your private Lava thread. Use /help for commands. Telegram bot chats are not end-to-end encrypted.",
    });
  }

  #reservePublicMessage(privacyCommand: boolean, now: number) {
    const { kv } = this.ctx.storage;
    const key = privacyCommand ? "privacy-quota" : "message-quota";
    const today = utcDay(now);
    const quota = kv.get<{ day: number; count: number }>(key);
    const count = quota?.day === today ? quota.count : 0;
    if (!privacyCommand && !allowBurst(kv, now)) {
      return false;
    }
    if (count >= (privacyCommand ? 10 : publicDailyMessages)) {
      return false;
    }
    kv.put(key, { day: today, count: count + 1 });
    return true;
  }

  async enqueueAlarm(
    conversationId: string,
    id: string,
    payload: { text: string; silent?: boolean } | { submissionId: string },
  ) {
    const link = this.#link();
    if (
      (!publicTelegram && !telegramEnabled(this.env)) ||
      this.#resetting ||
      link?.conversationId !== conversationId
    ) {
      return;
    }
    await this.#wakeAt(Date.now());
    if (!this.#acceptsLink(link)) {
      return;
    }
    const key = `alarm:${id}`;
    this.ctx.storage.transactionSync(() => {
      if (this.ctx.storage.kv.get(`seen:${key}`)) {
        return;
      }
      this.ctx.storage.kv.put(`seen:${key}`, Date.now() + 2 * day);
      this.#putJob(
        key,
        link,
        "text" in payload
          ? {
              kind: "message",
              text: `⏰ ${payload.text}`,
              silent: payload.silent ?? false,
              goalId: id.startsWith("goal:") ? id.split(":")[1] : undefined,
              part: 0,

              actions: id.startsWith("goal:")
                ? goalButtons(id.split(":")[1] ?? "")
                : id.includes(":")
                  ? routineActions(id.split(":")[0] ?? "", false)
                  : [
                      [
                        { label: "✅ Terminé", command: "/done" },
                        { label: "💤 +15 min", command: "/snooze " + id },
                      ],
                    ],
            }
          : { kind: "reply", submissionId: payload.submissionId, task: true },
      );
    });
  }

  #putJob(id: string, link: Link, payload: Payload) {
    const now = Date.now();
    this.ctx.storage.kv.put(`${jobPrefix}${id}`, {
      version: link.version,
      due: now,
      expires: now + 15 * minute,
      payload,
    } satisfies Job);
  }

  async #wakeAt(time: number) {
    const scheduled = await this.ctx.storage.getAlarm();
    if (scheduled === null || time < scheduled) {
      await this.ctx.storage.setAlarm(time);
    }
  }

  override async alarm() {
    const { kv, sql } = this.ctx.storage;
    const now = Date.now();
    if (!publicTelegram && !telegramEnabled(this.env)) {
      this.#clearJobs();
    }
    sql.exec("DELETE FROM telegram_updates WHERE expires <= ?", now);
    for (const [key, expires] of kv.list<number>({ prefix: "seen:" })) {
      if (expires <= now) {
        kv.delete(key);
      }
    }
    for (const [k, v] of kv.list<TopicReceipt>({ prefix: "topic:" })) {
      if (v.expires <= now) {
        kv.delete(k);
      }
    }
    for (const [k, v] of kv.list<Receipt>({ prefix: "button:" })) {
      if (v.expires <= now) {
        kv.delete(k);
      }
    }
    const pairing = kv.get<Pairing>("pairing");
    if (pairing && pairing.expires <= now) {
      kv.delete("pairing");
    }
    const confirmation = kv.get<{ expires: number }>("erase");
    if (confirmation && confirmation.expires <= now) {
      kv.delete("erase");
    }
    const link = this.#link();
    const entry = [...kv.list<Job>({ prefix: jobPrefix })].toSorted(
      ([, a], [, b]) => a.due - b.due,
    )[0];
    if (entry && entry[1].due <= now && !this.#resetting && link) {
      // Arm a recovery wake-up before any I/O with an ambiguous outcome.
      await this.#wakeAt(now + minute);
      if (this.#acceptsLink(link) && kv.get(entry[0])) {
        this.#running = this.#process(entry[0], entry[1], link);
        try {
          await this.#running;
        } finally {
          this.#running = undefined;
        }
      }
    }
    const next = Math.min(
      now + day,
      expireMail(kv, Date.now()),
      kv.get<Pairing>("pairing")?.expires ?? Infinity,
      kv.get<{ expires: number }>("erase")?.expires ?? Infinity,
      ...Array.from(kv.list<Job>({ prefix: jobPrefix }), ([, { due }]) => due),
    );
    if (
      [...kv.list({ prefix: jobPrefix, limit: 1 })].length ||
      kv.get("pairing") ||
      kv.get("erase") ||
      kv.get("mail:draft") ||
      kv.get("mail:verify") ||
      [...kv.list({ prefix: "topic:", limit: 1 })].length ||
      [...kv.list({ prefix: "seen:", limit: 1 })].length ||
      sql.exec("SELECT id FROM telegram_updates LIMIT 1").toArray().length
    ) {
      await this.#wakeAt(Math.max(Date.now() + 100, next));
    }
  }

  async #process(key: string, job: Job, link: Link) {
    const { kv } = this.ctx.storage;
    const delivery = new AbortController();
    this.#delivery = delivery;
    try {
      if (
        job.version !== link.version ||
        job.expires <= Date.now() ||
        job.sending
      ) {
        throw new TelegramApiError(0);
      }
      const next = await this.#step(key, job, link, delivery.signal);
      if (kv.get(key) && !delivery.signal.aborted) {
        if (next) {
          kv.put(key, { ...job, ...next, sending: false });
        } else {
          kv.delete(key);
        }
      }
    } catch (error) {
      if (!kv.get(key) || delivery.signal.aborted) {
        return;
      }
      const retry =
        error instanceof TelegramApiError
          ? (error.retryAfter ?? (error.status === 429 ? 3 : undefined))
          : 3;
      if (retry && Date.now() + retry * 1000 < job.expires) {
        kv.put(key, { ...job, sending: false, due: Date.now() + retry * 1000 });
      } else {
        kv.delete(key);
        kv.put("delivery-failed", link.conversationId);
        reportIssue(
          "telegram",
          error instanceof TelegramApiError ? error.status : undefined,
        );
      }
    } finally {
      this.#delivery = undefined;
    }
  }

  async #typing(link: Link, signal: AbortSignal) {
    try {
      await telegramCall(
        this.env,
        "sendChatAction",
        { chat_id: link.chatId, action: "typing" },
        signal,
      );
    } catch {
      // A missing typing indicator should never delay or repeat a reply.
    }
  }

  async #step(key: string, job: Job, link: Link, signal: AbortSignal) {
    const { payload } = job;
    if (payload.kind === "message" || payload.kind === "export") {
      return this.#deliver(key, job, payload, link, signal);
    }
    if (payload.kind === "reply") {
      return this.#readReply(payload, link, signal);
    }
    if (payload.kind === "voice" || payload.kind === "media") {
      if (payload.kind === "media" && payload.media.kind === "upload") {
        this.ctx.waitUntil(this.#typing(link, signal));
      }
      const conversion =
        payload.kind === "voice"
          ? transcribeVoice(
              this.env,
              payload.voice,
              signal,
              publicTelegram,
              this.ctx.storage.kv,
            )
          : readMedia(
              this.env,
              payload.media,
              signal,
              publicTelegram,
              link.conversationId,
              payload.idempotencyKey,
              this.ctx.storage.kv,
              await this.env.FLUE_ASSISTANT_AGENT.getByName(
                link.conversationId,
              ).photoRecallEnabled(),
            );
      return conversion.then((result): NextJob => {
        if ("error" in result) {
          return messageJob(result.error);
        }
        const secret = pastedSecret(result.text);
        if (secret) {
          return {
            due: Date.now(),
            payload: {
              kind: "input",
              text: secret,
              idempotencyKey: payload.idempotencyKey,
            },
          };
        }
        return {
          due: Date.now(),
          payload: {
            kind: "input",
            ...("photoAnswer" in result &&
            typeof result.photoAnswer === "string"
              ? { photoAnswer: result.photoAnswer }
              : {}),
            text:
              payload.kind === "voice" && payload.forwarded
                ? "Telegram attachment · Forwarded voice transcript: " +
                  result.text
                : result.text,
            receivedAt: payload.receivedAt,
            ...(payload.kind === "voice"
              ? { replyGoal: payload.replyGoal, incomingId: payload.incomingId }
              : {}),
            idempotencyKey: payload.idempotencyKey,
          },
        };
      });
    }
    return this.#runCommand(key, payload, link, signal);
  }

  async #exportForm(link: Link, signal: AbortSignal) {
    const client = conversationClient(this.env, link.conversationId);
    const agent = this.env.FLUE_ASSISTANT_AGENT.getByName(link.conversationId);
    const timeout = AbortSignal.any([signal, AbortSignal.timeout(7_000)]);
    const form = new FormData();
    const json = await exportConversation(
      client,
      await agent.exportRecords(),
      timeout,
    );
    if (json === null) {
      return null;
    }
    form.set("chat_id", String(link.chatId));
    form.set(
      "document",
      new Blob([json], { type: "application/json" }),
      "lava-conversation.json",
    );

    return form;
  }

  async #sendReport(
    link: Link,
    title: string,
    report: { format: Format; rows: string[][] },
    signal: AbortSignal,
  ) {
    const { documentFile } = await import("./documents.ts");
    const file = documentFile(report.format, title, report.rows);
    const saved = await saveMedia(
      this.env,
      link.conversationId,
      crypto.randomUUID(),
      file,
      signal,
      undefined,
      report.format,
    ).catch(() => false);
    const sent = await sendFile(this.env, link.chatId, file, signal);
    if (!sent) {
      return messageJob(
        "Envoi non confirmé. " +
          (saved
            ? "Copie privée dans /files."
            : "Relance l’export si nécessaire."),
      );
    }
    return saved
      ? undefined
      : messageJob("Fichier envoyé sans copie privée. Vérifie /files.");
  }
  async #downloadReport(link: Link, id: string, signal: AbortSignal) {
    const file = await getReport(this.env, link.conversationId, id);
    if (!file) {
      return messageJob("Rapport indisponible ou expiré.");
    }
    return (await sendFile(this.env, link.chatId, file, signal))
      ? undefined
      : messageJob("Envoi non confirmé.");
  }
  async #speak(link: Link, text: string, signal: AbortSignal) {
    const { kv } = this.ctx.storage;
    if (!kv.get("voiceReplies")) {
      return false;
    }
    try {
      return await speakReply(
        this.env,
        link.chatId,
        text,
        signal,
        publicTelegram,
        kv,
      );
    } catch {
      return false;
    }
  }
  async #deliver(
    key: string,
    job: Job,
    payload: Extract<Payload, { kind: "message" | "export" }>,
    link: Link,
    signal: AbortSignal,
  ): Promise<NextJob | undefined> {
    const { kv } = this.ctx.storage;
    const form =
      payload.kind === "export" ? await this.#exportForm(link, signal) : null;
    if (payload.kind === "export" && !form) {
      return messageJob("The conversation is too large for a single export.");
    }
    signal.throwIfAborted();
    // Telegram send methods have no idempotency key. Do not replay an ambiguous send.
    kv.put(key, { ...job, sending: true });
    await this.ctx.storage.sync();
    if (payload.kind === "message") {
      if (payload.download) {
        return this.#downloadReport(link, payload.download, signal);
      }
      if (payload.report) {
        return this.#sendReport(link, payload.text, payload.report, signal);
      }
      if (payload.spoken && (await this.#speak(link, payload.text, signal))) {
        return undefined;
      }
      const chunks = telegramTextChunks(payload.text);
      const text = chunks[payload.part];
      if (text) {
        const token = crypto.randomUUID();
        const origin = payload.openPanel
          ? this.env.BROWSER_CONTROL_ORIGIN
          : undefined;
        const show =
          (payload.openPanel ?? Boolean(payload.actions?.length)) &&
          payload.part === chunks.length - 1;
        const sent = await telegramCall(
          this.env,
          "sendMessage",
          {
            chat_id: link.chatId,
            text,
            disable_web_page_preview: true,
            disable_notification: payload.silent ?? false,
            ...(show
              ? {
                  reply_markup: keyboard(
                    payload.actions ?? [],
                    token,
                    origin,
                    payload.vault,
                  ),
                  protect_content: true,
                }
              : {}),
            ...(payload.browserControlUrl && payload.part === 0
              ? {
                  protect_content: true,
                  reply_markup: {
                    inline_keyboard: [
                      [
                        {
                          text: "Open Live View",
                          url: payload.browserControlUrl,
                        },
                      ],
                    ],
                  },
                }
              : {}),
          },
          signal,
        );
        this.#bindMessage(sent, link, payload, show, token);
      }
      if (payload.part + 1 < chunks.length) {
        return {
          due: Date.now() + 1_000,
          payload: { ...payload, part: payload.part + 1 },
        };
      }
    } else if (form) {
      await telegramCall(this.env, "sendDocument", form, signal);
    }
    return undefined;
  }

  #rememberTopic(messageId: number, link: Link, goalId: string) {
    if (this.#acceptsLink(link)) {
      this.ctx.storage.kv.put("topic:" + messageId, {
        version: link.version,
        expires: Date.now() + 2 * day,
        goalId,
      } satisfies TopicReceipt);
    }
  }
  #bindMessage(
    sent: unknown,
    link: Link,
    payload: Extract<Payload, { kind: "message" }>,
    show: boolean,
    token: string,
  ) {
    const { kv } = this.ctx.storage;
    if (
      this.#acceptsLink(link) &&
      (payload.goalId || (show && payload.actions?.length))
    ) {
      const messageId = z
        .object({ message_id: z.number().int() })
        .parse(sent).message_id;
      if (payload.goalId) {
        this.#rememberTopic(messageId, link, payload.goalId);
      }
      if (show && payload.actions?.length) {
        kv.put("button:" + token, {
          actions: payload.actions,
          version: link.version,
          expires: payload.validUntil ?? Date.now() + 15 * minute,
          messageId,
        } satisfies Receipt);
      }
    }
  }
  async #readReply(
    payload: Extract<Payload, { kind: "reply" }>,
    link: Link,
    signal: AbortSignal,
  ): Promise<NextJob> {
    const client = conversationClient(this.env, link.conversationId);
    const timeout = AbortSignal.any([signal, AbortSignal.timeout(7_000)]);
    const history = await readHistory(client, 50, timeout);
    const settlement = history?.settlements.find(
      ({ submissionId }) => submissionId === payload.submissionId,
    );
    if (!history || !settlement) {
      return { due: Date.now() + 2_000, payload };
    }
    if (
      payload.mailKey &&
      !payload.task &&
      !payload.photoAnswer &&
      !payload.goalId
    ) {
      const preview = mailPreview(this.ctx.storage.kv, payload.mailKey);
      if (preview) {
        return choices(preview.text, preview.actions, preview.expires);
      }
    }
    if (settlement.outcome !== "completed") {
      if (payload.photoAnswer) {
        return messageJob(telegramReplyText(payload.photoAnswer));
      }
      if (publicTelegram && isPublicModelBudgetExhausted(settlement.error)) {
        return messageJob(
          "Lava has reached today’s AI limit. Try again after midnight UTC. /help, /memory, and /export still work.",
        );
      }
      return messageJob(
        payload.task
          ? "Lava couldn’t finish the scheduled task."
          : "Lava couldn’t finish that reply.",
      );
    }
    const id = settlement.answeredBySubmissionId ?? payload.submissionId;
    const reply = readSubmissionReply(
      {
        messages: history.messages.filter(
          ({ submissionId }) => submissionId === id,
        ),
        settlements: history.settlements,
      },
      id,
    );
    if (payload.goalId) {
      const job = messageJob(
        telegramReplyText(reply.text) ||
          "Aucune réponse disponible pour ce suivi. Consulte /goals.",
      );
      if (job.payload.kind === "message") {
        job.payload.goalId = payload.goalId;
      }
      return job;
    }
    // A photo never authorizes a pending form, even if a label contains a command.
    if (payload.photoAnswer) {
      return messageJob(
        telegramReplyText(reply.text.trim() || payload.photoAnswer),
      );
    }
    const approval = /\/confirm-(browser|form)\s+([0-9a-f-]{36})/iu.exec(
      reply.text,
    );
    const kind = approval?.[1],
      code = approval?.[2];
    if (!payload.task && kind && code) {
      const draft = await this.env.FLUE_ASSISTANT_AGENT.getByName(
        link.conversationId,
      ).reviewDraft(kind, code, false);
      if (draft) {
        const context = telegramReplyText(reply.text)
          .replace(approval[0], "")
          .trim();
        return choices(
          context +
            "\n\n🔎 Action à valider\n" +
            draft.review +
            "\n\nAucune action avant confirmation.",
          reviewActions(kind, code),
          draft.expires,
        );
      }
    }
    return this.#formatReply(payload, reply.text);
  }
  async #formatReply(
    payload: Extract<Payload, { kind: "reply" }>,
    text: string,
  ) {
    const job = messageJob(
      `${payload.task ? "Scheduled task:\n" : ""}${telegramReplyText(text) || "Lava finished without a visible reply."}`,
    );
    if (
      payload.format &&
      job.payload.kind === "message" &&
      text.trim() &&
      !text.trim().endsWith("?")
    ) {
      const { table } = await import("./documents.ts");
      const rows = table(text);
      if (rows.length) {
        job.payload.report = { format: payload.format, rows };
        job.payload.text = "Document";
        return job;
      }
    }
    if (
      !payload.task &&
      job.payload.kind === "message" &&
      !/https?:|\/\w|\d{5}|Telegram attachment/u.test(text) &&
      text.length < 750
    ) {
      job.payload.spoken = true;
    }
    return job;
  }

  async #menu(
    payload: Extract<Payload, { kind: "input" }>,
    link: Link,
    agent: DurableObjectStub<ConversationObject>,
  ) {
    const { text } = payload;
    const discard = /^\/(discard|edit)-(form|browser) ([a-f0-9-]{36})$/u.exec(
      text,
    );
    if (discard?.[2] && discard[3]) {
      const removed = await agent.reviewDraft(discard[2], discard[3], true);
      return messageJob(
        !removed
          ? "Action expirée ou déjà traitée."
          : discard[1] === "edit"
            ? "Brouillon annulé. Indique les changements souhaités pour en préparer un nouveau."
            : "Action annulée.",
      );
    }
    if (text === "/done") {
      return messageJob("✅ Rappel terminé.");
    }
    if (text.startsWith("/snooze ")) {
      const previous = (await agent.alarms(50)).recent.find(
        (a) => a.id === text.slice(8) && a.outcome === "reminded",
      );
      if (!previous) {
        return messageJob("Rappel introuvable.");
      }
      const result = await agent.createAlarm({
        kind: "reminder",
        text: previous.text,
        id: payload.idempotencyKey,
        dueAt: Date.now() + 900000,
      });
      return messageJob(
        result === "scheduled"
          ? "⏰ Reporté de 15 minutes."
          : "Report impossible.",
      );
    }
    if (text === "/panel") {
      return {
        due: Date.now(),
        payload: {
          kind: "message" as const,
          part: 0,
          openPanel: true as const,
          text: "🔥 Mon espace Lava · Mémoire, rappels, missions et coffre-fort",
        },
      };
    }
    if (text === "/missions") {
      const items = (await agent.exportRecords()).routines;
      return choices(
        items
          .map(
            (r, i) =>
              `${i + 1}. ${r.text} · ${r.paused ? "Pause" : new Date(r.next).toISOString()}`,
          )
          .join("\n") || "Aucune mission.",
        items.slice(0, 8).map((r, i) =>
          (routineActions(r.id, r.paused)[0] ?? []).map((b) => ({
            command: b.command,
            label: i + 1 + " · " + b.label,
          })),
        ),
      );
    }
    const mission = /^\/routine (stop|pause|resume) ([0-9a-f-]{36})$/u.exec(
      text,
    );
    if (mission?.[2]) {
      return choices(
        await agent.changeRoutine(
          mission[2],
          mission[1] === "stop"
            ? "stop"
            : mission[1] === "pause"
              ? "pause"
              : "resume",
        ),
      );
    }
    return this.#guide(text, link, agent);
  }
  async #guide(
    text: string,
    link: Link,
    agent: DurableObjectStub<ConversationObject>,
  ) {
    const hours = quietRequest(text);
    if (hours) {
      return messageJob(await agent.quiet(hours.start, hours.end));
    }
    if (text.startsWith("/quiet")) {
      return messageJob(
        "Use /quiet 22-08 to silence routine alerts at night, or /quiet off.",
      );
    }
    if (text === "/start" || text === "/start-fr") {
      return choices(
        welcome(text === "/start-fr"),
        startActions(text === "/start-fr"),
      );
    }
    if (text === "/usage") {
      return messageJob(
        usageText(
          await agent.usage(),
          usageToday(this.ctx.storage.kv),
          publicTelegram,
          publicDailyMessages,
        ),
      );
    }
    if (text === "/voice on" || text === "/voice off") {
      const on = text.endsWith("on");
      this.ctx.storage.kv.put("voiceReplies", on);
      return messageJob(
        on
          ? "Voice replies enabled for short answers in English and Spanish. Other replies use text."
          : "Text replies enabled.",
      );
    }
    if (text === "/help") {
      return choices(guide, [
        [
          { label: "🧠 Mémoire", command: "/memory" },
          { label: "⏰ Alarmes", command: "/alarms" },
          { label: "Missions", command: "/missions" },
        ],
      ]);
    }
    if (/^\/browser(?:\s|$)/u.test(text)) {
      return this.#browserCommand(text, agent, link.conversationId);
    }
    return undefined;
  }
  async #lists(
    text: string,
    agent: DurableObjectStub<ConversationObject>,
    client: ReturnType<typeof conversationClient>,
    timeout: AbortSignal,
  ) {
    if (text === "/memory") {
      const notes = await agent.savedMemory();
      return choices(
        notes.map(({ label, note }) => `${label}: ${note}`).join("\n") ||
          "No saved notes.",
      );
    }
    if (text === "/alarms") {
      const { upcoming, recent } = await currentAlarms(agent, client, timeout);
      return choices(
        [
          "Upcoming alarms",
          ...upcoming.map(
            (alarm) =>
              `${new Date(alarm.dueAt).toISOString()} — ${alarm.text}\n/cancel ${alarm.id}`,
          ),
          "Recent alarms",
          ...recent.map(({ outcome, result, text: label }) =>
            outcome === "completed" && result
              ? `${result.status}: ${label}\n${result.summary}`
              : `${outcome}: ${label}`,
          ),
        ].join("\n"),
        upcoming.slice(0, 8).map((a) => [
          {
            label: "Annuler · " + a.text.slice(0, 30),
            command: "/cancel " + a.id,
          },
        ]),
      );
    }
    if (text.startsWith("/cancel ")) {
      const id = z.uuid().safeParse(text.slice(8).trim());
      return messageJob(
        id.success && (await agent.cancelAlarm(id.data))
          ? "Alarm canceled."
          : "That alarm is no longer available to cancel.",
      );
    }
    return undefined;
  }
  async #assistantInput(
    payload: Extract<Payload, { kind: "input" }>,
    agent: DurableObjectStub<ConversationObject>,
    link: Link,
  ) {
    let { text } = payload;
    if (text.startsWith("/download ")) {
      const download = text.slice(10).trim();
      return {
        due: Date.now(),
        payload: { kind: "message", text: "", part: 0, download },
      } satisfies NextJob;
    }
    if (
      !text.startsWith("Telegram attachment · ") &&
      (!text.startsWith("/") ||
        /^\/(?:goals?|activity|report|suggest)(?: |$)/u.test(text))
    ) {
      const answer = await agent.goalCommand(
        text,
        Boolean(payload.button),
        payload.replyGoal,
      );
      if (answer) {
        if (answer.goalId && payload.incomingId) {
          this.#rememberTopic(payload.incomingId, link, answer.goalId);
        }
        if (answer.questionFor) {
          return { questionFor: answer.questionFor };
        }
        const job = choices(answer.text, answer.actions);
        if (job.payload.kind === "message") {
          job.payload.goalId = answer.goalId;
        }
        if (answer.report && job.payload.kind === "message") {
          job.payload.report = answer.report;
        }
        return job;
      }
    }
    if (
      !text.startsWith("/") &&
      !text.startsWith("Telegram attachment") &&
      photoQuery(text) &&
      (await agent.photoRecallEnabled())
    ) {
      const photo = await findPhoto(this.env, link.conversationId, text);
      if (!photo) {
        return messageJob(
          "Je ne retrouve pas de photo unique dans les 30 derniers jours. Consulte /files ou renvoie-la.",
        );
      }
      text = "/file " + photo + " " + text;
    }
    return text;
  }
  async #runCommand(
    key: string,
    payload: Extract<Payload, { kind: "input" }>,
    link: Link,
    signal: AbortSignal,
  ): Promise<NextJob | undefined> {
    const { kv } = this.ctx.storage;
    const client = conversationClient(this.env, link.conversationId);
    const agent = this.env.FLUE_ASSISTANT_AGENT.getByName(link.conversationId);

    const vault = vaultIntent(payload.text);
    if (vault) {
      return {
        due: Date.now(),
        payload: {
          kind: "message",
          part: 0,
          openPanel: true,
          vault,
          ...vaultPrompt(vault),
        },
      };
    }
    const resolved = await this.#assistantInput(payload, agent, link);
    if (typeof resolved !== "string") {
      if ("questionFor" in resolved) {
        return this.#sendTurn(
          payload,
          link,
          payload.text,
          signal,
          resolved.questionFor,
        );
      }
      return resolved;
    }
    let text = resolved;
    const mail = mailCommand(text);
    if (mail) {
      const box = this.#mailbox(link);
      if (!box) {
        return messageJob("L’adresse e-mail Lava n’est pas encore activée.");
      }
      const result = await box.command(mail, payload.button);
      return choices(result.text, result.actions, result.expires);
    }
    if (/^\/(?:file|files|deletefile)(?:\s|$)/u.test(text)) {
      const answer = await mediaCommand(
        this.env,
        link.conversationId,
        text,
        signal,
        publicTelegram,
        kv,
      );
      if (!answer?.startsWith("Telegram attachment · ")) {
        return messageJob(
          answer ?? "Use /files, /file ID question or /deletefile ID.",
        );
      }
      text = answer;
    }
    if (
      (!text.startsWith("/") && !text.startsWith("Telegram attachment · ")) ||
      /^\/lava-(?:confirm|keep)-day /u.test(text)
    ) {
      const reviewed = await agent.reviewWork(text);
      if (reviewed) {
        const preview = previewButtons(reviewed);
        return preview
          ? choices(preview.text, preview.actions, Date.now() + 5 * minute)
          : messageJob(reviewed);
      }
    }
    if (
      /^\/browser (?:screenshot|download|upload|tabs|tab|remember|forget|restore)\b/u.test(
        text,
      )
    ) {
      return this.#browserUtility(key, text, agent, link, signal);
    }
    const timeout = AbortSignal.any([signal, AbortSignal.timeout(7_000)]);
    const menu =
      (await this.#menu(payload, link, agent)) ??
      (await this.#lists(text, agent, client, timeout));
    if (menu) {
      return menu;
    }
    if (/^\/(?:export|erase)(?: |$)/u.test(text)) {
      return this.#privacyCommand(key, text, link);
    }
    if (
      publicTelegram &&
      text.startsWith("/") &&
      !isResearchCommand(text) &&
      !isBrowserConfirmation(text)
    ) {
      return this.#publicReminder(payload, link.conversationId);
    }
    return this.#sendTurn(payload, link, text, timeout);
  }
  async #sendTurn(
    payload: Extract<Payload, { kind: "input" }>,
    link: Link,
    text: string,
    timeout: AbortSignal,
    questionFor?: string,
  ): Promise<NextJob> {
    const client = conversationClient(this.env, link.conversationId);
    const { idempotencyKey } = payload;
    const receipt = await client.send({
      message: chatDelivery(text, idempotencyKey, questionFor),
      idempotencyKey,
      signal: timeout,
    });
    timeout.throwIfAborted();
    this.ctx.waitUntil(this.#typing(link, timeout));
    return {
      due: Date.now(),
      payload: {
        kind: "reply",
        submissionId: receipt.submissionId,
        goalId: questionFor,
        ...(formatFor(text) ? { format: formatFor(text) } : {}),
        mailKey: mailKey(text),
        ...(payload.photoAnswer ? { photoAnswer: payload.photoAnswer } : {}),
      },
    };
  }

  #privacyCommand(key: string, text: string, link: Link) {
    const { kv } = this.ctx.storage;
    if (text === "/export") {
      return messageJob(
        "The export contains your Lava conversation, notes, alarms, missions and to-dos. It excludes the separate mailbox, vault entries, login sessions and media files. To send a copy to Telegram, use /export confirm.",
      );
    }
    if (text === "/export confirm") {
      return { due: Date.now(), payload: { kind: "export" as const } };
    }
    if (text === "/erase") {
      const code = crypto.randomUUID();
      kv.put("erase", {
        code,
        expires: Date.now() + 5 * minute,
        version: link.version,
      });
      return messageJob(
        `To erase your Lava conversation, notes, mailbox, vault, stored files, to-dos, routines and alarms, send /erase ${code} within five minutes. This does not delete your Telegram history.`,
      );
    }
    if (text.startsWith("/erase ")) {
      return this.#confirmErase(key, text, link);
    }
    return messageJob("Use /export or /erase.");
  }

  async #browserUtility(
    key: string,
    text: string,
    agent: DurableObjectStub<ConversationObject>,
    link: Link,
    signal: AbortSignal,
  ) {
    const upload = /^\/browser upload \d+ ([0-9a-f-]{36}) /u.exec(text);
    const file = upload?.[1]
      ? await getMediaFile(this.env, link.conversationId, upload[1])
      : undefined;
    if (upload && !file) {
      return messageJob("File not found. See /files.");
    }
    signal.throwIfAborted();
    const kv = this.ctx.storage.kv;
    const job = kv.get<Job>(key);
    if (!job || !this.#acceptsLink(link)) {
      return undefined;
    }
    kv.put(key, { ...job, sending: true });
    await this.ctx.storage.sync();
    try {
      const result = await agent.browserUtility(text, file);
      if (result.file && !signal.aborted && this.#acceptsLink(link)) {
        const sent = await sendFile(this.env, link.chatId, result.file, signal);
        return sent
          ? undefined
          : messageJob(
              "Could not verify file delivery. Check the chat before retrying.",
            );
      }
      return messageJob(result.text ?? result.status);
    } catch {
      return messageJob(
        "I couldn’t verify the browser action. Check the page before trying again.",
      );
    }
  }

  async #browserCommand(
    text: string,
    agent: DurableObjectStub<ConversationObject>,
    conversationId: string,
  ) {
    const target = /^\/browser open (https:\/\/\S{1,2040})$/iu.exec(text)?.[1];
    if (target) {
      const result = await agent.openBrowserPage(target);
      return result.startsWith("Page opened")
        ? choices(result, [[{ label: "Prendre la main", command: "/browser" }]])
        : messageJob(result);
    }
    if (text === "/browser") {
      const handoff = await agent.issueBrowserHandoff();
      if (handoff.status !== "ready") {
        return this.#browserStatus(handoff.status);
      }
      const expires = Date.now() + browserTicketSeconds * 1000;
      const url = await browserHandoffLink(
        this.env,
        conversationId,
        handoff.code,
      );
      if (!url) {
        return messageJob("Browser takeover is unavailable.");
      }
      return {
        ...messageJob(
          "Open this one-time link within two minutes. Enter credentials only on the site in Live View. When finished, close that tab and send /browser resume. Use /browser close to end the session.",
          url,
        ),
        expires,
      };
    }
    if (text !== "/browser resume" && text !== "/browser close") {
      return messageJob(
        "Use /browser open https://example.com, /browser, /browser resume, or /browser close.",
      );
    }
    const { status } = await agent.browserControl(
      text.endsWith("resume") ? "resume" : "close",
    );
    return this.#browserStatus(status);
  }

  #browserStatus(status: string) {
    switch (status) {
      case "resumed":
        return messageJob("Lava has control again. Tell me what to do next.");
      case "closed":
        return messageJob("Browser closed.");
      case "no_session":
        return messageJob("There’s no active browser. Ask me to open a site.");
      case "handoff_pending":
        return messageJob(
          "Close Live View and wait until its one-minute link expires, then send /browser resume again.",
        );
      case "busy":
        return messageJob(
          "Lava is using the browser. Try again when it finishes.",
        );
      default:
        return messageJob("Couldn’t control the browser. Try again.");
    }
  }

  async #publicReminder(
    { text, receivedAt, idempotencyKey }: Extract<Payload, { kind: "input" }>,
    conversationId: string,
  ) {
    const command = /^\/remind[ \t]+(.+)$/u.exec(text)?.[1];
    if (!command) {
      return messageJob(
        "Use /help for available commands, or /remind in 20m Check the oven to schedule a reminder.",
      );
    }
    const time = parseAlarmTime(command);
    if (!time || receivedAt === undefined) {
      return messageJob(
        "Use /remind in 20m Check the oven, or supply an ISO timestamp with a UTC offset.",
      );
    }
    const alarm = alarmInput.safeParse({
      id: idempotencyKey,
      kind: "reminder",
      text: time.text,
      dueAt: time.delay ? receivedAt + time.delay : time.absolute,
    });
    if (!alarm.success || alarm.data.dueAt > receivedAt + 30 * day) {
      return messageJob(
        "Choose a time within 30 days and reminder text up to 500 characters.",
      );
    }
    const result = await this.env.FLUE_ASSISTANT_AGENT.getByName(
      conversationId,
    ).createAlarm(alarm.data);
    return messageJob(
      result === "scheduled"
        ? `Reminder set for ${new Date(alarm.data.dueAt).toISOString()}.`
        : alarmMessages[result],
    );
  }

  async #confirmErase(key: string, text: string, link: Link) {
    const { kv } = this.ctx.storage;
    const confirmation = kv.get<{
      code: string;
      expires: number;
      version: string;
    }>("erase");
    if (
      !confirmation ||
      confirmation.version !== link.version ||
      confirmation.expires <= Date.now() ||
      text !== `/erase ${confirmation.code}`
    ) {
      return messageJob(
        "That confirmation is invalid or expired. Send /erase to start again.",
      );
    }
    this.#resetting = true;
    try {
      kv.delete("erase");
      await this.ctx.storage.sync();
      if (!kv.get(key)) {
        return messageJob("Erasure was canceled.");
      }
      await this.#forgetMail(link);
      await eraseMedia(this.env, link.conversationId);
      await this.env.FLUE_ASSISTANT_AGENT.getByName(
        link.conversationId,
      ).eraseConversation();
      kv.delete("voiceReplies");
      kv.delete("lava-usage");
      if (kv.get(key)) {
        for (const [other] of kv.list({ prefix: jobPrefix })) {
          if (other !== key) {
            kv.delete(other);
          }
        }
        for (const [k] of kv.list({ prefix: "button:" })) {
          kv.delete(k);
        }
        kv.delete("delivery-failed");
        kv.put("link", { ...link, linkedAt: Date.now() });
      }
      return messageJob(
        "Erased your Lava conversation, notes, mailbox, vault, stored files, to-dos, routines and alarms. Telegram history remains.",
      );
    } catch {
      return messageJob("Couldn’t confirm erasure. Use /erase to try again.");
    } finally {
      this.#resetting = false;
    }
  }
}
