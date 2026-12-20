import { createFlueClient } from "@flue/sdk";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { createServer, type ViteDevServer } from "vite";
import { afterAll, beforeAll, expect, test } from "vitest";
import { z } from "zod";
import { alarmList } from "../src/alarms.ts";

let server: ViteDevServer | undefined;
let cacheDir: string | undefined;
let origin: string;

beforeAll(async () => {
  cacheDir = await mkdtemp(resolve(tmpdir(), "panama-vitest-"));
  server = await createServer({
    cacheDir,
    root: resolve(import.meta.dirname, ".."),
    mode: "test",
    server: { port: 0, watch: null },
  });
  await server.listen();
  const address = server.httpServer?.address();
  if (!address || typeof address === "string") {
    throw new Error("The test Worker did not start on a TCP port");
  }
  origin = `http://127.0.0.1:${address.port}`;
}, 60_000);

afterAll(async () => {
  await server?.close();
  if (cacheDir) {
    await rm(cacheDir, { recursive: true, force: true });
  }
});

const exportSchema = z.object({
  version: z.literal(2),
  notes: z.array(z.object({ label: z.string(), note: z.string() })),
  messages: z.array(
    z.object({ role: z.enum(["user", "assistant"]), text: z.string() }),
  ),
  alarms: alarmList,
  todos: z.array(
    z.object({ id: z.uuid(), text: z.string(), status: z.string() }),
  ),
});

function openChat() {
  return createFlueClient({
    url: `${origin}/api/chat`,
    headers: { Origin: origin },
  });
}

async function send(body: string, idempotencyKey = crypto.randomUUID()) {
  const response = await fetch(`${origin}/api/chat`, {
    method: "POST",
    headers: { Origin: origin, "Content-Type": "application/json" },
    body: JSON.stringify({
      kind: "user",
      body,
      idempotencyKey,
    }),
  });
  expect(response.status).toBe(202);
  return z
    .object({ submissionId: z.string(), deduplicated: z.boolean().optional() })
    .parse(await response.json());
}

async function ask(chat: ReturnType<typeof openChat>, body: string) {
  const { submissionId } = await send(body);
  const reply = await chat.read(submissionId, {
    signal: AbortSignal.timeout(5_000),
  });
  return { submissionId, reply };
}

test("recalls an older preference, updates and forgets it, and erases saved notes with the chat", async () => {
  const chat = openChat();
  await ask(chat, "My confirmation number is OLD-CHAT-ONLY.");
  await ask(chat, "Remember flights: I prefer direct flights.");
  await ask(chat, "Remember that I like tea.");
  await ask(chat, "Remember that I like blue.");
  await ask(chat, "Remember that I like jazz.");
  await ask(chat, "Remember that I like chess.");

  const reopened = openChat();
  const recalled = await ask(reopened, "Can you help me choose a flight?");
  expect(recalled.reply.text).toContain("I prefer direct flights.");
  expect(recalled.reply.text).not.toContain("OLD-CHAT-ONLY");

  await ask(reopened, "Remember FLIGHTS: I prefer trains instead.");
  const review = await ask(reopened, "What do you remember about trains?");
  const snapshot = await reopened.history();
  const reviewReceipt = snapshot.messages.find(
    (message) =>
      message.submissionId === review.submissionId &&
      message.purpose === "dispatch",
  );
  const receiptText = reviewReceipt?.parts.find((part) => part.type === "text");
  expect(JSON.parse(receiptText?.text ?? "null")).toEqual({
    kind: "review",
    entries: [{ label: "FLIGHTS", note: "I prefer trains instead." }],
    more: false,
  });
  expect((await ask(reopened, "What about flights?")).reply.text).not.toContain(
    "I prefer direct flights.",
  );

  await ask(reopened, "Forget flights.");
  expect(
    (await ask(reopened, "Can you help me pick a train?")).reply.text,
  ).not.toContain("I prefer trains instead.");

  const saved = await fetch(`${origin}/api/chat/memory`);
  expect(saved.status).toBe(200);
  expect(saved.headers.get("Cache-Control")).toBe("no-store");
  expect(await saved.json()).toEqual({
    notes: [
      { category: "preferences", label: "I like blue", note: "I like blue." },
      { category: "preferences", label: "I like chess", note: "I like chess." },
      { category: "preferences", label: "I like jazz", note: "I like jazz." },
      { category: "preferences", label: "I like tea", note: "I like tea." },
    ],
  });

  const exported = await fetch(`${origin}/api/chat/export`);
  expect(exported.status).toBe(200);
  const data = exportSchema.parse(await exported.json());
  expect(data.notes).toHaveLength(4);
  expect(data.messages[0]).toEqual({
    role: "user",
    text: "My confirmation number is OLD-CHAT-ONLY.",
  });

  const erased = await fetch(`${origin}/api/chat`, {
    method: "DELETE",
    headers: { Origin: origin },
  });
  expect(erased.status).toBe(204);
  const emptyExport = await fetch(`${origin}/api/chat/export`);
  expect(emptyExport.status).toBe(200);
  const remaining = exportSchema.parse(await emptyExport.json());
  expect(remaining).toEqual({
    version: 2,
    notes: [],
    todos: [],
    messages: [],
    alarms: { upcoming: [], recent: [] },
  });
  expect((await fetch(`${origin}/api/chat?view=history`)).status).toBe(404);
}, 30_000);

test("lists, cancels, and fires alarms without a chat client, then erases alarm data", async () => {
  const url = `${origin}/api/chat/alarms`;
  const dueAt = Date.now() + 4_000;
  const reminder = {
    id: crypto.randomUUID(),
    kind: "reminder",
    text: "Check the oven",
    dueAt,
  };
  const task = {
    id: crypto.randomUUID(),
    kind: "task",
    text: "Draft a packing list",
    dueAt,
  };
  const canceled = {
    ...reminder,
    id: crypto.randomUUID(),
    text: "Canceled reminder",
  };
  const future = {
    ...reminder,
    id: crypto.randomUUID(),
    dueAt: dueAt + 60_000,
  };

  function schedule(body: typeof reminder, requestOrigin = origin) {
    return fetch(url, {
      method: "POST",
      headers: { Origin: requestOrigin, "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
  }
  async function alarms() {
    const response = await fetch(url);
    return alarmList.parse(await response.json());
  }

  expect((await schedule(reminder, "https://elsewhere.example")).status).toBe(
    403,
  );
  expect(
    (await schedule({ ...reminder, dueAt: Date.now() - 60_000 })).status,
  ).toBe(400);
  expect((await schedule(reminder)).status).toBe(201);
  expect((await schedule(reminder)).status).toBe(201);
  expect((await schedule(task)).status).toBe(201);
  expect((await schedule(canceled)).status).toBe(201);
  expect((await schedule(future)).status).toBe(201);
  const upcoming = (await alarms()).upcoming;
  expect(upcoming).toHaveLength(4);
  expect(upcoming).toEqual(
    expect.arrayContaining([reminder, task, canceled, future]),
  );
  const cancel = await fetch(`${url}/${canceled.id}`, {
    method: "DELETE",
    headers: { Origin: origin },
  });
  expect(cancel.status).toBe(204);

  await expect
    .poll(
      async () =>
        (await alarms()).recent.map(({ id, outcome }) => [id, outcome]),
      {
        timeout: 12_000,
      },
    )
    .toEqual(
      expect.arrayContaining([
        [reminder.id, "reminded"],
        [task.id, "completed"],
      ]),
    );
  expect((await alarms()).upcoming).toEqual([future]);
  expect((await alarms()).recent).toHaveLength(2);
  const exported = await fetch(`${origin}/api/chat/export`);
  expect(exportSchema.parse(await exported.json()).todos).toContainEqual({
    id: canceled.id,
    text: canceled.text,
    status: "canceled",
  });

  const chat = openChat();
  const history = await chat.history();
  const delivery = history.messages.find(
    (message) =>
      message.purpose === "dispatch" &&
      message.parts.some(
        (part) => part.type === "text" && part.text === task.text,
      ),
  );
  expect(delivery?.submissionId).toEqual(expect.any(String));
  expect(
    (
      await chat.read(delivery?.submissionId ?? "", {
        signal: AbortSignal.timeout(5_000),
      })
    ).text,
  ).toContain("local demo");

  const erased = await fetch(`${origin}/api/chat`, {
    method: "DELETE",
    headers: { Origin: origin },
  });
  expect(erased.status).toBe(204);
  expect(await alarms()).toEqual({ upcoming: [], recent: [] });
}, 25_000);

test("the slash reminder command schedules a reminder in the shared alarm list", async () => {
  const chat = openChat();
  const startedAt = Date.now();
  const { reply } = await ask(chat, "/remind in 10m Check the demo alarm");
  expect(reply.text).toContain('"status":"scheduled"');
  const response = await fetch(`${origin}/api/chat/alarms`);
  expect(response.status).toBe(200);
  const { upcoming } = alarmList.parse(await response.json());
  expect(upcoming).toEqual([
    {
      id: expect.any(String),
      kind: "reminder",
      text: "Check the demo alarm",
      dueAt: expect.any(Number),
    },
  ]);
  expect(upcoming[0]?.dueAt).toBeGreaterThanOrEqual(startedAt + 600_000);
  expect(upcoming[0]?.dueAt).toBeLessThanOrEqual(Date.now() + 600_000);
  expect(
    (
      await fetch(`${origin}/api/chat`, {
        method: "DELETE",
        headers: { Origin: origin },
      })
    ).status,
  ).toBe(204);
}, 15_000);

test("admits public research once with only the text of the explicit command", async () => {
  const chat = openChat();
  await ask(chat, "Remember trip: private trip reference");
  await ask(chat, "Search for my private trip reference.");
  const command = "/search Cloudflare Browser Run";
  const key = crypto.randomUUID();
  const first = await send(command, key);
  expect(await send(command, key)).toEqual({ ...first, deduplicated: true });
  await chat.read(first.submissionId, { signal: AbortSignal.timeout(5_000) });
  const history = await chat.history();
  const commandResults = history.messages
    .filter(({ purpose }) => purpose === "dispatch")
    .flatMap((message) =>
      message.parts.flatMap((part) =>
        part.type === "text" &&
        part.text.startsWith('{"message":"Public research is unavailable')
          ? [JSON.parse(part.text)]
          : [],
      ),
    );
  expect(commandResults).toEqual([
    {
      message: "Public research is unavailable in the local demo.",
      command: "search",
      input: "Cloudflare Browser Run",
    },
  ]);
  expect(
    (
      await fetch(`${origin}/api/chat`, {
        method: "DELETE",
        headers: { Origin: origin },
      })
    ).status,
  ).toBe(204);
}, 15_000);
