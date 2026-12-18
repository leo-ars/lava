import { afterEach, expect, test, vi } from "vitest";
import { telegramUpdate } from "../src/telegram-api.ts";
import { transcribeVoice } from "../src/voice.ts";

const voice = { file_id: "abc", duration: 3 };
const message = {
  date: 1,
  chat: { id: 1, type: "private" },
  from: { id: 1, is_bot: false },
  voice,
};
const valid = (overrides: object) =>
  telegramUpdate.safeParse({
    update_id: 1,
    message: { ...message, ...overrides },
  }).success;
test("supports private voice messages and rejects ambiguous updates", () => {
  expect(valid({})).toBe(true);
  expect(valid({ text: "/erase confirm" })).toBe(false);
  expect(valid({ voice: undefined })).toBe(false);
  expect(valid({ chat: { id: 1, type: "group" } })).toBe(false);
  expect(valid({ voice: undefined, text: "hello" })).toBe(true);
});

afterEach(() => vi.unstubAllGlobals());

function setup(
  text: string,
  allowed = true,
  path = "voice/file_42.oga",
  status = 200,
) {
  const run = vi
    .fn<() => Promise<{ text: string }>>()
    .mockResolvedValue({ text });
  const reserve = vi.fn<() => Promise<boolean>>().mockResolvedValue(allowed);
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Mock only the bindings used by voice notes.
  const env = {
    TELEGRAM_BOT_TOKEN: { get: () => Promise.resolve("1:test") },
    AI: { run },
    PUBLIC_MODEL_BUDGET: { getByName: () => ({ reserve }) },
  } as unknown as Cloudflare.Env;
  const request = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(
      Response.json({ ok: true, result: { file_path: path } }),
    )
    .mockResolvedValueOnce(new Response("OggS", { status }));
  vi.stubGlobal("fetch", request);
  const transcribe = (guest = true, duration = 3) =>
    transcribeVoice(
      env,
      { ...voice, duration },
      new AbortController().signal,
      guest,
    );
  return { transcribe, run, reserve, request };
}

test("sends Telegram audio to Whisper with transcription in the original language", async () => {
  const { transcribe, run, reserve, request } = setup(" Bonjour ");
  expect(await transcribe()).toEqual({ text: "Bonjour" });
  expect(request).toHaveBeenLastCalledWith(
    "https://api.telegram.org/file/bot1:test/voice/file_42.oga",
    expect.objectContaining({ redirect: "manual" }),
  );
  expect(run).toHaveBeenCalledWith(
    "@cf/openai/whisper-large-v3-turbo",
    expect.objectContaining({ audio: "T2dnUw==", task: "transcribe" }),
    expect.anything(),
  );
  expect(reserve).toHaveBeenCalledOnce();
});

test.each(["  /erase confirm", "/confirm-browser abc", " "])(
  "never executes voice commands or empty transcripts (%s)",
  async (text) => {
    const { transcribe, reserve } = setup(text);
    expect(await transcribe(false)).toHaveProperty("error");
    expect(reserve).not.toHaveBeenCalled();
  },
);

test("limits voice costs before inference", async () => {
  const { transcribe, run, request } = setup("hello", false);
  expect(await transcribe(true, 121)).toHaveProperty("error");
  expect(request).not.toHaveBeenCalled();
  expect(await transcribe()).toHaveProperty("error");
  expect(run).not.toHaveBeenCalled();
});

test("rejects unexpected file paths before download", async () => {
  const { transcribe, request } = setup("hello", true, "../secret");
  expect(await transcribe()).toHaveProperty("error");
  expect(request).toHaveBeenCalledOnce();
});

test("rejects Telegram redirects without following them or calling Whisper", async () => {
  const { transcribe, request, run } = setup(
    "hello",
    true,
    "voice/file_42.oga",
    302,
  );
  expect(await transcribe()).toHaveProperty("error");
  expect(request).toHaveBeenCalledTimes(2);
  expect(request).toHaveBeenLastCalledWith(
    expect.any(String),
    expect.objectContaining({ redirect: "manual" }),
  );
  expect(run).not.toHaveBeenCalled();
});
