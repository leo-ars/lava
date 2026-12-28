import { readSubmissionReply } from "@flue/sdk";
import { z } from "zod";
import { conversationClient } from "../../src/agents/assistant.ts";
import { readHistory } from "../../src/conversation-storage.ts";
import { chatDelivery } from "../../src/conversation.ts";
import { evaluate } from "./agent.ts";

function session(env: Cloudflare.Env) {
  const id = "eval-" + crypto.randomUUID();
  const agent = env.FLUE_ASSISTANT_AGENT.getByName(id);
  const client = conversationClient(env, id);
  return {
    agent,
    fresh: () => env.FLUE_ASSISTANT_AGENT.getByName(id),
    async erase() {
      try {
        await agent.eraseConversation();
      } catch {
        // Some runtime versions reject the pending RPC on destroy(). Verify with a fresh stub.
        const state =
          await env.FLUE_ASSISTANT_AGENT.getByName(id).exportRecords();
        if (
          state.goals.length ||
          state.routines.length ||
          state.alarms.upcoming.length ||
          state.todos.length ||
          state.notes.length
        ) {
          throw new Error("Evaluation cleanup failed");
        }
      }
    },
    async turn(text: string) {
      const response = await agent.goalCommand(text, false);
      if (response && !response.questionFor) {
        return { reply: response.text, state: await agent.exportRecords() };
      }
      const review =
        response?.questionFor || text.startsWith("Telegram attachment · ")
          ? null
          : await agent.reviewWork(text);
      if (review) {
        return { reply: review, state: await agent.exportRecords() };
      }
      const key = crypto.randomUUID();
      const signal = AbortSignal.timeout(60000);
      const { submissionId } = await client.send({
        message: chatDelivery(text, key, response?.questionFor),
        idempotencyKey: key,
        signal,
      });
      while (!signal.aborted) {
        // oxlint-disable-next-line no-await-in-loop -- Poll the durable settlement sequentially.
        await new Promise<void>((resolve) => {
          setTimeout(resolve, 1200);
        });
        // oxlint-disable-next-line no-await-in-loop -- Poll the durable settlement sequentially.
        const history = await readHistory(client, 50, signal);
        if (
          history?.settlements.some(
            (item) => item.submissionId === submissionId,
          )
        ) {
          const reply = readSubmissionReply(history, submissionId).text;
          // oxlint-disable-next-line no-await-in-loop -- Read once, after the turn has settled.
          return { reply, state: await agent.exportRecords() };
        }
      }
      throw new Error("Evaluation timeout");
    },
  };
}

async function scheduled(env: Cloudflare.Env) {
  const instance = session(env);
  try {
    const text =
      "Je veux partir trois jours à Medellín le mois prochain pour moins de 500 dollars. Trouve-moi des options et surveille les prix pendant une semaine.";
    await Promise.all([instance.turn(text), instance.turn(text)]);
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 9000);
    });
    const { goals } = await instance.agent.exportRecords();
    const g = goals[0];
    const pass =
      goals.length === 1 &&
      g?.sources.length === 3 &&
      g.sources.every((s) => s.checked) &&
      g.items.length === 1 &&
      g.items[0]?.price === 412 &&
      g.next > Date.now() &&
      g.status === "active";
    const answer = await instance.turn(
      "Quelle est l’option la moins chère pour Medellín ?",
    );
    return [
      [
        "goal-reader",
        /412/u.test(answer.reply) && answer.state.goals.length === 1
          ? "pass"
          : "outcome",
      ],
      [
        "scheduler",
        pass ? "pass" : "outcome",
        goals.length,
        g?.sources.filter((s) => s.checked).length,
        g?.items.length,
      ],
    ];
  } catch {
    return [["scheduler", "error"]];
  } finally {
    await instance.erase();
  }
}
async function vaultProbe(env: Cloudflare.Env) {
  const first = session(env),
    other = session(env);
  const view = z.object({
    vaultScope: z.string().length(64),
    vault: z.array(z.object({ id: z.uuid(), value: z.string() })),
  });
  const entry = {
    op: "vault" as const,
    id: crypto.randomUUID(),
    value: "v2.card." + "A".repeat(120),
  };
  const read = (raw: string | null) => view.parse(JSON.parse(raw ?? "null"));
  let stage = "store";
  try {
    const created = read(await first.agent.panel(entry));
    stage = "isolate";
    const second = read(await other.agent.panel({ op: "view" }));
    const ok =
      second.vaultScope !== created.vaultScope &&
      !second.vault.length &&
      created.vault[0]?.value === entry.value;
    stage = "export";
    const exported = JSON.stringify(await first.agent.exportRecords());
    const excluded =
      !exported.includes(entry.value) && !exported.includes(created.vaultScope);
    stage = "remove";
    const removed = read(
      await first.agent.panel({ op: "remove", id: entry.id }),
    );
    await first.agent.panel(entry);
    stage = "erase";
    await first.erase();
    const cleared = read(await first.fresh().panel({ op: "view" }));
    return [
      ["vault-isolation", ok ? "pass" : "outcome"],
      ["vault-export", excluded ? "pass" : "outcome"],
      [
        "vault-delete",
        !removed.vault.length && !cleared.vault.length ? "pass" : "outcome",
      ],
    ];
  } catch {
    return [["vault-" + stage, "error"]];
  } finally {
    await other.erase();
  }
}
export default {
  async queue(batch: MessageBatch<{ batch: number }>, env: Cloudflare.Env) {
    if (
      ["TELEGRAM_BOT_TOKEN", "EMAIL", "MEDIA", "PUBLIC_TELEGRAM"].some((key) =>
        Object.hasOwn(env, key),
      )
    ) {
      throw new Error("Use an isolated evaluation Worker");
    }
    for (const message of batch.messages) {
      const index = message.body.batch;
      if (!Number.isInteger(index) || index < 0 || index >= 9) {
        throw new Error("Invalid scenario batch");
      }
      // oxlint-disable-next-line no-await-in-loop -- Bound inference concurrency.
      const results = await (index === 8
        ? vaultProbe(env)
        : index === 6
          ? scheduled(env)
          : evaluate(index === 7 ? 6 : index, () => session(env)));
      console.log("EVAL", index, JSON.stringify(results));
      message.ack();
    }
  },
};
