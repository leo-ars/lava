import type { CloudflareContext } from "@flue/runtime/cloudflare";
import { z } from "zod";
import {
  pendingAlarms,
  scheduleAlarm,
  type Alarm,
  type AlarmScheduler,
  type AlarmCreation,
} from "./alarms.ts";
import { rememberFocus } from "./work-focus.ts";

type Sql = CloudflareContext["storage"]["sql"];

const todoRecord = z.object({
  id: z.uuid(),
  text: z.string(),
  status: z.enum(["pending", "done", "canceled", "scheduled"]),
  updatedAt: z.number(),
});

export type Todo = z.infer<typeof todoRecord>;

export function initializeTodos(sql: Sql) {
  sql.exec(`
    CREATE TABLE IF NOT EXISTS panama_todos (
      id TEXT PRIMARY KEY,
      text TEXT NOT NULL,
      status TEXT NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS panama_todos_status ON panama_todos(status, updated_at);
  `);
}

export function listTodos(sql: Sql, limit: number) {
  return todoRecord.array().parse(
    sql
      .exec(
        `SELECT id, text, status, updated_at AS updatedAt FROM panama_todos
     WHERE status <> 'scheduled'
     ORDER BY CASE WHEN status = 'pending' THEN 0 ELSE 1 END, updated_at DESC, id
     LIMIT ?`,
        limit,
      )
      .toArray(),
  );
}

function findTodo(sql: Sql, id: string) {
  const [row] = sql
    .exec(
      "SELECT id, text, status, updated_at AS updatedAt FROM panama_todos WHERE id = ?",
      id,
    )
    .toArray();
  return row && todoRecord.parse(row);
}

export function addTodo(sql: Sql, id: string, text: string) {
  const existing = findTodo(sql, id);
  if (existing) {
    return existing.text === text ? existing.status : "conflict";
  }
  const [limitReached] = sql
    .exec(
      "SELECT id FROM panama_todos WHERE status = 'pending' LIMIT 1 OFFSET 49",
    )
    .toArray();
  if (limitReached) {
    return "limit";
  }
  sql.exec(
    "INSERT INTO panama_todos VALUES (?, ?, 'pending', ?)",
    id,
    text,
    Date.now(),
  );
  rememberFocus(sql, id, "todo");
  return "pending";
}

export function updateTodo(
  sql: Sql,
  id: string,
  status: "done" | "canceled" | "scheduled",
) {
  return (
    sql
      .exec(
        `UPDATE panama_todos SET updated_at = CASE WHEN status = ? THEN updated_at ELSE ? END, status = ?
     WHERE id = ? AND status IN ('pending', ?) RETURNING id`,
        status,
        Date.now(),
        status,
        id,
        status,
      )
      .toArray().length > 0
  );
}

export async function cancelWork(
  sql: Sql,
  scheduler: AlarmScheduler,
  id: string,
) {
  if (findTodo(sql, id)?.status === "canceled") {
    return true;
  }
  const pending = await pendingAlarms(sql, scheduler);
  const item = pending.find(({ alarm }) => alarm.id === id);
  if (!item || item.alarm.dueAt <= Date.now()) {
    return false;
  }
  sql.exec(
    `INSERT INTO panama_todos VALUES (?, ?, 'canceled', ?)
     ON CONFLICT(id) DO UPDATE SET status = 'canceled', updated_at = excluded.updated_at`,
    id,
    item.alarm.text,
    Date.now(),
  );
  await scheduler.cancelSchedule(item.scheduleId);
  return true;
}

export async function scheduleTodo(
  sql: Sql,
  scheduler: AlarmScheduler,
  alarm: Alarm,
): Promise<AlarmCreation> {
  const todo = findTodo(sql, alarm.id);
  if (!todo || (todo.status !== "pending" && todo.status !== "scheduled")) {
    return "conflict";
  }
  const result = await scheduleAlarm(sql, scheduler, {
    ...alarm,
    text: todo.text,
  });
  if (result === "scheduled") {
    updateTodo(sql, alarm.id, "scheduled");
  }
  return result;
}
