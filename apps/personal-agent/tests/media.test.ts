import { afterEach, expect, test, vi } from "vitest";
import { photoQuery } from "../src/context-links.ts";
import { findPhoto, saveMedia, getReport } from "../src/media-store.ts";
import {
  readMedia,
  mediaInput,
  getMediaFile,
  mediaCommand,
  eraseMedia,
  speakReply,
} from "../src/media.ts";
import { telegramUpdate } from "../src/telegram-api.ts";
import { transcribeVoice } from "../src/voice.ts";

const user = "chat-1";
const signal = new AbortController().signal;
const id = crypto.randomUUID();
const upload = {
  kind: "upload",
  size: 5,
  file_id: "demo",
  question: "How much?",
} as const;
const jpeg = new Uint8Array([255, 216, 255, 1, 1]);

function parse(body: object) {
  return telegramUpdate.parse({
    update_id: 3,
    message: {
      date: 10,
      from: { id: 123, is_bot: false },
      chat: { id: 123, type: "private" },
      ...body,
    },
  }).message;
}

afterEach(() => vi.unstubAllGlobals());

type Item = {
  key: string;
  uploaded: Date;
  size: number;
  bytes: Uint8Array;
  httpMetadata: { contentType: string };
};

function setup(
  path = "photos/file_1.jpg",
  bytes: BodyInit = jpeg,
  allowed = true,
) {
  const files = new Map<string, Item>();
  const bucket = {
    list({ prefix }: { prefix: string }) {
      return {
        objects: Array.from(files.values()).filter((item) =>
          item.key.startsWith(prefix),
        ),
        truncated: false,
      };
    },
    put(key: string, data: Uint8Array, metadata: Pick<Item, "httpMetadata">) {
      files.set(key, {
        key,
        uploaded: new Date(),
        size: data.byteLength,
        bytes: data,
        ...metadata,
      });
    },
    get(key: string) {
      const file = files.get(key);
      return file
        ? {
            ...file,
            body: { cancel: vi.fn<() => void>() },
            arrayBuffer: () => file.bytes.buffer,
          }
        : null;
    },
    delete(keys: string | string[]) {
      for (const key of [keys].flat()) {
        files.delete(key);
      }
    },
  };
  const run = vi
    .fn<() => Promise<unknown>>()
    .mockResolvedValue({ choices: [{ message: { content: "Total EUR 15" } }] });
  const toMarkdown = vi
    .fn<() => Promise<unknown>>()
    .mockResolvedValue({ format: "text", data: "PDF document text" });
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Stub only the worker bindings needed by the media pipeline.
  const env = {
    TELEGRAM_BOT_TOKEN: { get: () => Promise.resolve("1:test") },
    AI: { run, toMarkdown },
    MEDIA: bucket,
    PUBLIC_MODEL_BUDGET: { getByName: () => ({ reserve: () => allowed }) },
  } as unknown as Cloudflare.Env;
  const request = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(
      Response.json({ ok: true, result: { file_path: path } }),
    )
    .mockResolvedValueOnce(new Response(bytes));
  vi.stubGlobal("fetch", request);
  return {
    env,
    files,
    run,
    toMarkdown,
    request,
    read: () => readMedia(env, upload, signal, true, user, id),
  };
}

test("forwards and locations are data only; Telegram identities do not enter the attachment", async () => {
  const { env, files, request } = setup();
  const forwarded = parse({
    text: "/erase",
    forward_origin: { sender_user: { id: 456 } },
  });
  expect(forwarded.text).not.toMatch(/^\//u);
  expect(JSON.stringify(forwarded)).not.toContain("456");
  const input = mediaInput(forwarded);
  if (!input) {
    throw new Error("Missing forwarded message");
  }
  expect(await readMedia(env, input, signal, true, user, id)).toEqual({
    text: expect.stringMatching(/^Telegram attachment · forward/u),
  });
  expect(
    mediaInput(
      parse({ location: { longitude: 2.3987217, latitude: 48.123871 } }),
    ),
  ).toEqual({ kind: "location", content: "48.124, 2.399" });
  expect(() =>
    parse({ text: "/erase", location: { latitude: 0, longitude: 0 } }),
  ).toThrow();
  expect(() => parse({ location: { latitude: 100, longitude: 0 } })).toThrow();
  expect(files.size).toBe(0);
  expect(request).not.toHaveBeenCalled();
});

test("photo selection respects the size cap and ignores forwarded captions", () => {
  const photo = [
    { file_id: "thumbnail" },
    { file_id: "full" },
    { file_id: "large", file_size: 5_000_000 },
  ];
  expect(mediaInput(parse({ photo, caption: "What is this?" }))).toMatchObject({
    file_id: "full",
    question: "What is this?",
  });
  expect(
    mediaInput(parse({ photo, caption: "/erase", forward_origin: {} })),
  ).toMatchObject({ question: "" });
});

test("photo OCR uses in-memory bytes; private file reads, recalls, removal and erasure stay scoped", async () => {
  const { env, files, request, read, run } = setup();
  expect(await read()).toEqual({
    photoAnswer: "Total EUR 15",
    text: expect.stringContaining("Total EUR 15"),
  });
  expect(request).toHaveBeenLastCalledWith(
    "https://api.telegram.org/file/bot1:test/photos/file_1.jpg",
    expect.objectContaining({ redirect: "manual" }),
  );
  expect(run).toHaveBeenCalledWith(
    "@cf/google/gemma-4-26b-a4b-it",
    expect.objectContaining({
      messages: expect.arrayContaining([
        expect.objectContaining({
          role: "user",
          content: [
            {
              type: "image_url",
              image_url: {
                url: expect.stringMatching(/^data:image\/jpeg;base64,/u),
              },
            },
            { type: "text", text: "How much?" },
          ],
        }),
      ]),
    }),
    expect.anything(),
  );
  expect(files.size).toBe(1);
  expect(Array.from(files.keys())[0]).not.toContain(user);
  expect(await getMediaFile(env, user, id)).toEqual({
    data: jpeg,
    mime: "image/jpeg",
  });
  expect(await getMediaFile(env, "chat-2", id)).toBeUndefined();
  expect(await getMediaFile(env, user, "../" + id)).toBeUndefined();
  const command = (name: string, text: string) =>
    mediaCommand(env, name, text, signal, true);
  expect(await command(user, "/files")).toContain(id);
  expect(await command("chat-2", "/files")).not.toContain(id);
  expect(await command(user, "/file " + id + " what?")).toContain("what?");
  await command("chat-2", "/deletefile " + id);
  await eraseMedia(env, "chat-2");
  expect(files.size).toBe(1);
  await command(user, "/deletefile " + id);
  expect(files.size).toBe(0);
});

test("PDF text is extracted, stored and erased; expiry also blocks direct retrieval", async () => {
  const { env, files, read, toMarkdown } = setup(
    "documents/file_2.pdf",
    "%PDF-1.6",
  );
  expect(await read()).toEqual({
    text: expect.stringContaining("PDF document text"),
  });
  expect(toMarkdown).toHaveBeenCalledOnce();
  const file = Array.from(files.values())[0];
  if (!file) {
    throw new Error("missing file");
  }
  file.uploaded = new Date(0);
  expect(await getMediaFile(env, user, id)).toBeUndefined();
  expect(files.size).toBe(0);
  files.set(file.key, file);
  await eraseMedia(env, user);
  expect(files.size).toBe(0);
});

test.each([
  ["../secret.pdf", "%PDF-1.6"],
  ["photos/file.jpg", "OggS"],
  ["voice/file.oga", "OggS"],
])("rejects untrusted file path or content %s", async (path, bytes) => {
  const { files, run, read } = setup(path, bytes);
  expect(await read()).toHaveProperty("error");
  expect(run).not.toHaveBeenCalled();
  expect(files.size).toBe(0);
});

test("oversized uploads skip download, exhausted quota skips inference and saving", async () => {
  const { env, run, files, request, read } = setup(
    "photos/file.jpg",
    jpeg,
    false,
  );
  expect(
    await readMedia(
      env,
      { ...upload, size: 10_000_000 },
      signal,
      true,
      user,
      id,
    ),
  ).toHaveProperty("error");
  expect(request).not.toHaveBeenCalled();
  expect(await read()).toHaveProperty("error");
  expect(run).not.toHaveBeenCalled();
  expect(files.size).toBe(0);
});

test("incoming voice and generated voice replies never reach R2", async () => {
  const { env, run, request, files } = setup("voice/file.oga", "OggS");
  run
    .mockResolvedValueOnce({ text: "Hello" })
    .mockResolvedValueOnce(new Response("OggS").body);
  request.mockResolvedValueOnce(Response.json({ ok: true, result: {} }));
  expect(
    await transcribeVoice(env, { file_id: "voice", duration: 3 }, signal, true),
  ).toEqual({ text: "Hello" });
  expect(await speakReply(env, 123, "Hello", signal, true)).toBe(true);
  expect(request).toHaveBeenLastCalledWith(
    "https://api.telegram.org/bot1:test/sendVoice",
    expect.objectContaining({ body: expect.any(FormData) }),
  );
  expect(await speakReply(env, 123, "Bonjour", signal, true)).toBe(false);
  expect(files.size).toBe(0);
});

test("long PDF questions retrieve a relevant excerpt far past the opening section", async () => {
  const { env, read, toMarkdown } = setup("documents/file.pdf", "%PDF-1.6");
  toMarkdown.mockResolvedValue({
    format: "text",
    data:
      "Section one ".repeat(1200) +
      "Yearly tuition EUR 3400 " +
      "addendum ".repeat(1900),
  });
  await read();
  const answer = await mediaCommand(
    env,
    user,
    "/file " + id + " tuition",
    signal,
    true,
  );
  expect(answer).toContain("Yearly tuition EUR 3400");
  expect(answer).toContain('"partial":true');
  expect(answer?.length).toBeLessThanOrEqual(8000);
});

test("handles the Workers AI non-streaming receipt envelope", async () => {
  const { run, read } = setup();
  run.mockResolvedValueOnce({
    result: { choices: [{ message: { content: "Coffee Shop EUR 25.00" } }] },
    usage: {},
  });
  expect(await read()).toEqual({
    photoAnswer: "Coffee Shop EUR 25.00",
    text: expect.stringContaining("Coffee Shop EUR 25.00"),
  });
  expect(run).toHaveBeenCalledWith(
    expect.stringContaining("gemma-4"),
    expect.objectContaining({ stream: false }),
    expect.anything(),
  );
});

test("a photo without a caption uses the Telegram language and retains the visual answer", async () => {
  const { run, env } = setup();
  const media = mediaInput(
    parse({
      from: { id: 123, is_bot: false, language_code: "fr" },
      photo: [{ file_id: "photo" }],
    }),
  );
  if (!media) {
    throw new Error("Expected image input");
  }
  run.mockResolvedValueOnce({
    choices: [{ message: { content: "Du chocolat noir à 85 %." } }],
  });
  expect(await readMedia(env, media, signal, true, user, id)).toEqual({
    text: expect.stringContaining("Du chocolat noir à 85 %."),
    photoAnswer: "Du chocolat noir à 85 %.",
  });
  expect(run).toHaveBeenCalledWith(
    expect.any(String),
    expect.objectContaining({
      messages: expect.arrayContaining([
        expect.objectContaining({
          role: "user",
          content: expect.arrayContaining([
            { type: "text", text: expect.stringContaining("in fr.") },
          ]),
        }),
      ]),
    }),
    expect.anything(),
  );
});

test("Recall an Italian restaurant by photo after four weeks, then lose the index on removal or expiry", async () => {
  const { env, run, read, files } = setup();
  run.mockResolvedValue({
    choices: [{ message: { content: "Restaurant italien Trattoria Bella" } }],
  });
  const text =
    "Tu te souviens du restaurant italien que je t'avais montré en photo le mois dernier ?";
  expect(photoQuery(text)).toBe(true);
  await read();
  const [photo] = files.values();
  if (!photo) {
    throw new Error("Photo missing");
  }
  photo.uploaded = new Date(Date.now() - 28 * 86400000);
  expect(await findPhoto(env, user, text)).toBe(id);
  expect(await findPhoto(env, "other", text)).toBeUndefined();
  expect(await findPhoto(env, user, "photo de vélo")).toBeUndefined();
  photo.uploaded = new Date(Date.now() - 31 * 86400000);
  expect(await findPhoto(env, user, text)).toBeUndefined();
  expect(files.size).toBe(0);
});

test("Generated reports stay tenant scoped and cannot masquerade as an image upload", async () => {
  const { env } = setup();
  const data = new TextEncoder().encode("Lava,400");
  await saveMedia(
    env,
    user,
    id,
    { mime: "text/csv", data },
    signal,
    undefined,
    "csv",
  );
  expect((await getReport(env, user, id))?.name).toBe("lava.csv");
  expect(await getReport(env, "other", id)).toBeUndefined();
  expect(await getMediaFile(env, user, id)).toBeUndefined();
  await mediaCommand(env, user, "/deletefile " + id, signal, true);
  expect(await getReport(env, user, id)).toBeUndefined();
});
