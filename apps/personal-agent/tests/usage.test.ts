import { expect, test, vi } from "vitest";
import {
  account,
  allowBurst,
  meteredResponse,
  reserveMedia,
  usageText,
  usageToday,
  utcDay,
} from "../src/usage.ts";

function setup() {
  const values = new Map<string, unknown>();
  const kv = {
    // oxlint-disable-next-line typescript/no-unnecessary-type-parameters -- Match the platform SyncKvStorage.get method.
    get<T>(key: string): T | undefined {
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- SyncKvStorage.get's caller supplies the generic type.
      return structuredClone(values.get(key)) as T | undefined;
    },
    put(key: string, value: unknown) {
      values.set(key, structuredClone(value));
    },
  };
  const shared = vi.fn<() => Promise<boolean>>().mockResolvedValue(true);
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Only the public budget namespace is used in this unit test.
  const env = {
    PUBLIC_MODEL_BUDGET: {
      getByName: () => ({
        reserve: shared,
        reserveResearch: shared,
        reserveBrowser: shared,
      }),
    },
  } as unknown as Cloudflare.Env;
  return { kv, env, shared };
}

test("limits concurrent reservations per guest, leaving other tenants and owner independent", async () => {
  const { kv, env, shared } = setup();
  const id = crypto.randomUUID();
  const replies = await Promise.all(
    Array.from({ length: 6 }, () => account(env, true, kv, "web", id)),
  );
  expect(replies).toEqual([true, true, true, true, false, false]);
  expect(shared).toHaveBeenCalledTimes(4);
  expect(usageToday(kv).missions[id]?.web).toBe(4);
  expect(usageToday(kv, utcDay() + 1).total.web).toBe(0);
  expect(await account(env, true, setup().kv, "web")).toBe(true);
  expect(await account(env, false, kv, "web")).toBe(true);
  expect(shared).toHaveBeenCalledTimes(5);
  const text = usageText(usageToday(kv), usageToday(setup().kv), false);
  expect(text).toContain(`Mission ${id.slice(0, 8)} · 4 web`);
  expect(text).not.toContain(id);
});

test("rolls back a denied global call and keeps media counters separate", async () => {
  const { kv, env, shared } = setup();
  shared.mockResolvedValueOnce(false);
  expect(await reserveMedia(env, true, kv, "voice")).toBe(false);
  expect(await reserveMedia(env, true, kv, "tts")).toBe(true);
  expect(usageToday(kv).total).toMatchObject({ voice: 0, tts: 1, model: 0 });
  expect(usageText(usageToday(setup().kv), usageToday(kv), true)).toContain(
    "Réponses vocales 1/8",
  );
});

test("rolling burst limit rejects the ninth attempt and releases slots after one minute", () => {
  const { kv } = setup();
  for (let n = 0; n < 8; n++) {
    expect(allowBurst(kv, n)).toBe(true);
  }
  expect(allowBurst(kv, 59999)).toBe(false);
  expect(allowBurst(kv, 60000)).toBe(true);
  expect(allowBurst(kv, 60000)).toBe(false);
});

test("stream accounting passes through split SSE bytes and replaces only its own estimate", async () => {
  const { env, kv } = setup();
  const first = { input: 100, output: 1024 };
  await account(env, false, kv, "model", undefined, first);
  await account(env, false, kv, "model", undefined, { input: 30, output: 200 });
  const data = [
    'data: {"choices":[{"delta":"private"}]}\n\ndata: {"usage":',
    '{"prompt_tokens":70,"completion_tokens":12}}\n\ndata: [DONE]\n\n',
  ];
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const line of data) {
        controller.enqueue(new TextEncoder().encode(line));
      }
      controller.close();
    },
  });
  const result = meteredResponse(new Response(stream), kv, first, utcDay());
  expect(await result.text()).toBe(data.join(""));
  expect(usageToday(kv).total).toMatchObject({
    model: 2,
    input: 100,
    output: 212,
  });
  expect(JSON.stringify(usageToday(kv))).not.toContain("private");
});

test("reports this conversation's messages and text estimate without pricing unrelated services", async () => {
  const { env, kv } = setup();
  kv.put("message-quota", { count: 7, day: utcDay() });
  const accountStore = setup().kv;
  await account(env, true, accountStore, "model", undefined, {
    input: 1000,
    output: 1000,
  });
  const text = usageText(usageToday(accountStore), usageToday(kv), true, 40);
  expect(text).toContain("Messages 7/40");
  expect(text).toContain("0.00150 USD");
  expect(usageToday(kv, utcDay() + 1).messages).toBe(0);
});

test("usage reports the current guest message count without message bodies", () => {
  const { kv } = setup();
  kv.put("message-quota", { count: 7, day: utcDay() });
  expect(usageText(usageToday(kv), usageToday(kv), true, 40)).toContain(
    "Messages 7/40",
  );
  kv.put("message-quota", { count: 7, day: utcDay() - 1 });
  expect(usageText(usageToday(kv), usageToday(kv), true, 40)).toContain(
    "Messages 0/40",
  );
});

test("Only an in-progress five-source comparison has a fifth slot within the shared ceiling", async () => {
  const { kv, env, shared } = setup();
  const id = crypto.randomUUID();
  await Promise.all(
    Array.from({ length: 4 }, () =>
      account(env, true, kv, "web", id, undefined, 5),
    ),
  );
  expect(
    await account(env, true, kv, "web", crypto.randomUUID(), undefined, 5),
  ).toBe(false);
  expect(await account(env, true, kv, "web", id, undefined, 5)).toBe(true);
  expect(await account(env, true, kv, "web", id, undefined, 5)).toBe(false);
  expect(shared).toHaveBeenCalledTimes(5);
});
