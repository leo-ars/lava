import { Hono } from "hono";
import { createHash } from "node:crypto";
import { z } from "zod";
import {
  conversationClient,
  conversationRouter,
} from "../../src/agents/assistant.ts";
import { alarmInput } from "../../src/alarms.ts";
import {
  currentAlarms,
  exportConversation,
} from "../../src/conversation-storage.ts";
import { chatDelivery } from "../../src/conversation.ts";

const conversationId = createHash("sha256").update("local-demo").digest("hex");
const path = "/api/chat";
const alarmPath = `${path}/alarms`;
const chat = conversationRouter();
const fixture = new Hono<{ Bindings: Cloudflare.Env }>();

const modelMessages = z.array(
  z.object({
    role: z.string(),
    content: z
      .union([z.string(), z.array(z.object({ text: z.string().optional() }))])
      .nullish(),
  }),
);

export const demoModel = {
  run(_model: string, inputs: Record<string, unknown>) {
    const messages = modelMessages.parse(inputs["messages"]);
    const system = messages.find(({ role }) => role === "system")?.content;
    const last = messages.findLast(({ role }) => role !== "system")?.content;
    const notes =
      typeof system === "string"
        ? /^Current saved notes: (.+)$/mu.exec(system)?.[1]
        : undefined;
    const text =
      typeof last === "string"
        ? last
        : last?.map((part) => part.text ?? "").join("");
    const result = text?.match(
      /<signal type="panama_command_result">\n(.+)\n<\/signal>/u,
    )?.[1];
    const reply =
      notes && notes !== "[]"
        ? `Local demo received these saved notes: ${notes}`
        : "This is a local demo reply.";
    const start = {
      choices: [{ index: 0, delta: { content: result ?? reply } }],
    };
    const end = { choices: [{ index: 0, delta: {}, finish_reason: "stop" }] };
    return Promise.resolve(
      new Response(
        `data: ${JSON.stringify(start)}\n\ndata: ${JSON.stringify(end)}\n\ndata: [DONE]\n\n`,
        { headers: { "Content-Type": "text/event-stream" } },
      ),
    );
  },
};

fixture.use("*", async (c, next) => {
  const origin = new URL(c.req.url);
  if (
    origin.hostname !== "127.0.0.1" ||
    (c.req.method !== "GET" &&
      c.req.method !== "HEAD" &&
      c.req.header("Origin") !== origin.origin)
  ) {
    return c.body(null, 403);
  }
  c.header("Cache-Control", "no-store");
  await next();
  return c.res;
});

fixture.get(`${path}/memory`, async (c) =>
  c.json({
    notes:
      await c.env.FLUE_ASSISTANT_AGENT.getByName(conversationId).savedMemory(),
  }),
);
fixture.get(`${path}/export`, async (c) => {
  const client = conversationClient(c.env, conversationId);
  const records =
    await c.env.FLUE_ASSISTANT_AGENT.getByName(conversationId).exportRecords();
  const json = await exportConversation(client, records, c.req.raw.signal);
  return json === null ? c.body(null, 413) : c.body(json);
});
fixture.get(alarmPath, async (c) =>
  c.json(
    await currentAlarms(
      c.env.FLUE_ASSISTANT_AGENT.getByName(conversationId),
      conversationClient(c.env, conversationId),
      c.req.raw.signal,
    ),
  ),
);
fixture.post(alarmPath, async (c) => {
  const alarm = alarmInput.parse(await c.req.json());
  const status =
    await c.env.FLUE_ASSISTANT_AGENT.getByName(conversationId).createAlarm(
      alarm,
    );
  return c.json(alarm, status === "scheduled" ? 201 : 400);
});
fixture.delete(`${alarmPath}/:id`, async (c) => {
  const removed = await c.env.FLUE_ASSISTANT_AGENT.getByName(
    conversationId,
  ).cancelAlarm(c.req.param("id"));
  return c.body(null, removed ? 204 : 404);
});
fixture.delete(path, async (c) => {
  await c.env.FLUE_ASSISTANT_AGENT.getByName(
    conversationId,
  ).eraseConversation();
  return c.body(null, 204);
});
fixture.get(path, (c) => {
  const target = new URL(c.req.url);
  target.pathname = `/${conversationId}`;
  return chat.fetch(new Request(target, c.req.raw), c.env, c.executionCtx);
});
fixture.post(path, async (c) => {
  const input = z
    .object({ body: z.string(), idempotencyKey: z.uuid() })
    .parse(await c.req.json());
  const target = new URL(c.req.url);
  target.pathname = `/${conversationId}`;
  const response = await chat.fetch(
    new Request(target, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        ...chatDelivery(input.body, input.idempotencyKey),
        idempotencyKey: input.idempotencyKey,
      }),
    }),
    c.env,
    c.executionCtx,
  );
  if (response.status !== 202) {
    return response;
  }
  const receipt = await response.json<Record<string, unknown>>();
  return c.json({ ...receipt, streamUrl: new URL(path, c.req.url).href }, 202);
});

export default fixture;
