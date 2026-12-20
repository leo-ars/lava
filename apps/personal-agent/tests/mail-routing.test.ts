import { expect, test, vi } from "vitest";
import { email } from "../src/mail-routing.ts";
const domain = "agent.example.com";
const token = "ab".repeat(12);
async function deliver(to: string, automated = false, rawSize = 128) {
  const raw = new Blob([
    "From: client@example.org\r\nSubject: Quote\r\n\r\nThanks!",
  ]);
  const reject = vi.fn<(reason: string) => void>();
  const guest = vi
    .fn<(alias: string, letter: unknown) => Promise<boolean>>()
    .mockResolvedValue(true);
  const owner = vi
    .fn<(alias: string, letter: unknown) => Promise<boolean>>()
    .mockResolvedValue(true);
  const bridge = vi.fn<
    (key: string) => {
      mailRoute: () => string | undefined;
      receiveMail: typeof owner;
    }
  >((key: string) => ({
    mailRoute: () => (key === "route:u-" + token ? "owner" : undefined),
    receiveMail: owner,
  }));
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Supply only Cloudflare's email event fields read by the handler.
  const event = {
    to,
    from: "client@example.org",
    raw: raw.stream(),
    rawSize,
    headers: new Headers(automated ? { "Auto-Submitted": "auto-replied" } : {}),
    setReject: reject,
  } as unknown as ForwardableEmailMessage;
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- No RPC network or real sender in this test.
  const env = {
    MAIL_DOMAIN: domain,
    PUBLIC_TELEGRAM: { receiveMail: guest },
    PANAMA_TELEGRAM: { getByName: bridge },
  } as unknown as Cloudflare.Env;
  await email(event, env);
  return { reject, guest, owner, bridge };
}
test("routes from envelope recipient to a single verified alias in the right namespace", async () => {
  const personal = await deliver("u-" + token + "@" + domain);
  expect(personal.bridge.mock.calls).toEqual([["route:u-" + token], ["owner"]]);
  expect(personal.owner).toHaveBeenCalledExactlyOnceWith(
    "u-" + token,
    expect.objectContaining({
      from: "client@example.org",
      subject: "Quote",
      text: "Thanks!",
    }),
  );
  expect(personal.guest).not.toHaveBeenCalled();
  expect(personal.reject).not.toHaveBeenCalled();
  const guest = await deliver("G-" + token + "@" + domain);
  expect(guest.guest).toHaveBeenCalledOnce();
  expect(guest.bridge).not.toHaveBeenCalled();
  expect(guest.reject).not.toHaveBeenCalled();
});
test.each([
  ["u-" + token + "@other.example.org", false, 128],
  ["u-" + token + "@" + domain, true, 128],
  ["u-" + token + "@" + domain, false, 1048577],
  ["verify@" + domain, false, 128],
  ["u-" + "c".repeat(24) + "@" + domain, false, 128],
] as const)("reject undeliverable mail %#", async (to, automated, size) => {
  const { guest, owner, reject } = await deliver(to, automated, size);
  expect(guest).not.toHaveBeenCalled();
  expect(owner).not.toHaveBeenCalled();
  expect(reject).toHaveBeenCalledOnce();
});
