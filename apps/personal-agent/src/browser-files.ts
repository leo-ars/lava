import { Buffer } from "node:buffer";
import { z } from "zod";
import { telegramCall } from "./telegram-api.ts";

export type BrowserFile = { data: Uint8Array; mime: string };
export const fileLimit = 3 * 1024 * 1024;
const supported = [
  ["image/jpeg", "jpg", "ffd8ff"],
  ["image/png", "png", "89504e470d0a1a0a"],
  ["application/pdf", "pdf", "255044462d"],
  ["image/webp", "webp", "52494646"],
] as const;

export function safeFile({ data, mime }: BrowserFile) {
  if (!data.length || data.length > fileLimit) {
    return undefined;
  }
  const header = Buffer.from(data.subarray(0, 12)).toString("hex");
  const type = supported.find(
    ([kind, , magic]) => kind === mime && header.startsWith(magic),
  );
  if (!type || (mime === "image/webp" && !header.endsWith("57454250"))) {
    return undefined;
  }
  return { data, mime, name: "lava." + type[1] };
}

export function browserResultFile(payload: unknown) {
  const result = z
    .object({ data: z.string().max((4 * fileLimit) / 3), mime: z.string() })
    .safeParse(payload);
  if (!result.success) {
    return undefined;
  }
  return safeFile({
    data: new Uint8Array(Buffer.from(result.data.data, "base64")),
    mime: result.data.mime,
  });
}

export async function sendFile(
  env: Cloudflare.Env,
  chatId: number,
  file: BrowserFile & { name: string },
  signal?: AbortSignal,
) {
  const photo = ["image/jpeg", "image/png"].includes(file.mime);
  const form = new FormData();
  form.set("chat_id", String(chatId));
  form.set("protect_content", "true");
  form.set(
    photo ? "photo" : "document",
    new Blob([new Uint8Array(file.data)], { type: file.mime }),
    file.name,
  );
  try {
    await telegramCall(env, photo ? "sendPhoto" : "sendDocument", form, signal);
    return true;
  } catch {
    return false;
  }
}
