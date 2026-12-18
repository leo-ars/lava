import { WorkerEntrypoint } from "cloudflare:workers";
import {
  publicTelegram,
  telegramBridge,
  telegramConversationId,
  telegramPairingStart,
  type TelegramUpdate,
} from "./telegram-api.ts";

export class PublicTelegramIngress extends WorkerEntrypoint {
  browserHandoff(conversationId: string, ticket: string) {
    if (!publicTelegram) {
      return { status: "unavailable" };
    }
    return this.env.FLUE_ASSISTANT_AGENT.getByName(
      conversationId,
    ).browserControl({
      ticket,
    });
  }

  async accept(update: TelegramUpdate) {
    if (
      !publicTelegram ||
      telegramPairingStart.test(update.message.text ?? "")
    ) {
      return;
    }
    const conversationId = telegramConversationId(update.message.from.id);
    await telegramBridge(this.env, conversationId).accept(update);
  }
}

declare global {
  namespace Cloudflare {
    interface Env {
      PUBLIC_TELEGRAM: Service<PublicTelegramIngress>;
    }
  }
}
