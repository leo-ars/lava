import { useInstruction, useTool } from "@flue/runtime";
import { env } from "cloudflare:workers";
import * as v from "valibot";
import { runMemoryCommand, type initializeMemory } from "../memory.ts";
import { preference, safeFact, settings, routines } from "../routines.ts";

export function registerPersonal(
  sql: Parameters<typeof initializeMemory>[0],
  name: string,
  source: string,
) {
  const agent = env.FLUE_ASSISTANT_AGENT.getByName(name);
  const prefs = settings(sql);
  const zone = prefs["zone"] ?? "Europe/Paris";
  useInstruction(
    `User timezone: ${zone}. Local time: ${new Date().toLocaleString("fr-FR", { timeZone: zone })}. Interpret clear implied commitments with a time as reminders even without the word remind. Tomorrow morning defaults to 09:00 local. Ask about ambiguous intent or timing. Never infer authorization to contact others. For recurring reminders and public page monitoring use create_routine, not schedule_work. A watch compares daily snapshots, not continuous monitoring. Never promise a match for unsupported conditions. Use list_routines and manage_routine to change them. For explicit durable personal preferences, city, language, or current projects from this user message use retain_fact automatically, unless sensitive, hypothetical, quoted, uncertain or declined. Quote only a short complete verbatim clause. Never save credentials, identifiers, private contact details or details of third parties. Mention what you saved and /memory. Only report successful tools. The user can open /panel to manage settings and use /browser to enter credentials or pay directly in Live View. Never ask for secrets in chat.`,
  );
  if (prefs["memory"] !== "off" && !preference(source)) {
    useTool({
      name: "retain_fact",
      description:
        "Remember a stable first-person fact from the current message. Use a short reusable topic, e.g. city, food, or project.",
      input: v.object({
        topic: v.pipe(v.string(), v.regex(/^[\p{L} -]{1,36}$/u)),
        quote: v.string(),
      }),
      run({ data }) {
        if (
          !safeFact(source, data.quote) ||
          !safeFact(source, source) ||
          !safeFact("topic " + data.topic, "topic " + data.topic)
        ) {
          return { output: { status: "skipped" } };
        }
        return {
          output: runMemoryCommand(
            sql,
            `Remember Auto · ${data.topic}: ${data.quote}`,
          ),
        };
      },
    });
  }
  useTool({
    name: "list_routines",
    description: "List current repeating reminders and monitors.",
    run() {
      return { output: routines(sql) };
    },
  });
  useTool({
    name: "manage_routine",
    description: "Pause, resume or stop an existing exact routine by ID.",
    input: v.object({
      id: v.pipe(v.string(), v.uuid()),
      action: v.picklist(["pause", "resume", "stop"]),
    }),
    async run({ data }) {
      return { output: await agent.changeRoutine(data.id, data.action) };
    },
  });
  useTool({
    name: "create_routine",
    description:
      "Set a recurring reminder or watch one public HTTPS URL supplied in this turn. Hour and minute in local time. For weekly specify weekday 0 Sunday ... 6 Saturday. URL without conditions alerts on change after the first baseline. Use below and currency for a single price, or match for literal text appearing. No URL means recurring text reminders. Optional until is an ISO end date.",
    input: v.object({
      text: v.string(),
      frequency: v.picklist(["daily", "weekdays", "weekly"]),
      hour: v.number(),
      minute: v.number(),
      weekday: v.optional(v.number()),
      url: v.optional(v.string()),
      below: v.optional(v.number()),
      currency: v.optional(v.picklist(["EUR", "GBP", "USD"])),
      match: v.optional(v.string()),
      until: v.optional(v.string()),
    }),
    durable: true,
    async run({ data, step }) {
      const { until, ...rest } = data;
      if (data.url && !source.includes(data.url)) {
        return { output: { status: "ask_for_public_url" } };
      }
      const result = await step.do("create_routine", () =>
        agent.addRoutine({
          ...rest,
          id: crypto.randomUUID(),
          zone,
          ...(until ? { until: Date.parse(until) } : {}),
        }),
      );
      return {
        output: {
          status: result.status,
          id: result.id ?? null,
          next: result.next ?? null,
          zone: result.zone ?? null,
        },
      };
    },
  });
}
