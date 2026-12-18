import { isChatCommand } from "./agents/chat-command.ts";
import { ownerCommandTag } from "./chat-message.ts";

export function chatDelivery(body: string, id: string) {
  return isChatCommand(body)
    ? {
        kind: "signal" as const,
        type: ownerCommandTag,
        tagName: ownerCommandTag,
        body,
        attributes: { id },
      }
    : { kind: "user" as const, body };
}
