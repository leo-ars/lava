import { useInstruction, useTool } from "@flue/runtime";
import { env } from "cloudflare:workers";
import * as v from "valibot";
import { mailKey } from "../mail.ts";
import { publicTelegram, telegramBridge } from "../telegram-api.ts";

export function registerMail(name: string, source: string) {
  if (!env.MAIL_DOMAIN || !env.EMAIL) {
    useInstruction("Email sending is unavailable. Draft in chat only.");
    return;
  }
  useInstruction(
    "Lava has no Gmail or personal inbox access. /email shows your agent address and verifies your personal CC. /inbox lists incoming Lava mail. Never claim to have sent mail. Only Telegram confirmation can send. For a draft without a recipient just write it here. Never add private history, saved notes or secrets to an email unless requested explicitly.",
  );
  const recipients = source.match(/[\w.%+-]+@[\w.-]+\.[a-z]{2,}/giu);
  if (!recipients?.length || source.startsWith("Forwarded text:")) {
    return;
  }
  useTool({
    name: "prepare_email",
    description:
      "When the user asks to email someone, prepare one plain text message for Telegram review. Use an exact address in the latest user request, infer a short subject and body. Lava adds the verified CC automatically. If verification_required, ask for /email their-personal-address. No sending or additional approval questions.",
    input: v.object({ to: v.string(), subject: v.string(), text: v.string() }),
    durable: true,
    async run({ data, step }) {
      if (!recipients.includes(data.to)) {
        return { output: "invalid_recipient" };
      }
      const output = await step.do("draft_email", () =>
        telegramBridge(env, publicTelegram ? name : undefined).prepareEmail(
          name,
          mailKey(source),
          data,
        ),
      );
      return { output };
    },
  });
}
