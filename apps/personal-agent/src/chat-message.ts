import type { FlueConversationMessage } from "@flue/sdk";

export const ownerCommandTag = "panama_owner_command";

export function isOutgoing(message: FlueConversationMessage) {
  return message.role === "user" || message.signal?.tagName === ownerCommandTag;
}

export function visibleMessages(messages: FlueConversationMessage[]) {
  return messages.filter(
    (message) =>
      isOutgoing(message) ||
      (message.display === "visible" && !message.settlement),
  );
}

export function messageText(message: FlueConversationMessage) {
  return message.parts
    .flatMap((part) => (part.type === "text" ? [part.text] : []))
    .join("");
}
