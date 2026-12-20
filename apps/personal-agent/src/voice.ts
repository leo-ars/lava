import { Buffer } from "node:buffer";
import { z } from "zod";
import { telegramCall, telegramToken, type VoiceNote } from "./telegram-api.ts";
import { reserveMedia } from "./usage.ts";

const maxBytes = 4 * 1024 * 1024;
const file = z.object({
  file_path: z.string().regex(/^voice\/[a-zA-Z0-9_-]+\.(?:oga|ogg|opus)$/u),
  file_size: z.number().int().positive().max(maxBytes).optional(),
});

export async function transcribeVoice(
  env: Cloudflare.Env,
  voice: VoiceNote,
  signal: AbortSignal,
  guest: boolean,
  kv?: DurableObjectStorage["kv"],
): Promise<{ text: string } | { error: string }> {
  if (voice.duration > 120 || (voice.file_size ?? 0) > maxBytes) {
    return {
      error: "Please send a shorter voice note (2 minutes, 4 MiB max).",
    };
  }
  try {
    const timeout = AbortSignal.any([signal, AbortSignal.timeout(25_000)]);
    const info = file.parse(
      await telegramCall(env, "getFile", { file_id: voice.file_id }, timeout),
    );
    const token = await telegramToken(env);
    // Workers rejects redirect: "error". Never follow redirects with a bot token.
    const response = await fetch(
      `https://api.telegram.org/file/bot${token}/${info.file_path}`,
      {
        redirect: "manual",
        signal: timeout,
      },
    );
    if (!response.ok || !response.body) {
      throw new Error("Missing audio");
    }
    let size = 0;
    const body = response.body.pipeThrough(
      new TransformStream<Uint8Array, Uint8Array>({
        transform(chunk, controller) {
          size += chunk.byteLength;
          if (size > maxBytes) {
            throw new Error("Audio too large");
          }
          controller.enqueue(chunk);
        },
      }),
    );
    const audio = Buffer.from(await new Response(body).arrayBuffer());
    if (audio.toString("ascii", 0, 4) !== "OggS") {
      throw new Error("Invalid audio");
    }
    if (!(await reserveMedia(env, guest, kv, "voice"))) {
      return {
        error:
          "Lava’s daily AI limit has been reached. Try again after midnight UTC.",
      };
    }
    const result = await env.AI.run(
      "@cf/openai/whisper-large-v3-turbo",
      {
        audio: audio.toString("base64"),
        task: "transcribe",
        vad_filter: true,
      },
      { signal: timeout },
    );
    const text = z.string().trim().min(1).max(8_000).parse(result.text);
    if (text.startsWith("/")) {
      return { error: "Please type commands and confirmations in Telegram." };
    }
    return { text };
  } catch {
    // Telegram download URLs contain the bot token. Never log the exception.
    return {
      error:
        "I couldn’t transcribe that voice note. Please try again or send text.",
    };
  }
}
