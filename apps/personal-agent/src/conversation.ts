import { isChatCommand } from "./agents/chat-command.ts";
import { ownerCommandTag } from "./chat-message.ts";
import { readerSignal } from "./goals/reader.ts";

export function chatDelivery(body: string, id: string, questionFor?: string) {
  if (questionFor) {
    return {
      kind: "signal" as const,
      type: readerSignal,
      tagName: ownerCommandTag,
      body,
      attributes: { goal: questionFor },
    };
  }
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
