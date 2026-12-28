import { z } from "zod";
import type { VaultView } from "./vault.ts";
export const callbackUpdate = z.object({
  update_id: z.number().int().nonnegative(),
  callback_query: z
    .object({
      id: z.string().min(1).max(128),
      data: z.string().regex(/^lava:\d{1,2}:[a-f0-9-]{36}$/u),
      from: z.object({
        id: z.number().int().positive(),
        is_bot: z.literal(false),
      }),
      message: z.object({
        message_id: z.number().int().positive(),
        chat: z.object({
          type: z.literal("private"),
          id: z.number().int().positive(),
        }),
      }),
    })
    .refine((c) => c.from.id === c.message.chat.id),
});
export type Choice = { label: string; command: string };
export type Actions = Choice[][];
export type Receipt = {
  actions: Actions;
  version: string;
  expires: number;
  messageId: number;
};
export function resolveButton(
  receipt: Receipt | undefined,
  index: number,
  messageId: number,
  version: string,
  now: number,
) {
  if (
    !receipt ||
    receipt.expires <= now ||
    receipt.messageId !== messageId ||
    receipt.version !== version
  ) {
    return undefined;
  }
  return receipt.actions.flat()[index]?.command;
}
export function keyboard(
  rows: Actions,
  token: string,
  origin?: string,
  vault?: VaultView,
) {
  let index = 0;
  const buttons: (
    | { text: string; callback_data: string }
    | { text: string; web_app: { url: string } }
  )[][] = rows.map((row) =>
    row.map(({ label }) => ({
      text: label,
      callback_data: `lava:${index++}:${token}`,
    })),
  );
  if (origin) {
    buttons.push([
      {
        text:
          vault === "card"
            ? "💳 Mes cartes"
            : vault
              ? "🔐 Mes identifiants"
              : "🔥 Mon espace",
        web_app: {
          url:
            origin +
            "/browser-control?panel=1" +
            (vault ? "&vault=" + vault : ""),
        },
      },
    ]);
  }
  return { inline_keyboard: buttons };
}
export function reviewActions(kind: string, code: string): Actions {
  return [
    [
      { label: "✅ Confirmer", command: `/confirm-${kind} ${code}` },
      { label: "✏️ Modifier", command: `/edit-${kind} ${code}` },
      { label: "Annuler", command: `/discard-${kind} ${code}` },
    ],
  ];
}
export function routineActions(id: string, paused: boolean): Actions {
  return [
    [
      {
        label: paused ? "▶ Reprendre" : "⏸ Pause",
        command: `/routine ${paused ? "resume" : "pause"} ${id}`,
      },
      { label: "Arrêter", command: `/routine stop ${id}` },
    ],
  ];
}
