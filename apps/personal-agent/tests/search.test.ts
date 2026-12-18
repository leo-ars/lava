import { expect, test, vi } from "vitest";
import { searchPublicWeb } from "../src/search.ts";

test("uses the stored Exa key and returns bounded snippets with citation URLs", async () => {
  const websearch = vi.fn<Ai["websearch"]>().mockResolvedValue(
    Response.json({
      items: [
        {
          url: "https://example.com/docs",
          title: "Example docs",
          description: "a".repeat(1_100),
        },
        { url: "file:///example.txt", title: "Invalid link" },
      ],
      metadata: { requestId: "upstream-only" },
    }),
  );

  await expect(searchPublicWeb({ websearch }, "Example docs")).resolves.toEqual(
    {
      status: "searched",
      results: [
        {
          url: "https://example.com/docs",
          title: "Example docs",
          snippet: "a".repeat(1_000),
        },
      ],
    },
  );
  expect(websearch).toHaveBeenCalledExactlyOnceWith({
    gatewayId: "personal-agent",
    provider: "exa",
    byokAlias: "default",
    query: "Example docs",
    limit: 5,
  });
});

test("returns the rate limit without retrying through another provider", async () => {
  const websearch = vi
    .fn<Ai["websearch"]>()
    .mockResolvedValue(new Response(null, { status: 429 }));

  await expect(searchPublicWeb({ websearch }, "Example docs")).resolves.toEqual(
    {
      status: "limited",
    },
  );
  expect(websearch).toHaveBeenCalledTimes(1);
});
