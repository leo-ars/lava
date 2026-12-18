import type { CloudflareContext } from "@flue/runtime/cloudflare";
import { env } from "cloudflare:workers";
import { z } from "zod";
import { alarmInput, alarmMessages, parseAlarmTime } from "../alarms.ts";
import { publicTelegram } from "../telegram-api.ts";
import { runResearch } from "./research-tools.ts";

export function isResearchCommand(text: string) {
  return /^\/(?:search|read)(?:\s|$)/u.test(text);
}

export function isFormConfirmation(text: string) {
  return /^\/confirm-form(?:\s|$)/u.test(text);
}

export function isBrowserConfirmation(text: string) {
  return /^\/confirm-browser(?:\s|$)/u.test(text);
}

export function isChatCommand(text: string) {
  return /^\/(?:search|read|remind|task|confirm-form|confirm-browser)(?:\s|$)/u.test(
    text,
  );
}

export async function runChatCommand(
  sql: CloudflareContext["storage"]["sql"],
  id: string,
  body: string,
  conversationId: string,
  signal: AbortSignal,
) {
  const match = /^\/(search|read|remind|task)(?:[ \t]+([^\r\n]+))?$/u.exec(
    body,
  );
  const command = match?.[1];
  const input = match?.[2]?.trim() ?? "";
  if (!match && isResearchCommand(body)) {
    return {
      message:
        "Use /search with public terms or /read with one public HTTPS URL.",
    };
  }
  if (command === "search" || command === "read") {
    if (!input || input.length > (command === "search" ? 1_024 : 2_048)) {
      return {
        message:
          "Use /search with public terms or /read with one public HTTPS URL.",
      };
    }
    if (import.meta.env.DEV && env.LOCAL_DEMO === "on") {
      return {
        message: "Public research is unavailable in the local demo.",
        command,
        input,
      };
    }
    signal.throwIfAborted();
    const claim = sql
      .exec(
        "INSERT OR IGNORE INTO panama_commands (id, started_at) VALUES (?, ?) RETURNING id",
        id,
        Date.now(),
      )
      .toArray();
    if (claim.length === 0) {
      return {
        message:
          "The previous research attempt was interrupted. Submit the command again to retry.",
      };
    }
    return runResearch(command, input, signal);
  }

  if (publicTelegram) {
    return {
      message: "Scheduled AI tasks are only available to the linked owner.",
    };
  }
  const alarm = parseAlarmTime(input);
  if ((command !== "remind" && command !== "task") || !alarm) {
    return {
      message:
        "Use /remind in 20m Check the oven, or /task 2030-06-15T09:00:00-04:00 Draft a packing list.",
    };
  }
  signal.throwIfAborted();
  const now = Date.now();
  const [record] = sql
    .exec(
      `INSERT INTO panama_commands (id, started_at) VALUES (?, ?)
     ON CONFLICT(id) DO UPDATE SET id = excluded.id RETURNING started_at`,
      id,
      now,
    )
    .toArray();
  const startedAt = z.number().parse(record?.["started_at"]);
  const parsed = alarmInput.safeParse({
    id,
    kind: command === "task" ? "task" : "reminder",
    text: alarm.text,
    dueAt: alarm.delay ? startedAt + alarm.delay : alarm.absolute,
  });
  if (!parsed.success) {
    return {
      message: "Enter a valid alarm time and text up to 500 characters.",
    };
  }
  const result = await env.FLUE_ASSISTANT_AGENT.getByName(
    conversationId,
  ).createAlarm(parsed.data);
  return result === "scheduled"
    ? {
        status: result,
        ...parsed.data,
        dueAt: new Date(parsed.data.dueAt).toISOString(),
      }
    : { message: alarmMessages[result] };
}
