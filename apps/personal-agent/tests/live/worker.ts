import { readSubmissionReply } from "@flue/sdk";
import { conversationClient } from "../../src/agents/assistant.ts";
import { readHistory } from "../../src/conversation-storage.ts";
import { chatDelivery } from "../../src/conversation.ts";
import { evaluate } from "./agent.ts";

function session(env: Cloudflare.Env) {
  const id = "eval-" + crypto.randomUUID();
  const agent = env.FLUE_ASSISTANT_AGENT.getByName(id);
  const client = conversationClient(env, id);
  return {
    async erase() {
      try {
        await agent.eraseConversation();
      } catch {
        // Some runtime versions reject the pending RPC on destroy(). Verify with a fresh stub.
        const state =
          await env.FLUE_ASSISTANT_AGENT.getByName(id).exportRecords();
        if (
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
      const review = text.startsWith("Telegram attachment · ")
        ? null
        : await agent.reviewWork(text);
      if (review) {
        return { reply: review, state: await agent.exportRecords() };
      }
      const key = crypto.randomUUID();
      const signal = AbortSignal.timeout(60000);
      const { submissionId } = await client.send({
        message: chatDelivery(text, key),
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
      if (!Number.isInteger(index) || index < 0 || index >= 5) {
        throw new Error("Invalid scenario batch");
      }
      // oxlint-disable-next-line no-await-in-loop -- Bound inference concurrency.
      const results = await evaluate(index, () => session(env));
      console.log("EVAL", index, JSON.stringify(results));
      message.ack();
    }
  },
};
