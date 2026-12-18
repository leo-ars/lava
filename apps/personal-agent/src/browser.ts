import { z } from "zod";
import { reportIssue } from "./issues.ts";

const outputLimit = 12_000;
const responseLimit = 1_000_000;
const responseTooLarge = new Error(
  "Browser Run response exceeded the size limit",
);
export const publicUrl = z
  .url({
    protocol: /^https$/,
    hostname: z.regexes.domain,
  })
  .transform((input) => new URL(input))
  .refine(
    ({ username, password, port, hostname }) =>
      !username &&
      !password &&
      !port &&
      !/\.(?:localhost|local|internal|home\.arpa)$/u.test(hostname),
  );

const pageResponse = z.object({
  success: z.boolean(),
  result: z.string().optional(),
  meta: z
    .object({
      status: z.number().optional(),
      title: z.string().optional(),
      finalUrl: z.string().optional(),
      headers: z.object({ "cf-mitigated": z.string().optional() }).optional(),
    })
    .optional(),
});

interface Renderer {
  quickAction(
    action: "markdown",
    options: BrowserRunMarkdownOptions,
  ): Promise<Response>;
}

async function readEnvelope(response: Response) {
  if (!response.body) {
    return undefined;
  }
  let size = 0;
  const body = response.body.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        size += chunk.byteLength;
        if (size > responseLimit) {
          throw responseTooLarge;
        }
        controller.enqueue(chunk);
      },
    }),
  );
  return pageResponse.parse(await new Response(body).json());
}

async function renderPage(
  renderer: Renderer,
  target: URL,
  engine: "kitesurf" | "chromium",
) {
  try {
    const response = await renderer.quickAction("markdown", {
      url: target.href,
      ...(engine === "kitesurf" ? { browser: engine } : {}),
      allowRequestPattern: [
        `^https://${target.hostname.replaceAll(".", "\\.")}(?:/|$)`,
      ],
      gotoOptions: { timeout: 8_000 },
      actionTimeout: 4_000,
      cacheTTL: 0,
    });
    if (response.status === 429) {
      await response.body?.cancel();
      return { status: "limited" as const };
    }
    if (!response.ok && response.status < 500) {
      await response.body?.cancel();
      return { status: "unavailable" as const, httpStatus: response.status };
    }
    const page = await readEnvelope(response);
    const originStatus = page?.meta?.status;
    if (
      page?.meta?.headers?.["cf-mitigated"] ||
      (originStatus !== undefined && originStatus >= 400)
    ) {
      return { status: "unavailable" as const, httpStatus: originStatus };
    }
    const markdown = page?.result?.trim();
    if (!response.ok || !page?.success || !markdown) {
      return { status: "render_failed" as const };
    }
    const source = publicUrl.safeParse(page.meta?.finalUrl ?? target.href);
    if (!source.success || source.data.origin !== target.origin) {
      return { status: "unavailable" as const };
    }
    return {
      status: "read" as const,
      engine,
      url: source.data.href,
      title: page.meta?.title?.slice(0, 250),
      fetchedAt: new Date().toISOString(),
      markdown: markdown.slice(0, outputLimit),
      truncated: markdown.length > outputLimit,
    };
  } catch (error) {
    if (error === responseTooLarge) {
      return { status: "too_large" as const };
    }
    return { status: "render_failed" as const };
  }
}

export async function readPublicPage(
  renderer: Renderer,
  url: string,
  signal?: AbortSignal,
) {
  const target = publicUrl.safeParse(url);
  if (!target.success) {
    return {
      status: "invalid_url",
      message: "Use a public HTTPS URL without credentials or a custom port.",
    };
  }

  signal?.throwIfAborted();
  const first = await renderPage(renderer, target.data, "kitesurf");
  if (first.status !== "render_failed" || signal?.aborted) {
    return first;
  }
  const second = await renderPage(renderer, target.data, "chromium");
  if (second.status === "render_failed") {
    return { ...second, reference: reportIssue("browser") };
  }
  return second;
}
