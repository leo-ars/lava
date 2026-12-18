import { z } from "zod";
import { reportIssue } from "./issues.ts";

const resultLimit = 5;

const searchResponse = z.object({ items: z.array(z.unknown()) });
const searchResult = z.object({
  url: z.url({ protocol: /^https?$/ }).refine((value) => {
    const { username, password } = new URL(value);
    return !username && !password;
  }),
  title: z.string().nullish(),
  description: z.string().nullish(),
});

export async function searchPublicWeb(
  ai: Pick<Ai, "websearch">,
  query: string,
) {
  try {
    const response = await ai.websearch({
      gatewayId: "personal-agent",
      provider: "exa",
      byokAlias: "default",
      query,
      limit: resultLimit,
    });
    if (!response.ok) {
      await response.body?.cancel();
      if (response.status === 429) {
        return { status: "limited" as const };
      }
      throw new Error("Web Search API request failed");
    }
    const { items } = searchResponse.parse(await response.json());
    const results = items.slice(0, resultLimit).flatMap((item) => {
      const match = searchResult.safeParse(item);
      if (!match.success) {
        return [];
      }
      const { url, title, description } = match.data;
      return [
        {
          url,
          title: title?.slice(0, 250),
          snippet: description?.slice(0, 1_000),
        },
      ];
    });
    return { status: "searched" as const, results };
  } catch {
    return {
      status: "search_failed" as const,
      reference: reportIssue("search"),
    };
  }
}
