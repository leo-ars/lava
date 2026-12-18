import { expect, test, vi } from "vitest";
import { readPublicPage } from "../src/browser.ts";

test("falls back from empty Kitesurf results and returns bounded Markdown with its source", async () => {
  const quickAction = vi
    .fn<() => Promise<Response>>()
    .mockResolvedValueOnce(Response.json({ success: true, result: "  " }))
    .mockResolvedValueOnce(
      Response.json({
        success: true,
        result: "a".repeat(13_000),
        meta: { finalUrl: "https://example.com/article", status: 200 },
      }),
    );

  const page = await readPublicPage({ quickAction }, "https://example.com");

  expect(page).toMatchObject({
    status: "read",
    engine: "chromium",
    url: "https://example.com/article",
    truncated: true,
    markdown: "a".repeat(12_000),
  });
  expect(quickAction).toHaveBeenCalledTimes(2);
  expect(quickAction).toHaveBeenNthCalledWith(
    1,
    "markdown",
    expect.objectContaining({ browser: "kitesurf" }),
  );
});

test.each([
  [new Response(null, { status: 429 }), { status: "limited" }],
  [
    new Response(null, { status: 403 }),
    { status: "unavailable", httpStatus: 403 },
  ],
  [
    Response.json({
      success: true,
      result: "Access denied",
      meta: { status: 403 },
    }),
    { status: "unavailable", httpStatus: 403 },
  ],
  [
    Response.json({
      success: true,
      result: "Unrelated page",
      meta: { status: 200, finalUrl: "https://other.example.com/" },
    }),
    { status: "unavailable" },
  ],
])(
  "does not retry or return content when the page is unavailable (%#)",
  async (response, expected) => {
    const quickAction = vi
      .fn<() => Promise<Response>>()
      .mockResolvedValue(response);
    const page = await readPublicPage({ quickAction }, "https://example.com/");

    expect(page).toMatchObject(expected);
    expect(page).not.toHaveProperty("markdown");
    expect(quickAction).toHaveBeenCalledTimes(1);
  },
);

test.each([
  "http://example.com/",
  "https://user:secret@example.com/",
  "https://example.com:444/",
  "https://127.0.0.1/",
  "https://host.local/",
])("rejects unsupported URLs before calling Browser Run (%s)", async (url) => {
  const quickAction = vi.fn<() => Promise<Response>>();

  await expect(readPublicPage({ quickAction }, url)).resolves.toMatchObject({
    status: "invalid_url",
  });
  expect(quickAction).not.toHaveBeenCalled();
});

test("stops at the Browser Run response limit without retrying", async () => {
  const quickAction = vi
    .fn<() => Promise<Response>>()
    .mockResolvedValue(
      Response.json({ success: true, result: "a".repeat(1_000_000) }),
    );

  await expect(
    readPublicPage({ quickAction }, "https://example.com/"),
  ).resolves.toEqual({ status: "too_large" });
  expect(quickAction).toHaveBeenCalledTimes(1);
});

test("reports a browser failure without logging the URL or provider error", async () => {
  const quickAction = vi
    .fn<() => Promise<Response>>()
    .mockRejectedValue(new Error("sensitive provider details"));
  const log = vi.spyOn(console, "error").mockImplementation(() => undefined);

  try {
    const page = await readPublicPage(
      { quickAction },
      "https://example.com/private",
    );

    expect(page).toMatchObject({
      status: "render_failed",
      reference: expect.any(String),
    });
    expect(log).toHaveBeenCalledExactlyOnceWith(
      new Error("Laval browser failure"),
      { reference: expect.any(String) },
    );
  } finally {
    log.mockRestore();
  }
});
