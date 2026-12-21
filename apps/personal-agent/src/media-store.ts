import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";
import { z } from "zod";
import { photoTerms } from "./context-links.ts";

export const maxBytes = 4 * 1024 * 1024;
const maxFiles = 20;
const retention = 30 * 86_400_000;

const fileTypes = {
  "image/jpeg": "jpg",
  "image/png": "png",
  "image/webp": "webp",
  "application/pdf": "pdf",
};

export type Mime = keyof typeof fileTypes;
export type MediaFile = { data: Uint8Array<ArrayBuffer>; mime: Mime };
export function filename(mime: Mime) {
  return "attachment." + fileTypes[mime];
}

// Never trust the supplied filename, suffix or MIME type on its own.
export function contentType(data: Uint8Array): Mime | undefined {
  const magic = Buffer.from(data.subarray(0, 12));
  if (magic.toString("latin1", 0, 5) === "%PDF-") {
    return "application/pdf";
  }
  if (magic.toString("hex", 0, 3) === "ffd8ff") {
    return "image/jpeg";
  }
  if (magic.toString("hex", 0, 8) === "89504e470d0a1a0a") {
    return "image/png";
  }
  if (
    magic.toString("latin1", 0, 4) === "RIFF" &&
    magic.toString("latin1", 8, 12) === "WEBP"
  ) {
    return "image/webp";
  }
  return undefined;
}

function prefix(conversationId: string) {
  if (!conversationId) {
    throw new Error("Missing file owner");
  }
  return (
    "media/v1/" +
    createHash("sha256").update(conversationId).digest("hex") +
    "/"
  );
}
function key(conversationId: string, id: string) {
  return prefix(conversationId) + z.uuid().parse(id);
}
function expired(file: R2Object) {
  return file.uploaded.getTime() <= Date.now() - retention;
}

async function current(env: Cloudflare.Env, conversationId: string) {
  // Telegram processes one upload at a time for a given conversation.
  const list = await env.MEDIA.list({
    prefix: prefix(conversationId),
    limit: maxFiles + 1,
    include: ["httpMetadata", "customMetadata"],
  });
  const old = list.objects.filter(expired);
  if (old.length) {
    await env.MEDIA.delete(old.map((item) => item.key));
  }
  return list.objects.filter((item) => !old.includes(item));
}

export async function saveMedia(
  env: Cloudflare.Env,
  conversationId: string,
  id: string,
  file: { data: Uint8Array<ArrayBuffer>; mime: string },
  signal: AbortSignal,
  caption?: string,
  report?: "pdf" | "csv" | "xlsx",
) {
  const path = key(conversationId, id);
  const items = await current(env, conversationId);
  if (items.some((item) => item.key === path)) {
    return true;
  }
  if (items.length >= maxFiles) {
    return false;
  }
  signal.throwIfAborted();
  await env.MEDIA.put(path, file.data, {
    ...(report ? { customMetadata: { report } } : {}),
    ...(caption && file.mime.startsWith("image/")
      ? {
          customMetadata: {
            topics: photoTerms(conversationId, caption).join("."),
          },
        }
      : {}),
    httpMetadata: { contentType: file.mime, cacheControl: "private, no-store" },
  });
  if (signal.aborted) {
    await env.MEDIA.delete(path);
    signal.throwIfAborted();
  }
  return true;
}

export async function getMediaFile(
  env: Cloudflare.Env,
  conversationId: string,
  id: string,
): Promise<MediaFile | undefined> {
  if (!z.uuid().safeParse(id).success) {
    return undefined;
  }
  const path = key(conversationId, id);
  const file = await env.MEDIA.get(path);
  if (!file) {
    return undefined;
  }
  if (expired(file) || file.size > maxBytes) {
    await file.body.cancel();
    await env.MEDIA.delete(path);
    return undefined;
  }
  const data = new Uint8Array(await file.arrayBuffer());
  const mime = contentType(data);
  return mime && mime === file.httpMetadata?.contentType
    ? { data, mime }
    : undefined;
}

export async function listFiles(env: Cloudflare.Env, conversationId: string) {
  const items = await current(env, conversationId);
  if (!items.length) {
    return "No saved files. Send a photo or PDF up to 4 MiB.";
  }
  return [
    "Private files · 30 days · /file ID [question] · /download ID (reports) · /deletefile ID",
    ...items
      .toSorted((a, b) => b.uploaded.getTime() - a.uploaded.getTime())
      .map(
        (item) =>
          [
            item.uploaded.toISOString().slice(0, 16).replace("T", " ") + " UTC",
            item.httpMetadata?.contentType,
            Math.ceil(item.size / 1024) + " KiB",
          ].join(" · ") +
          "\n" +
          item.key.slice(prefix(conversationId).length),
      ),
  ].join("\n\n");
}

export async function deleteFile(
  env: Cloudflare.Env,
  conversationId: string,
  id: string,
) {
  await env.MEDIA.delete(key(conversationId, id));
  return "File removed if present. Existing chat text and Telegram’s copy are unchanged.";
}

export async function eraseMedia(env: Cloudflare.Env, conversationId: string) {
  const files = await env.MEDIA.list({ prefix: prefix(conversationId) });
  if (files.objects.length) {
    await env.MEDIA.delete(files.objects.map((item) => item.key));
  }
  if (files.truncated) {
    await eraseMedia(env, conversationId);
  }
}

export async function findPhoto(
  env: Cloudflare.Env,
  conversationId: string,
  text: string,
) {
  const words = photoTerms(conversationId, text);
  if (!words.length) {
    return undefined;
  }
  const matches = (await current(env, conversationId))
    .map((file) => {
      const tags = new Set(file.customMetadata?.["topics"]?.split("."));
      return { file, score: words.filter((w) => tags.has(w)).length };
    })
    .filter((m) => m.score)
    .toSorted((a, b) => b.score - a.score);
  const best = matches[0];
  if (best && best.score !== matches[1]?.score) {
    return best.file.key.slice(prefix(conversationId).length);
  }
  return undefined;
}

export async function getReport(
  env: Cloudflare.Env,
  conversationId: string,
  id: string,
) {
  if (!z.uuid().safeParse(id).success) {
    return undefined;
  }
  const file = await env.MEDIA.get(key(conversationId, id));
  if (!file) {
    return undefined;
  }
  const format = file.customMetadata?.["report"];
  if (
    expired(file) ||
    file.size > maxBytes ||
    !(format === "pdf" || format === "xlsx" || format === "csv")
  ) {
    await file.body.cancel();
    return undefined;
  }
  return {
    name: "lava." + format,
    mime: file.httpMetadata?.contentType ?? "application/octet-stream",
    data: new Uint8Array(await file.arrayBuffer()),
  };
}
