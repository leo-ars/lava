import { EncryptJWT, jwtDecrypt } from "jose";
import { hkdfSync } from "node:crypto";
import { z } from "zod";
import type { BrowserPage } from "./browser-private.ts";
import { connectTarget } from "./browser-connection.ts";

const purpose = "lava-login-session-v1";
const profile = z.object({
  name: z.string().min(1).max(256),
  value: z.string().max(4096),
  domain: z.string(),
  path: z.string().startsWith("/").max(512),
  httpOnly: z.literal(true),
  secure: z.literal(true),
  expires: z.number(),
  sameSite: z.enum(["Lax", "Strict", "None"]).optional(),
});
const records = z.array(profile).min(1).max(32);
function key(tenant: string, secret: string) {
  if (!secret || secret.length < 32) {
    throw new Error("Session persistence is not configured");
  }
  return new Uint8Array(hkdfSync("sha256", secret, tenant, purpose, 32));
}

export async function sealSession(
  raw: unknown,
  tenant: string,
  secret: string,
  origin: string,
  until: number,
) {
  const host = new URL(origin).hostname;
  const items = z
    .array(z.unknown())
    .parse(raw)
    .flatMap((item) => {
      if (!item || typeof item !== "object" || "partitionKey" in item) {
        return [];
      }
      const validated = profile.safeParse(item);
      if (!validated.success || validated.data.domain !== host) {
        return [];
      }
      return [validated.data];
    });
  const result = records.safeParse(items);
  if (!result.success) {
    return undefined;
  }
  return new EncryptJWT({ origin, items: result.data })
    .setProtectedHeader({ alg: "dir", enc: "A256GCM" })
    .setSubject(tenant)
    .setAudience(purpose)
    .setExpirationTime(Math.floor(until / 1000))
    .encrypt(key(tenant, secret));
}

export async function unsealSession(
  value: string,
  tenant: string,
  secret: string,
  origin: string,
) {
  const { payload } = await jwtDecrypt(value, key(tenant, secret), {
    subject: tenant,
    audience: purpose,
    requiredClaims: ["exp"],
    keyManagementAlgorithms: ["dir"],
    contentEncryptionAlgorithms: ["A256GCM"],
  });
  if (payload["origin"] !== origin) {
    return [];
  }
  const host = new URL(origin).hostname;
  return records
    .parse(payload["items"])
    .flatMap(({ domain, expires, ...item }) =>
      domain === host && (expires === -1 || expires > Date.now() / 1000)
        ? [
            {
              ...item,
              url: origin + item.path,
              ...(expires === -1 ? {} : { expires }),
            },
          ]
        : [],
    );
}

// Explicit session opt-in only. One encrypted, host-only profile per tenant, never in the model's context.
export async function rememberSession(
  env: Cloudflare.Env,
  tenant: string,
  id: string,
  tab: BrowserPage,
  expires: number,
) {
  return connectTarget(env.BROWSER, id, tab.id, async (call) => {
    const { cookies } = z
      .object({ cookies: z.array(z.unknown()) })
      .parse(await call("Network.getCookies", { urls: [tab.origin + "/"] }));
    return sealSession(
      cookies,
      tenant,
      env.BROWSER_SESSION_KEY,
      tab.origin,
      expires,
    );
  });
}
export async function restoreSession(
  env: Cloudflare.Env,
  tenant: string,
  id: string,
  tab: BrowserPage,
  value: string,
) {
  const cookies = await unsealSession(
    value,
    tenant,
    env.BROWSER_SESSION_KEY,
    tab.origin,
  );
  if (!cookies.length) {
    return false;
  }
  await connectTarget(env.BROWSER, id, tab.id, (call) =>
    call("Network.setCookies", { cookies }),
  );
  return true;
}
