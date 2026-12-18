import { expect, test } from "vitest";
import { navigationHosts, runBrowserStep } from "../src/browser-navigation.ts";

test("permits the www redirect without allowing unrelated hosts", () => {
  expect(navigationHosts("benyshotdog.com")).toEqual([
    "benyshotdog.com",
    "www.benyshotdog.com",
  ]);
  expect(navigationHosts("www.benyshotdog.com")).toEqual([
    "www.benyshotdog.com",
  ]);
  expect(navigationHosts("shop.example.com")).toEqual(["shop.example.com"]);
});

test("reports script failures without exposing provider content", async () => {
  const session = { id: "test", hosts: ["example.com"] };
  const inspect = { kind: "inspect" } as const;
  const run = (script: () => Promise<Response>) =>
    runBrowserStep({ script }, session, inspect);
  expect(
    await run(() => Promise.resolve(new Response("private", { status: 429 }))),
  ).toEqual({
    status: "unavailable",
    reason: "script_http",
    httpStatus: 429,
  });
  expect(await run(() => Promise.resolve(new Response("private")))).toEqual({
    status: "unavailable",
    reason: "script_response",
  });
  expect(await run(() => Promise.reject(new Error("private")))).toEqual({
    status: "unavailable",
    reason: "script_request",
  });
});

test.each([404, 410])(
  "releases stale browser sessions on HTTP %i",
  async (status) => {
    const result = await runBrowserStep(
      { script: () => Promise.resolve(new Response(null, { status })) },
      { id: "expired", hosts: ["example.com"] },
      { kind: "inspect" },
    );
    expect(result.status).toBe("expired");
  },
);
