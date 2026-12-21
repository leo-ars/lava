import type { CloudflareContext } from "@flue/runtime/cloudflare";
import { z } from "zod";

type Sql = CloudflareContext["storage"]["sql"];
type Kv = Pick<SyncKvStorage, "get" | "put">;
type Store = Sql | Kv;
const key = "lava-usage";
const limits = {
  model: 25,
  embedding: 5,
  web: 4,
  browser: 3,
  photo: 4,
  pdf: 4,
  voice: 8,
  tts: 8,
};
type Kind = keyof typeof limits;
type Media = Extract<Kind, "photo" | "pdf" | "voice" | "tts">;
export type Tokens = { input: number; output: number };

const counts = z.object({
  model: z.number(),
  embedding: z.number(),
  web: z.number(),
  browser: z.number(),
  photo: z.number(),
  pdf: z.number(),
  voice: z.number(),
  tts: z.number(),
  input: z.number(),
  output: z.number(),
});
const usage = z.object({
  day: z.number(),
  total: counts,
  missions: z.record(z.uuid(), counts),
});
type Usage = z.infer<typeof usage> & { messages?: number };
const empty = () => ({
  model: 0,
  embedding: 0,
  web: 0,
  browser: 0,
  photo: 0,
  pdf: 0,
  voice: 0,
  tts: 0,
  input: 0,
  output: 0,
});

export function utcDay(now = Date.now()) {
  return Math.floor(now / 86_400_000);
}

export function allowBurst(kv: Kv, now: number) {
  const cutoff = Math.max(now - 60000, utcDay(now) * 86400000 - 1);
  const recent = (kv.get<number[]>("lava-burst") ?? []).filter(
    (t) => t > cutoff && t <= now,
  );
  if (recent.length >= 8) {
    return false;
  }
  kv.put("lava-burst", [...recent, now]);
  return true;
}

export function usageToday(store: Store, day = utcDay()): Usage {
  let data: unknown;
  let messages: number | undefined;
  if ("exec" in store) {
    store.exec(
      "CREATE TABLE IF NOT EXISTS lava_usage (id INTEGER PRIMARY KEY, data TEXT NOT NULL)",
    );
    const row = store
      .exec("SELECT data FROM lava_usage WHERE id=1")
      .toArray()[0];
    if (row) {
      data = JSON.parse(String(row["data"]));
    }
  } else {
    data = store.get(key);
    const quota = store.get<{ day: number; count: number }>("message-quota");
    messages = quota?.day === day ? quota.count : 0;
  }
  const value = data ? usage.parse(data) : undefined;
  const result =
    value?.day === day ? value : { day, total: empty(), missions: {} };
  return messages === undefined ? result : { ...result, messages };
}

function write(store: Store, value: Usage) {
  if ("exec" in store) {
    store.exec(
      "INSERT OR REPLACE INTO lava_usage(id,data) VALUES(1,?)",
      JSON.stringify(value),
    );
  } else {
    store.put(key, {
      day: value.day,
      total: value.total,
      missions: value.missions,
    });
  }
}

// Reserve synchronously inside one tenant before hitting the global circuit breaker.
export async function account(
  env: Cloudflare.Env,
  guest: boolean,
  store: Store | undefined,
  kind: Kind,
  mission?: string,
  tokens?: Tokens,
  groupSize = 1,
) {
  const day = utcDay();
  const current = store && usageToday(store, day);
  // A single five-source comparison can finish while the shared budget has room.
  const extra =
    kind === "web" &&
    groupSize === 5 &&
    mission &&
    current?.missions[mission]?.web === 4
      ? 1
      : 0;
  if (current && guest && current.total[kind] >= limits[kind] + extra) {
    return false;
  }
  if (current) {
    current.total[kind]++;
    write(store, current);
  }
  if (guest) {
    const budget = env.PUBLIC_MODEL_BUDGET.getByName("daily");
    const personal = current ? current.total[kind] - 1 : 0;
    let allowed: boolean;
    if (kind === "browser") {
      allowed = await budget.reserveBrowser(personal);
    } else if (kind === "web") {
      allowed = await budget.reserveResearch(personal);
    } else {
      allowed = await budget.reserve(personal);
    }
    if (!allowed || day !== utcDay()) {
      if (store) {
        const latest = usageToday(store);
        if (latest.day === day && latest.total[kind] > 0) {
          latest.total[kind]--;
          write(store, latest);
        }
      }
      return false;
    }
  }
  if (store && (tokens || mission)) {
    const latest = usageToday(store);
    if (tokens) {
      latest.total.input += tokens.input;
      latest.total.output += tokens.output;
    }
    if (mission && z.uuid().safeParse(mission).success) {
      const row = latest.missions[mission] ?? empty();
      row[kind]++;
      row.input += tokens?.input ?? 0;
      row.output += tokens?.output ?? 0;
      latest.missions[mission] = row;
    }
    write(store, latest);
  }
  return true;
}

export function reserveMedia(
  env: Cloudflare.Env,
  guest: boolean,
  kv: Kv | undefined,
  kind: Media,
) {
  return account(env, guest, kv, kind);
}

// The provider requests OpenAI-compatible usage chunks. Pass bytes through unchanged,
// retaining only a bounded partial SSE line. Keep the reservation on interruption.
export function meteredResponse(
  response: Response,
  store: Store,
  reserved: Tokens,
  day: number,
) {
  if (!response.body || !response.ok) {
    return response;
  }
  const decoder = new TextDecoder();
  let remainder = "";
  let final: Tokens | undefined;
  const body = response.body.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        controller.enqueue(chunk);
        const lines = (
          remainder + decoder.decode(chunk, { stream: true })
        ).split("\n");
        remainder = (lines.pop() ?? "").slice(-8192);
        for (const line of lines) {
          if (
            !line.startsWith("data:") ||
            !line.includes('"usage"') ||
            line.length > 8192
          ) {
            continue;
          }
          try {
            const result = z
              .object({
                usage: z.object({
                  prompt_tokens: z.int().nonnegative(),
                  completion_tokens: z.int().nonnegative(),
                }),
              })
              .safeParse(JSON.parse(line.slice(5)));
            if (result.success) {
              final = {
                input: result.data.usage.prompt_tokens,
                output: result.data.usage.completion_tokens,
              };
            }
          } catch {
            /* Non-JSON SSE events belong to the provider. */
          }
        }
      },
      flush() {
        if (!final || utcDay() !== day) {
          return;
        }
        const latest = usageToday(store);
        if (
          latest.total.input < reserved.input ||
          latest.total.output < reserved.output
        ) {
          return;
        }
        latest.total.input += final.input - reserved.input;
        latest.total.output += final.output - reserved.output;
        write(store, latest);
      },
    }),
  );
  return new Response(body, response);
}

function estimate({ input, output }: Tokens) {
  return ((input * 0.3 + output * 1.2) / 1e6).toFixed(5);
}

export function usageText(
  agent: Usage,
  media: Usage,
  guest: boolean,
  messageLimit?: number,
) {
  function count(kind: Kind) {
    const calls = agent.total[kind] + media.total[kind];
    return guest ? `${calls}/${Math.max(calls, limits[kind])}` : String(calls);
  }
  return [
    "Usage du jour · UTC",
    ...(guest && messageLimit
      ? [`Messages ${media.messages ?? 0}/${messageLimit} · 8 par minute`]
      : []),
    `IA ${count("model")} · Mémoire ${count("embedding")}`,
    `Web ${count("web")} · Navigateur ${count("browser")}`,
    `Images ${count("photo")} · PDF ${count("pdf")}`,
    `Transcriptions ${count("voice")} · Réponses vocales ${count("tts")}`,
    `IA texte estimée ≈ ${estimate(agent.total)} USD (hors autres services, plafond de réponse si usage inconnu).`,
    ...Object.entries(agent.missions)
      .slice(0, 20)
      .map(
        ([id, row]) =>
          `Mission ${id.slice(0, 8)} · ${row.web} web · ${row.model} IA ≈ ${estimate(row)} USD`,
      ),
    ...(guest ? ["Les limites globales du service s’appliquent aussi."] : []),
  ].join("\n");
}
