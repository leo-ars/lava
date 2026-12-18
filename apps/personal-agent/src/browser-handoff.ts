import { EncryptJWT, jwtDecrypt } from "jose";
import { hkdfSync } from "node:crypto";
import { z } from "zod";
import { publicTelegram, telegramToken } from "./telegram-api.ts";

export const browserControlPath = "/browser-control";
export const browserTicketSeconds = 120;

const audience = "laval-browser-handoff";
const handoff = z.object({
  sub: z.string().regex(/^[a-f0-9]{64}$/u),
  jti: z.uuid(),
  guest: z.boolean(),
});

async function browserHandoffKey(env: Cloudflare.Env) {
  const token = await telegramToken(env);
  return new Uint8Array(hkdfSync("sha256", token, "", audience, 32));
}

export async function browserHandoffLink(
  env: Cloudflare.Env,
  conversationId: string,
  code: string,
) {
  const origin = URL.parse(env.BROWSER_CONTROL_ORIGIN);
  if (
    origin?.protocol !== "https:" ||
    origin.origin !== env.BROWSER_CONTROL_ORIGIN
  ) {
    return null;
  }
  const url = new URL(browserControlPath, origin);
  url.hash = await new EncryptJWT({ guest: publicTelegram })
    .setProtectedHeader({ alg: "dir", enc: "A256GCM" })
    .setAudience(audience)
    .setSubject(conversationId)
    .setJti(code)
    .setExpirationTime(`${browserTicketSeconds}s`)
    .encrypt(await browserHandoffKey(env));
  return url.href;
}

export async function readBrowserHandoff(ticket: string, env: Cloudflare.Env) {
  try {
    const { payload } = await jwtDecrypt(ticket, await browserHandoffKey(env), {
      audience,
      requiredClaims: ["exp", "sub", "jti"],
      keyManagementAlgorithms: ["dir"],
      contentEncryptionAlgorithms: ["A256GCM"],
    });
    return handoff.safeParse(payload).data;
  } catch {
    return undefined;
  }
}
