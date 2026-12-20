import type { CloudflareContext } from "@flue/runtime/cloudflare";
import { z } from "zod";
import { initializeFocus, rememberFocus } from "./work-focus.ts";

type Sql = CloudflareContext["storage"]["sql"];

export const alarmInput = z.strictObject({
  id: z.uuid(),
  kind: z.enum(["reminder", "task"]),
  text: z.string().trim().min(1).max(500),
  dueAt: z.number().int().positive().max(8_640_000_000_000_000),
});
const taskResult = z.object({
  status: z.enum(["done", "blocked"]),
  summary: z.string().trim().min(1).max(500),
});
export const firedAlarm = alarmInput.extend({
  firedAt: z.number(),
  outcome: z.enum(["reminded", "queued", "failed", "completed", "aborted"]),
  submissionId: z
    .string()
    .nullish()
    .transform((id) => id ?? undefined),
  result: taskResult.optional(),
});
export const alarmList = z.object({
  upcoming: z.array(alarmInput),
  recent: z.array(firedAlarm),
});

export type Alarm = z.infer<typeof alarmInput>;
const scheduledAlarm = alarmInput.extend({ revision: z.uuid().optional() });
export type ScheduledAlarm = z.infer<typeof scheduledAlarm>;
export type FiredAlarm = z.infer<typeof firedAlarm>;
export type AlarmList = z.infer<typeof alarmList>;
export type AlarmCreation = "scheduled" | "conflict" | "past" | "limit";
export const alarmMessages = {
  past: "Choose a time in the future.",
  limit: "Cancel an alarm before scheduling more than 50.",
  conflict:
    "This alarm could not be scheduled. Refresh the list and try again.",
};

const alarmTimestamp = z.iso.datetime({ offset: true });
const secondsPerUnit = new Map([
  ["s", 1],
  ["m", 60],
  ["h", 3_600],
  ["d", 86_400],
]);

export function parseAlarmMoment(when: string) {
  const relative = /^(?:in )?([1-9]\d{0,8})([smhd])$/u.exec(when.trim());
  const delay = relative
    ? Number(relative[1]) * (secondsPerUnit.get(relative[2] ?? "") ?? 0) * 1_000
    : 0;
  if (!delay && !alarmTimestamp.safeParse(when).success) {
    return null;
  }
  return { delay, absolute: delay ? 0 : Date.parse(when) };
}

export function parseAlarmTime(input: string) {
  const match = /^(in [1-9]\d{0,8}[smhd]|\S+) +(.+)$/u.exec(input);
  const time = match?.[1] && parseAlarmMoment(match[1]);
  return match?.[2] && time ? { ...time, text: match[2] } : null;
}

export const alarmCallback = "firePanamaAlarm";

export interface AlarmScheduler {
  schedule(
    when: Date,
    callback: typeof alarmCallback,
    payload: ScheduledAlarm,
    options?: { idempotent: boolean },
  ): Promise<unknown>;
  listSchedules(criteria: {
    type: "scheduled";
  }): Promise<{ id: string; callback: string; payload: unknown }[]>;
  cancelSchedule(id: string): Promise<boolean>;
}

export function isCurrentAlarm(sql: Sql, alarm: ScheduledAlarm) {
  const [move] = sql
    .exec("SELECT revision FROM panama_alarm_moves WHERE id = ?", alarm.id)
    .toArray();
  return move?.["revision"] === alarm.revision && !didAlarmFire(sql, alarm.id);
}

export async function pendingAlarms(sql: Sql, scheduler: AlarmScheduler) {
  const schedules = await scheduler.listSchedules({ type: "scheduled" });
  return schedules
    .filter(({ callback }) => callback === alarmCallback)
    .map(({ id, payload }) => ({
      scheduleId: id,
      alarm: scheduledAlarm.parse(payload),
    }))
    .filter(({ alarm }) => isCurrentAlarm(sql, alarm));
}

async function arm(scheduler: AlarmScheduler, alarm: ScheduledAlarm) {
  await scheduler.schedule(
    new Date(Math.ceil(alarm.dueAt / 1_000) * 1_000),
    alarmCallback,
    alarm,
    { idempotent: true },
  );
}

export async function moveAlarm(
  sql: Sql,
  scheduler: AlarmScheduler,
  id: string,
  dueAt: number,
  revision: string,
): Promise<"scheduled" | "past" | "unavailable"> {
  const current = (await pendingAlarms(sql, scheduler)).find(
    ({ alarm }) => alarm.id === id,
  );
  if (current?.alarm.revision === revision) {
    return "scheduled";
  }
  if (!current || current.alarm.dueAt <= Date.now()) {
    return "unavailable";
  }
  if (dueAt <= Date.now()) {
    return "past";
  }
  // Until the revision commits, an interrupted move leaves the original alarm active.
  await arm(scheduler, { ...current.alarm, revision, dueAt });
  sql.exec(
    "INSERT OR REPLACE INTO panama_alarm_moves VALUES (?, ?)",
    id,
    revision,
  );
  rememberFocus(sql, id, "alarm");
  await scheduler.cancelSchedule(current.scheduleId);
  return "scheduled";
}

export async function scheduleAlarm(
  sql: Sql,
  scheduler: AlarmScheduler,
  alarm: Alarm,
): Promise<AlarmCreation> {
  const pending = await pendingAlarms(sql, scheduler);
  const previous = sql
    .exec(
      `SELECT id, kind, text, due_at AS dueAt FROM panama_alarm_history WHERE id = ?`,
      alarm.id,
    )
    .toArray()[0];
  const existing = previous
    ? alarmInput.parse(previous)
    : pending.find((item) => item.alarm.id === alarm.id)?.alarm;
  if (existing) {
    return existing.dueAt === alarm.dueAt &&
      existing.kind === alarm.kind &&
      existing.text === alarm.text
      ? "scheduled"
      : "conflict";
  }
  if (didAlarmFire(sql, alarm.id)) {
    return "conflict";
  }
  if (alarm.dueAt <= Date.now()) {
    return "past";
  }
  if (pending.length >= 50) {
    return "limit";
  }
  await arm(scheduler, alarm);
  rememberFocus(sql, alarm.id, "alarm");
  return "scheduled";
}

export function initializeAlarms(sql: Sql) {
  initializeFocus(sql);
  sql.exec(`
    CREATE TABLE IF NOT EXISTS panama_alarm_history (
      id TEXT PRIMARY KEY,
      kind TEXT NOT NULL,
      text TEXT NOT NULL,
      due_at INTEGER NOT NULL,
      fired_at INTEGER NOT NULL,
      outcome TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS panama_alarm_recent ON panama_alarm_history(fired_at);
    CREATE TABLE IF NOT EXISTS panama_alarm_submissions (
      id TEXT PRIMARY KEY,
      submission_id TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS panama_alarm_moves (
      id TEXT PRIMARY KEY,
      revision TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS panama_task_results (
      id TEXT PRIMARY KEY,
      status TEXT NOT NULL,
      summary TEXT NOT NULL
    );
  `);
}

export function alarmHistory(sql: Sql, limit = 20) {
  return alarmList.shape.recent.parse(
    sql
      .exec(
        `SELECT h.id, h.kind, h.text, h.due_at AS dueAt, h.fired_at AS firedAt, h.outcome,
           s.submission_id AS submissionId, r.status AS resultStatus, r.summary AS resultSummary
         FROM panama_alarm_history h LEFT JOIN panama_alarm_submissions s ON s.id = h.id
         LEFT JOIN panama_task_results r ON r.id = h.id
         ORDER BY h.fired_at DESC, h.id LIMIT ?`,
        limit,
      )
      .toArray()
      .map(
        ({
          id,
          kind,
          text,
          dueAt,
          firedAt,
          outcome,
          submissionId,
          resultStatus,
          resultSummary,
        }) => ({
          id,
          kind,
          text,
          dueAt,
          firedAt,
          outcome,
          submissionId,
          result:
            resultStatus === null
              ? undefined
              : { status: resultStatus, summary: resultSummary },
        }),
      ),
  );
}

export function recordTaskResult(
  sql: Sql,
  id: string,
  result: z.infer<typeof taskResult>,
) {
  sql.exec(
    "INSERT OR REPLACE INTO panama_task_results VALUES (?, ?, ?)",
    id,
    result.status,
    result.summary,
  );
}

export function didAlarmFire(sql: Sql, id: string) {
  return (
    sql
      .exec(
        `SELECT id FROM panama_alarm_history WHERE id = ? AND outcome <> 'failed'
         UNION ALL SELECT id FROM panama_todos WHERE id = ? AND status = 'canceled'`,
        id,
        id,
      )
      .toArray().length > 0
  );
}

export function recordAlarm(
  sql: Sql,
  alarm: Alarm,
  outcome: FiredAlarm["outcome"],
  submissionId?: string,
) {
  sql.exec(
    `INSERT INTO panama_alarm_history (id, kind, text, due_at, fired_at, outcome)
     VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET outcome = excluded.outcome, fired_at = excluded.fired_at
     WHERE panama_alarm_history.outcome = 'failed'`,
    alarm.id,
    alarm.kind,
    alarm.text,
    alarm.dueAt,
    Date.now(),
    outcome,
  );
  if (submissionId) {
    sql.exec(
      "INSERT OR IGNORE INTO panama_alarm_submissions VALUES (?, ?)",
      alarm.id,
      submissionId,
    );
  }
}
