import { expect, test, vi } from "vitest";
import { safeFile, fileLimit } from "../src/browser-files.ts";
import { runBrowserStep } from "../src/browser-navigation.ts";
import { currentTarget } from "../src/browser-private.ts";
import { sealSession, unsealSession } from "../src/browser-profile.ts";
import { panelAction } from "../src/panel.ts";
const session = { id: "synthetic", hosts: ["example.com"] };
const origin = "https://example.com";
const secret = "synthetic-key".repeat(4);

test("encrypted session snapshots isolate accounts and discard non-host-only, insecure or expired state", async () => {
  const cookie = {
    name: "session",
    value: "private-value",
    domain: "example.com",
    path: "/",
    expires: -1,
    httpOnly: true,
    secure: true,
  };
  const encrypted = await sealSession(
    [
      cookie,
      { ...cookie, httpOnly: false },
      { ...cookie, secure: false },
      { ...cookie, domain: ".example.com" },
      { ...cookie, partitionKey: "partition" },
      { ...cookie, expires: 5 },
    ],
    "owner",
    secret,
    origin,
    Date.now() + 60000,
  );
  expect(encrypted).toBeTypeOf("string");
  expect(encrypted).not.toContain(cookie.value);
  const open = (tenant: string, site: string) =>
    unsealSession(encrypted ?? "", tenant, secret, site);
  await expect(open("owner", origin)).resolves.toEqual([
    {
      name: cookie.name,
      value: cookie.value,
      path: "/",
      httpOnly: true,
      secure: true,
      url: origin + "/",
    },
  ]);
  await expect(open("guest", origin)).rejects.toThrow();
  await expect(open("owner", "https://www.example.com")).resolves.toEqual([]);
  const expired = await sealSession(
    [cookie],
    "owner",
    secret,
    origin,
    Date.now() - 1,
  );
  await expect(
    unsealSession(expired ?? "", "owner", secret, origin),
  ).rejects.toThrow();
});
test("private operations require an unambiguous or explicitly selected tab", () => {
  const tab = { origin, id: "one" };
  const tabs = [tab, { origin, id: "two" }];
  expect(currentTarget([tab], session)).toEqual(tab);
  expect(currentTarget(tabs, session)).toBeUndefined();
  expect(currentTarget(tabs, { ...session, targetId: "one" })).toEqual(tab);
  expect(
    currentTarget([tab], { ...session, targetId: "closed" }),
  ).toBeUndefined();
});
test("credential fill accepts only exact HTTPS origins", () => {
  const fill = { op: "fill", origin, login: "me", secret: "synthetic" };
  expect(panelAction.safeParse(fill).success).toBe(true);
  for (const unsafe of [
    "http://example.com",
    origin + "/path",
    "https://other.example@example.com",
    origin + ":8080",
  ]) {
    expect(panelAction.safeParse({ ...fill, origin: unsafe }).success).toBe(
      false,
    );
  }
});
test("browser files require matching types and sizes", () => {
  const pdf = {
    data: new TextEncoder().encode("%PDF-1.6"),
    mime: "application/pdf",
  };
  expect(safeFile(pdf)?.name).toBe("lava.pdf");
  expect(safeFile({ ...pdf, mime: "image/jpeg" })).toBeUndefined();
  expect(
    safeFile({ ...pdf, data: new Uint8Array(fileLimit + 1) }),
  ).toBeUndefined();
});
test("transient inspection recovers once on the selected tab without replaying submissions", async () => {
  const script = vi
    .fn<() => Promise<Response>>()
    .mockResolvedValueOnce(new Response("", { status: 503 }))
    .mockResolvedValueOnce(
      Response.json({ success: true, result: { status: "changed" } }),
    )
    .mockRejectedValue(new Error("network"));
  const state = { ...session, targetId: "second" };
  await expect(
    runBrowserStep({ script }, state, { kind: "inspect" }),
  ).resolves.toMatchObject({ status: "changed" });
  expect(script).toHaveBeenLastCalledWith(
    expect.any(String),
    expect.objectContaining({ targetId: "second" }),
  );
  await expect(
    runBrowserStep({ script }, state, {
      kind: "apply",
      fields: [],
      expected: "test",
      click: 1,
    }),
  ).resolves.toMatchObject({ status: "unavailable" });
  expect(script).toHaveBeenCalledTimes(3);
});
