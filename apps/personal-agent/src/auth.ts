import { createRemoteJWKSet, jwtVerify } from "jose";

interface AccessConfig {
  ACCESS_TEAM_DOMAIN: string;
  ACCESS_AUDIENCE: string;
  OWNER_EMAIL: string;
}

const keysByIssuer = new Map<string, ReturnType<typeof createRemoteJWKSet>>();

export async function verifyOwner(token: string | null, config: AccessConfig) {
  const { ACCESS_TEAM_DOMAIN, ACCESS_AUDIENCE, OWNER_EMAIL } = config;
  if (
    !token ||
    !ACCESS_AUDIENCE ||
    !OWNER_EMAIL ||
    !/^[a-z0-9-]+\.cloudflareaccess\.com$/.test(ACCESS_TEAM_DOMAIN)
  ) {
    return null;
  }

  const issuer = `https://${ACCESS_TEAM_DOMAIN}`;
  let keySet = keysByIssuer.get(issuer);
  if (!keySet) {
    keySet = createRemoteJWKSet(new URL("/cdn-cgi/access/certs", issuer));
    keysByIssuer.set(issuer, keySet);
  }

  try {
    const { payload } = await jwtVerify(token, keySet, {
      issuer,
      audience: ACCESS_AUDIENCE,
      algorithms: ["RS256"],
      requiredClaims: ["exp", "iat", "sub", "email"],
    });

    if (
      !payload.sub ||
      typeof payload["email"] !== "string" ||
      payload["email"].toLowerCase() !== OWNER_EMAIL.toLowerCase()
    ) {
      return null;
    }

    return payload.sub;
  } catch {
    return null;
  }
}
