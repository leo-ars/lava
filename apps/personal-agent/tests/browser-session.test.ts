import { expect, test, vi } from "vitest";
import { lookupBrowserSession } from "../src/browser-session.ts";

test("a closed session does not block the next lookup", async () => {
  const active = { sessionId: "new" };
  const getSession = vi
    .fn<BrowserRun["getSession"]>()
    .mockRejectedValueOnce(
      new Error("BrowserBindingError: Session not found (status=404)"),
    )
    .mockResolvedValueOnce(active)
    .mockResolvedValueOnce(null);
  expect(await lookupBrowserSession({ getSession }, "old")).toBeNull();
  expect(await lookupBrowserSession({ getSession }, "new")).toBe(active);
  expect(await lookupBrowserSession({ getSession }, "absent")).toBeNull();
});

test.each([
  "BrowserBindingError: Session not found (status=503)",
  "BrowserBindingError: Invalid UUID (status=400, code=7001)",
  "BrowserBindingError: Unauthorized (status=403)",
  "Network failure",
])("keeps the session when lookup fails with %s", async (message) => {
  const error = new Error(message);
  const getSession = () => Promise.reject(error);
  await expect(lookupBrowserSession({ getSession }, "current")).rejects.toBe(
    error,
  );
});
