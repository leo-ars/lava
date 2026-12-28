import { Buffer } from "node:buffer";
import { createHmac, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import { publicUrl } from "./browser.ts";
import { looksLikeCard } from "./vault.ts";

export function telegramUser(raw: string, token: string, now = Date.now()) {
  const params = new URLSearchParams(raw);
  const hash = params.get("hash");
  if (
    !hash ||
    !/^[a-f0-9]{64}$/u.test(hash) ||
    new Set(params.keys()).size !== params.size
  ) {
    return null;
  }
  params.delete("hash");
  const auth = Number(params.get("auth_date")) * 1000;
  if (!Number.isFinite(auth) || auth > now + 30000 || now - auth > 10 * 60000) {
    return null;
  }
  params.sort();
  const data = [...params].map(([key, value]) => key + "=" + value).join("\n");
  const key = createHmac("sha256", "WebAppData").update(token).digest();
  if (
    !timingSafeEqual(
      createHmac("sha256", key).update(data).digest(),
      Buffer.from(hash, "hex"),
    )
  ) {
    return null;
  }
  try {
    return z
      .object({ id: z.number().int().positive() })
      .parse(JSON.parse(params.get("user") ?? "null")).id;
  } catch {
    return null;
  }
}
const id = z.uuid();
const siteOrigin = z
  .string()
  .max(260)
  .refine((value) => {
    const parsed = publicUrl.safeParse(value);
    return parsed.success && parsed.data.origin === value;
  });
export const panelAction = z.discriminatedUnion("op", [
  z.object({
    op: z.literal("goal"),
    id,
    action: z.enum(["favorite", "hide", "clear", "pause", "resume", "stop"]),
    key: z
      .string()
      .regex(/^[a-f0-9]{24}$/u)
      .optional(),
  }),
  z.object({ op: z.literal("suggestions"), value: z.enum(["on", "off"]) }),
  z.object({ op: z.literal("autonomy"), value: z.enum(["on", "off"]) }),
  z.object({ op: z.literal("view") }),
  z
    .object({
      op: z.literal("fill"),
      origin: siteOrigin,
      login: z
        .string()
        .min(1)
        .max(512)
        .refine((v) => !looksLikeCard(v)),
      secret: z
        .string()
        .min(1)
        .max(1024)
        .refine((v) => !looksLikeCard(v)),
    })
    .strict(),
  z.object({ op: z.literal("openSite"), origin: siteOrigin }).strict(),
  z.object({
    op: z.literal("edit"),
    label: z.string().min(1).max(500),
    note: z.string().trim().min(1).max(500),
  }),
  z.object({ op: z.literal("quiet"), value: z.enum(["on", "off"]) }),
  z.object({
    op: z.literal("briefing"),
    hour: z.number().int().min(0).max(23),
  }),
  z.object({ op: z.literal("memory"), value: z.enum(["on", "off"]) }),
  z.object({
    op: z.literal("zone"),
    value: z
      .string()
      .max(64)
      .refine((zone) => {
        try {
          new Intl.DateTimeFormat("en", { timeZone: zone }).resolvedOptions();
          return true;
        } catch {
          return false;
        }
      }),
  }),
  z.object({ op: z.literal("forget"), label: z.string().min(1).max(500) }),
  z.object({
    op: z.literal("routine"),
    id,
    action: z.enum(["pause", "resume", "stop"]),
  }),
  z.object({ op: z.literal("todo"), id }),
  z.object({ op: z.literal("cancel"), id }),
  z.object({
    op: z.literal("move"),
    id,
    at: z.number().int().positive().max(8640000000000000),
  }),
  z
    .object({
      op: z.literal("vault"),
      id,
      value: z
        .string()
        .max(8208)
        .regex(/^v2\.(?:login|card)\.[A-Za-z0-9+/]{64,8192}={0,2}$/u),
    })
    .strict(),
  z.object({ op: z.literal("remove"), id }),
]);
export type PanelAction = z.infer<typeof panelAction>;
