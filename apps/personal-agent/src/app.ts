import { setProvider } from "@flue/runtime";
import { cloudflareBindingProvider } from "@flue/runtime/cloudflare/workers-ai";
import { env } from "cloudflare:workers";
import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { html } from "hono/html";
import { createHash } from "node:crypto";
import { z } from "zod";
import { verifyOwner } from "./auth.ts";
import { browserControlPath, readBrowserHandoff } from "./browser-handoff.ts";
import { callbackUpdate } from "./buttons.ts";
import { reportIssue } from "./issues.ts";
import { assistantModelId } from "./model.ts";
import panelHtml from "./panel.html?raw";
import { panelAction, telegramUser } from "./panel.ts";
import {
  publicModelBinding,
  publicOutputLimit,
} from "./public-model-budget.ts";
import {
  publicTelegram,
  telegramToken,
  telegramCall,
  telegramBridge,
  telegramEnabled,
  telegramOrigin,
  telegramUpdate,
  telegramWebhookPath,
  verifyTelegram,
} from "./telegram-api.ts";

async function background(task: Promise<unknown>) {
  try {
    await task;
  } catch {
    reportIssue("telegram");
  }
}
const telegramPath = "/api/telegram";
const app = new Hono<{
  Bindings: Cloudflare.Env;
  Variables: { conversationId: string };
}>();
const fixture =
  import.meta.env.MODE === "test"
    ? await import("../tests/support/conversation-fixture.ts")
    : undefined;
const modelBinding = fixture?.demoModel ?? env.AI;
const provider = cloudflareBindingProvider({
  binding: publicTelegram
    ? publicModelBinding(env, modelBinding)
    : modelBinding,
  gateway: false,
});
setProvider({
  ...provider,
  // Flue's pinned catalog lacks this model. Its fallback disables context compaction.
  getModels: () => [
    ...provider.getModels().filter(({ id }) => id !== assistantModelId),
    {
      id: assistantModelId,
      name: "DeepSeek V4.1 Flash 1214",
      api: "openai-completions",
      provider: provider.id,
      baseUrl: "",
      reasoning: true,
      input: ["text", "image"],
      cost: { input: 0.3, output: 1.2, cacheRead: 0.006, cacheWrite: 0 },
      contextWindow: 1_048_576,
      maxTokens: publicTelegram ? publicOutputLimit : 16_384,
      compat: { requiresReasoningContentOnAssistantMessages: true },
    },
  ],
});

app.use("*", async (c, next) => {
  const isWebhookOrigin = new URL(c.req.url).origin === telegramOrigin(c.env);
  const isWebhook =
    c.req.path === telegramWebhookPath && c.req.method === "POST";
  c.header("Cache-Control", "no-store");
  c.header("Referrer-Policy", "no-referrer");
  c.header("X-Frame-Options", "DENY");
  c.header("X-Content-Type-Options", "nosniff");
  if (publicTelegram || isWebhookOrigin !== isWebhook) {
    return c.body(null, 404);
  }
  await next();
  if (isWebhook || c.req.path === "/api/health") {
    console.info({
      operation: isWebhook ? "telegram_webhook" : "health",
      status: c.res.status,
    });
  }
  return c.res;
});

app.get("/", (c) => c.redirect(`https://t.me/${c.env.TELEGRAM_BOT_USERNAME}`));
app.get("/api/health", (c) => c.json({ status: "ok" }));

app.post(
  telegramWebhookPath,
  async (c, next) => {
    if (
      !verifyTelegram(c.req.header("X-Telegram-Bot-Api-Secret-Token"), c.env)
    ) {
      return c.body(null, 403);
    }
    await next();
    return c.res;
  },
  bodyLimit({ maxSize: 64_000 }),
  async (c) => {
    const body: unknown = await c.req.json().catch(() => null);
    const cb = callbackUpdate.safeParse(body);
    const click = cb.success ? cb.data.callback_query : undefined;
    const [, index, token] = click?.data.split(":") ?? [];
    const update = telegramUpdate.safeParse(
      cb.success && click
        ? {
            update_id: cb.data.update_id,
            action: {
              token,
              index: Number(index),
              messageId: click.message.message_id,
            },
            message: {
              date: Math.floor(Date.now() / 1000),
              from: click.from,
              chat: click.message.chat,
              text: "/button",
            },
          }
        : body,
    );
    if (click) {
      c.executionCtx.waitUntil(
        background(
          telegramCall(c.env, "answerCallbackQuery", {
            callback_query_id: click.id,
          }),
        ),
      );
    }
    if (
      update.success &&
      update.data.message.chat.id === update.data.message.from.id
    ) {
      if (!click) {
        c.executionCtx.waitUntil(
          background(telegramBridge(c.env).enableButtons()),
        );
      }
      const handled = await telegramBridge(c.env).accept(update.data);
      if (!handled) {
        await c.env.PUBLIC_TELEGRAM.accept(update.data);
      }
    }
    return c.body(null, 204);
  },
);

app.use(browserControlPath, async (c, next) => {
  const origin = new URL(c.req.url).origin;
  if (origin !== c.env.BROWSER_CONTROL_ORIGIN) {
    return c.body(null, 404);
  }
  if (c.req.method === "POST" && c.req.header("Origin") !== origin) {
    return c.body(null, 403);
  }
  await next();
  return c.res;
});

app.post(browserControlPath, bodyLimit({ maxSize: 16000 }), async (c, next) => {
  if (c.req.query("panel") !== "1") {
    await next();
    return c.res;
  }
  if (!c.req.header("content-type")?.startsWith("application/json")) {
    return c.body(null, 415);
  }
  const request = z
    .object({ auth: z.string().max(6000), action: panelAction })
    .safeParse(await c.req.json().catch(() => null));
  if (!request.success) {
    return c.body(null, 400);
  }
  const user = telegramUser(request.data.auth, await telegramToken(c.env));
  if (!user) {
    return c.body(null, 403);
  }
  const owner = telegramBridge(c.env);
  const result = (await owner.isLinkedUser(user))
    ? await owner.panel(user, request.data.action)
    : await c.env.PUBLIC_TELEGRAM.panel(user, request.data.action);
  if (!result) {
    return c.body(null, 409);
  }
  return c.body(result, 200, { "Content-Type": "application/json" });
});
app.get(browserControlPath, (c) => {
  if (c.req.query("panel") === "1") {
    const nonce = crypto.randomUUID();
    c.header(
      "Content-Security-Policy",
      `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors https://web.telegram.org https://webk.telegram.org https://webz.telegram.org`,
    );
    c.header("X-Frame-Options", undefined);
    return c.html(panelHtml.replaceAll("LAVA_NONCE", nonce));
  }
  const nonce = crypto.randomUUID();
  c.header(
    "Content-Security-Policy",
    `default-src 'none'; script-src 'nonce-${nonce}'; form-action 'self' https:; base-uri 'none'; frame-ancestors 'none'`,
  );
  return c.html(
    html`<!doctype html>
      <html lang="en">
        <meta charset="utf-8" />
        <meta name="viewport" content="width=device-width, initial-scale=1" />
        <title>Lava Browser Control</title>
        <main>
          <h1>Lava Browser Control</h1>
          <p id="notice">
            Send <code>/browser</code> in Telegram for a fresh takeover link.
          </p>
          <form method="post" action="/browser-control" hidden>
            <input type="hidden" name="ticket" />
            <button type="submit">Take over browser</button>
          </form>
        </main>
        <script nonce="${nonce}">
          const ticket = location.hash.slice(1);
          if (ticket && ticket.length <= 1024) {
            history.replaceState(null, "", location.pathname);
            const form = document.querySelector("form");
            form.elements.ticket.value = ticket;
            form.hidden = false;
            document.querySelector("#notice").textContent =
              "Sign in on the site in Live View. Close that tab when done, then send /browser resume in Telegram.";
          }
        </script>
      </html>`,
  );
});

app.post(browserControlPath, bodyLimit({ maxSize: 2_048 }), async (c) => {
  const ticket = (await c.req.formData().catch(() => null))?.get("ticket");
  const handoff =
    typeof ticket === "string" && ticket.length <= 1024
      ? await readBrowserHandoff(ticket, c.env)
      : undefined;
  if (!handoff) {
    return c.text(
      "Link expired. Send /browser in Telegram for a new one.",
      401,
    );
  }
  const result = handoff.guest
    ? await c.env.PUBLIC_TELEGRAM.browserHandoff(handoff.sub, handoff.jti)
    : await c.env.FLUE_ASSISTANT_AGENT.getByName(handoff.sub).browserControl({
        ticket: handoff.jti,
      });
  const url =
    "url" in result && typeof result.url === "string"
      ? URL.parse(result.url)
      : null;
  if (result.status === "handoff" && url?.protocol === "https:") {
    return c.redirect(url.href, 303);
  }
  return c.text(
    "The browser is unavailable or the link was already used. Send /browser in Telegram.",
    409,
  );
});

app.use(telegramPath, async (c, next) => {
  if (
    c.req.method !== "GET" &&
    c.req.header("Origin") !== new URL(c.req.url).origin
  ) {
    return c.body(null, 403);
  }
  const subject = await verifyOwner(
    c.req.header("Cf-Access-Jwt-Assertion") ?? null,
    c.env,
  );
  if (!subject) {
    return c.body(null, 401);
  }
  c.set("conversationId", createHash("sha256").update(subject).digest("hex"));
  await next();
  return c.res;
});

app.get(telegramPath, async (c) =>
  c.json(await telegramBridge(c.env).status(c.get("conversationId"))),
);

app.post(telegramPath, async (c) => {
  const origin = telegramOrigin(c.env);
  if (!origin || !telegramEnabled(c.env)) {
    return c.json(
      { error: "Telegram is not configured for this deployment." },
      503,
    );
  }
  const result = await telegramBridge(c.env).prepareLink(
    c.get("conversationId"),
    origin,
  );
  if ("conflict" in result) {
    return c.json(
      {
        error:
          "The bot already has a webhook, pending updates, or an active link.",
      },
      409,
    );
  }
  return c.json(result);
});

app.delete(telegramPath, async (c) => {
  await telegramBridge(c.env).disconnect(c.get("conversationId"));
  return c.body(null, 204);
});

if (fixture) {
  app.route("/", fixture.default);
}

app.onError((_error, c) => {
  const reference = reportIssue("http");
  return c.json(
    { error: "The request could not be completed.", reference },
    500,
  );
});

export default app;
