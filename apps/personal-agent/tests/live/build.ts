import { readFile, writeFile } from "node:fs/promises";
// This test-only build replaces the non-HTTP entry. It never changes the production config.
import { createBuilder } from "vite";
import { z } from "zod";
const builder = await createBuilder({
  build: { outDir: ".cloudflare/lava-eval" },
  mode: "public-telegram",
  plugins: [
    {
      name: "lava-eval-only",
      enforce: "pre",
      transform(source, id) {
        if (id.endsWith("/src/agents/assistant.ts")) {
          // Preserve the SDK scheduler and storage path. Avoid live searches and external delivery.
          const next = source.replace(
            "research: runResearch,",
            'research: async()=>({status:"searched",results:[{title:"Medellín",url:"https://example.com/trip",snippet:"USD 412"}]}),',
          );
          if (next === source) {
            throw new Error("Goal adapter missing");
          }
          return { code: next, map: null };
        }
        if (!id.endsWith("/src/cloudflare.ts")) {
          return null;
        }
        const next = source.replace(
          /import \{ email \} from "\.\/mail-routing\.ts";[\s\S]*$/u,
          'export {default} from "../tests/live/worker.ts";',
        );
        if (next === source) {
          throw new Error("Unexpected Worker entry");
        }
        return { code: next, map: null };
      },
    },
  ],
});
await builder.buildApp();

// Allowlist only isolated resources. Never copy a production name, R2 bucket,
// route, secret, service binding or Telegram delivery credential.
const file = ".cloudflare/lava-eval/personal_agent/wrangler.json";
const config = z
  .object({
    main: z.string(),
    compatibility_date: z.string(),
    compatibility_flags: z.array(z.string()),
    rules: z.array(z.unknown()),
    ai: z.object({ binding: z.literal("AI") }),
    durable_objects: z.object({
      bindings: z.array(z.object({ name: z.string(), class_name: z.string() })),
    }),
    exports: z.record(
      z.string(),
      z.object({
        type: z.literal("durable-object"),
        storage: z.literal("sqlite"),
      }),
    ),
  })
  .parse(JSON.parse(await readFile(file, "utf8")));
const name = "lava-eval-" + crypto.randomUUID().slice(0, 8);
await writeFile(
  file,
  JSON.stringify({
    ...config,
    name,
    workers_dev: false,
    preview_urls: false,
    observability: {
      enabled: true,
      logs: { enabled: true, invocation_logs: false },
    },
    queues: { consumers: [{ queue: name, max_batch_size: 1, max_retries: 0 }] },
  }),
);
console.log("Isolated evaluation", name);
