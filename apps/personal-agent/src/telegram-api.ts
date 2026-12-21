import { createHash, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import type { PanamaTelegram } from "./telegram.ts";

export const telegramWebhookPath = "/api/telegram/webhook";
export const publicTelegram = import.meta.env.MODE === "public-telegram";
export const telegramPairingStart = /^\/start ([a-f0-9-]{36})$/u;
const secretPattern = /^[A-Za-z0-9_-]{32,256}$/u;

export function telegramOrigin(env: Cloudflare.Env) {
  const url = URL.parse(env.TELEGRAM_WEBHOOK_ORIGIN);
  return url?.protocol === "https:" &&
    url.origin === env.TELEGRAM_WEBHOOK_ORIGIN
    ? url.origin
    : null;
}

export function telegramEnabled(env: Cloudflare.Env) {
  return (
    telegramOrigin(env) !== null &&
    secretPattern.test(env.TELEGRAM_WEBHOOK_SECRET)
  );
}

export function telegramBridge(env: Cloudflare.Env, conversationId?: string) {
  return env.PANAMA_TELEGRAM.getByName(conversationId ?? "owner");
}

export function telegramConversationId(userId: number) {
  return createHash("sha256").update(`public-telegram:${userId}`).digest("hex");
}

declare global {
  namespace Cloudflare {
    interface Env {
      PANAMA_TELEGRAM: DurableObjectNamespace<PanamaTelegram>;
    }
  }
}

export function verifyTelegram(
  provided: string | undefined,
  env: Cloudflare.Env,
) {
  if (!provided || !secretPattern.test(provided) || !telegramEnabled(env)) {
    return false;
  }
  return timingSafeEqual(
    createHash("sha256").update(provided).digest(),
    createHash("sha256").update(env.TELEGRAM_WEBHOOK_SECRET).digest(),
  );
}

const telegramIdentity = z
  .number()
  .int()
  .positive()
  .max(2 ** 52 - 1);
const telegramFile = z.object({
  file_id: z.string().min(1).max(512),
  file_size: z.number().int().positive().optional(),
});
const voiceNote = telegramFile.extend({
  duration: z.number().int().nonnegative(),
});
export type VoiceNote = z.infer<typeof voiceNote>;

export const telegramUpdate = z.object({
  update_id: z.number().int().nonnegative(),
  action: z
    .object({
      token: z.uuid(),
      index: z.number().int().nonnegative(),
      messageId: z.number().int().positive(),
    })
    .optional(),
  message: z
    .object({
      message_id: z.number().int().positive().optional(),
      // Use only the server-assigned id. Never trust the quoted text or sender.
      reply_to_message: z
        .object({ message_id: z.number().int().positive() })
        .optional(),
      date: z.number().int().nonnegative(),
      chat: z.object({ id: telegramIdentity, type: z.literal("private") }),
      from: z.object({
        id: telegramIdentity,
        is_bot: z.literal(false),
        language_code: z.string().max(32).optional(),
      }),
      text: z.string().trim().min(1).max(8_000).optional(),
      voice: voiceNote.optional(),
      caption: z.string().trim().max(2048).optional(),
      photo: z.array(telegramFile).min(1).max(16).optional(),
      document: telegramFile
        .extend({ mime_type: z.string().max(128).optional() })
        .optional(),
      location: z
        .object({
          latitude: z.number().min(-90).max(90),
          longitude: z.number().min(-180).max(180),
        })
        .optional(),
      // Discard the original sender and all other forwarding metadata.
      forward_origin: z.object({}).optional(),
    })
    .refine(
      ({ text, voice, photo, document, location }) =>
        [text, voice, photo, document, location].filter(Boolean).length === 1,
    )
    .transform((message) =>
      message.forward_origin && message.text
        ? { ...message, text: "Forwarded text: " + message.text }
        : message,
    ),
});
export type TelegramUpdate = z.infer<typeof telegramUpdate>;

const botResponse = z.discriminatedUnion("ok", [
  z.object({ ok: z.literal(true), result: z.unknown() }),
  z.object({
    ok: z.literal(false),
    error_code: z.number().int(),
    parameters: z
      .object({ retry_after: z.number().int().positive() })
      .optional(),
  }),
]);

export class TelegramApiError extends Error {
  readonly status: number;
  readonly retryAfter: number | undefined;

  constructor(status: number, retryAfter?: number) {
    super("Telegram API request failed.");
    this.status = status;
    this.retryAfter = retryAfter;
  }
}

type TelegramInlineKeyboard = {
  inline_keyboard: {
    text: string;
    url?: string;
    callback_data?: string;
    web_app?: { url: string };
  }[][];
};

export async function telegramToken(env: Cloudflare.Env) {
  const token = await env.TELEGRAM_BOT_TOKEN.get();
  if (!token || !/^\d+:[A-Za-z0-9_-]+$/u.test(token)) {
    throw new Error("Invalid Telegram credential.");
  }
  return token;
}

export async function telegramCall(
  env: Cloudflare.Env,
  method:
    | "answerCallbackQuery"
    | "getFile"
    | "getMe"
    | "getWebhookInfo"
    | "setWebhook"
    | "sendChatAction"
    | "sendMessage"
    | "sendPhoto"
    | "sendVoice"
    | "sendDocument",
  data:
    | FormData
    | Record<
        string,
        string | number | boolean | string[] | TelegramInlineKeyboard
      > = {},
  signal?: AbortSignal,
) {
  const timeout = AbortSignal.timeout(8_000);
  try {
    const token = await telegramToken(env);
    const form = data instanceof FormData;
    const response = await fetch(
      `https://api.telegram.org/bot${token}/${method}`,
      {
        method: "POST",
        redirect: "manual",
        ...(form ? {} : { headers: { "Content-Type": "application/json" } }),
        body: form ? data : JSON.stringify(data),
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      },
    );
    if (response.status >= 300 && response.status < 400) {
      throw new TelegramApiError(response.status);
    }
    const parsed = botResponse.parse(await response.json());
    if (!parsed.ok) {
      throw new TelegramApiError(
        parsed.error_code,
        parsed.parameters?.retry_after,
      );
    }
    return parsed.result;
  } catch (error) {
    throw error instanceof TelegramApiError ? error : new TelegramApiError(0);
  }
}

export function telegramTextChunks(text: string) {
  const chunks: string[] = [];
  let chunk = "";
  for (const character of text) {
    if (chunk.length + character.length > 4096) {
      chunks.push(chunk);
      chunk = "";
    }
    chunk += character;
  }
  if (chunk) {
    chunks.push(chunk);
  }
  return chunks;
}

export function telegramReplyText(text: string) {
  return text.replace(
    /```[\s\S]*?```|`[^`\r\n]*`|(?<![\\*])(\*{2,3})(?![\s*])([^\r\n]*?\S)\1(?!\*)/gu,
    (match, _marker: string | undefined, content: string | undefined) =>
      content ?? match,
  );
}
