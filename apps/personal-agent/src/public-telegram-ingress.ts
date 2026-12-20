import { WorkerEntrypoint } from "cloudflare:workers";
import {
  publicTelegram,
  telegramBridge,
  telegramConversationId,
  telegramPairingStart,
  type TelegramUpdate,
} from "./telegram-api.ts";

import type { Letter } from "./mail.ts";
import type { PanelAction } from "./panel.ts";
import { deliverLetter } from "./mail-routing.ts";
export class PublicTelegramIngress extends WorkerEntrypoint {
  async receiveMail(alias: string, letter: Letter): Promise<boolean> {
    return publicTelegram && (await deliverLetter(this.env, alias, letter));
  }
  async panel(userId: number, action: PanelAction) {
    if (!publicTelegram) {
      return null;
    }
    return telegramBridge(this.env, telegramConversationId(userId)).panel(
      userId,
      action,
    );
  }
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
