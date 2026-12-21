import {
  FlueApiError,
  type FlueClient,
  type FlueConversationMessage,
  type FlueConversationSettlement,
} from "@flue/sdk";
import type { AlarmList } from "./alarms.ts";
import type { Memory } from "./memory.ts";
import type { Todo } from "./worklist.ts";
import { isOutgoing, messageText, visibleMessages } from "./chat-message.ts";

export const exportRecordLimit = 500;
const exportByteLimit = 8 * 1024 * 1024;

export async function readHistory(
  client: FlueClient,
  limit: number,
  signal: AbortSignal,
) {
  try {
    return await client.history({ limit, signal });
  } catch (error) {
    if (!(error instanceof FlueApiError) || error.status !== 404) {
      throw error;
    }
    return null;
  }
}

export function alarmOutcomes(
  alarms: AlarmList,
  settlements: FlueConversationSettlement[],
): AlarmList {
  const outcomes = new Map(
    settlements.map(({ submissionId, outcome }) => [submissionId, outcome]),
  );
  return {
    upcoming: alarms.upcoming,
    recent: alarms.recent.map((alarm) => {
      const outcome = alarm.submissionId && outcomes.get(alarm.submissionId);
      return outcome ? { ...alarm, outcome } : alarm;
    }),
  };
}

export async function currentAlarms(
  agent: { alarms(): Promise<AlarmList> },
  client: FlueClient,
  signal: AbortSignal,
) {
  const alarms = await agent.alarms();
  if (!alarms.recent.some(({ submissionId }) => submissionId)) {
    return alarms;
  }
  const history = await readHistory(client, 1, signal);
  return alarmOutcomes(alarms, history?.settlements ?? []);
}

export async function exportConversation(
  client: FlueClient,
  {
    goals,
    activity,
    routines,
    notes,
    alarms,
    todos,
  }: {
    goals?: unknown;
    activity?: unknown;
    routines?: unknown;
    notes: Memory[];
    alarms: AlarmList;
    todos: Todo[];
  },
  signal: AbortSignal,
) {
  if (
    notes.length > exportRecordLimit ||
    alarms.recent.length > exportRecordLimit ||
    todos.length > exportRecordLimit
  ) {
    return null;
  }
  const history = await readHistory(client, 25, signal);
  const pages: string[][] = [];
  const encoder = new TextEncoder();
  let count = 0;
  let bytes = 0;
  async function collect(page: {
    messages: FlueConversationMessage[];
    before?: string | null;
  }): Promise<boolean> {
    const messages = visibleMessages(page.messages).map((message) =>
      JSON.stringify({
        role: isOutgoing(message) ? "user" : "assistant",
        timestamp: message.timestamp,
        text: messageText(message),
      }),
    );
    count += page.messages.length;
    bytes += messages.reduce(
      (size, message) => size + encoder.encode(message).byteLength + 1,
      0,
    );
    if (count > exportRecordLimit || bytes > exportByteLimit) {
      return false;
    }
    pages.push(messages);
    return (
      !page.before ||
      collect(await client.historyBefore(page.before, { limit: 25, signal }))
    );
  }
  if (history && !(await collect(history))) {
    return null;
  }
  const data = JSON.stringify({
    version: 2,
    goals,
    activity,
    routines,
    notes,
    alarms: alarmOutcomes(alarms, history?.settlements ?? []),
    todos,
  });
  if (bytes + encoder.encode(data).byteLength + 20 > exportByteLimit) {
    return null;
  }
  return `${data.slice(0, -1)},"messages":[${pages.toReversed().flat().join(",")}]}`;
}
