import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { verifyOwner } from "../src/auth.ts";

const config = {
  ACCESS_TEAM_DOMAIN: "test.cloudflareaccess.com",
  ACCESS_AUDIENCE: "panama",
  OWNER_EMAIL: "owner@example.com",
};
const issuer = `https://${config.ACCESS_TEAM_DOMAIN}`;
const { publicKey, privateKey } = await generateKeyPair("RS256");

function token(
  email: string,
  audience = config.ACCESS_AUDIENCE,
  expires: number | string = "5m",
) {
  return new SignJWT({ email })
    .setProtectedHeader({ alg: "RS256", kid: "access-test" })
    .setIssuer(issuer)
    .setAudience(audience)
    .setSubject("owner-subject")
    .setIssuedAt()
    .setExpirationTime(expires)
    .sign(privateKey);
}

beforeAll(async () => {
  const jwk = { ...(await exportJWK(publicKey)), kid: "access-test" };
  vi.stubGlobal("fetch", () => Promise.resolve(Response.json({ keys: [jwk] })));
});
afterAll(() => vi.unstubAllGlobals());

describe("Cloudflare Access owner", () => {
  it("accepts a valid owner assertion and returns its stable subject", async () => {
    await expect(
      verifyOwner(await token("Owner@example.com"), config),
    ).resolves.toBe("owner-subject");
  });

  it("rejects another user, a different audience, expired assertions, and missing configuration", async () => {
    const checks = await Promise.all([
      verifyOwner(await token("other@example.com"), config),
      verifyOwner(await token(config.OWNER_EMAIL, "another-app"), config),
      verifyOwner(
        await token(config.OWNER_EMAIL, config.ACCESS_AUDIENCE, 1),
        config,
      ),
      verifyOwner(await token(config.OWNER_EMAIL), {
        ...config,
        OWNER_EMAIL: "",
      }),
      verifyOwner(null, config),
    ]);
    expect(checks).toEqual([null, null, null, null, null]);
  });
});
