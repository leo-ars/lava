import { Buffer } from "node:buffer";
import { telegramCall } from "./telegram-api.ts";
import { reserveMedia } from "./usage.ts";

// Workers AI Aura supports English and Spanish. Use the existing text
// response for French, sensitive replies or long messages.
function voiceModel(text: string) {
  if (
    text.length > 900 ||
    !text.trim() ||
    /https?:|\/confirm|password|mot de passe|(?:\d[ -]?){12}/iu.test(text)
  ) {
    return undefined;
  }
  if (
    /[¿¡ñ]|\b(?:hola|mañana|gracias|puedes|para|listo|encuentra|tienes|quieres|tengo|estoy)\b/iu.test(
      text,
    )
  ) {
    return "@cf/deepgram/aura-2-es";
  }
  if (
    /[àâçèéêëîïœùû]|\b(?:je|tu|vous|voici|votre|bonjour|pour|salut|merci|avec|demain|rappel|dans|heure|sur|c'est|suis|est|ton|mon|les|bien)\b/iu.test(
      text,
    )
  ) {
    return undefined;
  }
  return "@cf/deepgram/aura-2-en";
}

async function audioBytes(result: unknown) {
  if (result instanceof ReadableStream) {
    return new Response(result).arrayBuffer();
  }
  if (result instanceof ArrayBuffer) {
    return result;
  }
  if (result instanceof Uint8Array) {
    return result.slice().buffer;
  }
  if (typeof result === "string" && result.length < 6_000_000) {
    return new Uint8Array(Buffer.from(result, "base64")).buffer;
  }
  return undefined;
}

export async function speakReply(
  env: Cloudflare.Env,
  chatId: number,
  text: string,
  signal: AbortSignal,
  guest: boolean,
  kv?: DurableObjectStorage["kv"],
) {
  const model = voiceModel(text);
  if (!model) {
    return false;
  }
  try {
    if (!(await reserveMedia(env, guest, kv, "tts"))) {
      return false;
    }
    const timeout = AbortSignal.any([signal, AbortSignal.timeout(25000)]);
    const result = await env.AI.run(
      model,
      { text, encoding: "opus", container: "ogg" },
      { signal: timeout },
    );
    const bytes = await audioBytes(result);
    if (!bytes || bytes.byteLength > 4 * 1024 * 1024) {
      return false;
    }
    const header = Buffer.from(bytes).toString("hex", 0, 4);
    const ogg = header === "4f676753";
    // Some Workers AI releases return MPEG regardless of requested container.
    if (!ogg && !/^(?:494433|ff[ef])/u.test(header)) {
      return false;
    }
    const form = new FormData();
    form.set("chat_id", String(chatId));
    form.set("protect_content", "true");
    form.set(
      "voice",
      new Blob([bytes], { type: ogg ? "audio/ogg" : "audio/mpeg" }),
      ogg ? "lava.ogg" : "lava.mp3",
    );
    await telegramCall(env, "sendVoice", form, timeout);
    return true;
  } catch {
    return false;
  }
}
