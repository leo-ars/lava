import { createHash } from "node:crypto";
import { z } from "zod";
import type { settings } from "../routines.ts";
import { initializeFocus } from "../work-focus.ts";

export type Sql = Parameters<typeof settings>[0];
export const hour = 3600000;
export const day = 24 * hour;
export const digest = (value: string) =>
  createHash("sha256").update(value).digest("hex").slice(0, 24);
export const fold = (s: string) =>
  s
    .normalize("NFD")
    .replaceAll(/\p{M}/gu, "")
    .toLowerCase()
    .replaceAll(/\s+/gu, " ")
    .trim();

const item = z.object({
  key: z.string(),
  url: z.string(),
  title: z.string(),
  detail: z.string(),
  price: z.number().optional(),
  currency: z.string().optional(),
  score: z.number(),
  signal: z.string(),
  active: z.boolean(),
});
const source = z.object({
  input: z.string(),
  kind: z.enum(["search", "read"]),
  items: z.array(item),
  baseline: z.string().optional(),
  lines: z.array(z.string()).optional(),
  attempts: z.number(),
  next: z.number(),
  error: z.enum(["limited", "failed"]).optional(),
  checked: z.number().optional(),
});
const goal = z.object({
  id: z.uuid(),
  key: z.string(),
  title: z.string(),
  created: z.number(),
  status: z.enum(["active", "paused", "done", "stopped", "failed"]),
  sources: z.array(source),
  interval: z.number(),
  until: z.number(),
  next: z.number(),
  size: z.string().optional(),
  below: z.number().optional(),
  currency: z.string().optional(),
  mode: z.enum(["stock", "terms", "prices", "compare", "changes", "flight"]),
  feedback: z.record(z.string(), z.enum(["favorite", "hide"])),
  last: z.string().optional(),
  lease: z.string().optional(),
  notice: z
    .object({ id: z.string(), text: z.string(), retry: z.number().optional() })
    .optional(),
});
export type Goal = z.infer<typeof goal>;
export type Item = z.infer<typeof item>;
export type Source = z.infer<typeof source>;
export type Wake = { id: string; next: number };
export type Schedule = (when: Date, wake: Wake) => Promise<unknown>;

export function initGoals(sql: Sql) {
  initializeFocus(sql);
  sql.exec(
    "CREATE TABLE IF NOT EXISTS lava_goal_focus(slot INTEGER PRIMARY KEY,id TEXT,touched INTEGER)",
  );
  sql.exec(
    "CREATE TABLE IF NOT EXISTS lava_followup(slot INTEGER PRIMARY KEY,data TEXT,expires INTEGER)",
  );
  sql.exec(
    "CREATE TABLE IF NOT EXISTS lava_goals(id TEXT PRIMARY KEY,data TEXT NOT NULL)",
  );
  sql.exec(
    "CREATE TABLE IF NOT EXISTS lava_activity(seq INTEGER PRIMARY KEY,at INTEGER,action TEXT,ref TEXT)",
  );
}
export function logAction(sql: Sql, action: string, ref = "") {
  sql.exec(
    "INSERT INTO lava_activity(at,action,ref) VALUES(?,?,?)",
    Date.now(),
    action,
    ref,
  );
  sql.exec(
    "DELETE FROM lava_activity WHERE seq <= (SELECT max(seq)-100 FROM lava_activity)",
  );
}
export function activity(sql: Sql) {
  return sql
    .exec("SELECT at,action,ref FROM lava_activity ORDER BY seq DESC LIMIT 100")
    .toArray()
    .map((row) => ({
      at: Number(row["at"]),
      action: String(row["action"]),
      ref: String(row["ref"]),
    }));
}
function parse(value: unknown) {
  return goal.parse(JSON.parse(z.string().parse(value)));
}
export function goals(sql: Sql) {
  return sql
    .exec("SELECT data FROM lava_goals ORDER BY rowid DESC")
    .toArray()
    .map((row) => parse(row["data"]));
}
export function loadGoal(sql: Sql, id: string) {
  const row = sql
    .exec("SELECT data FROM lava_goals WHERE id=?", id)
    .toArray()[0];
  return row ? parse(row["data"]) : undefined;
}
export function persist(sql: Sql, g: Goal) {
  sql.exec(
    "INSERT INTO lava_goals VALUES(?,?) ON CONFLICT(id) DO UPDATE SET data=excluded.data",
    g.id,
    JSON.stringify(g),
  );
}
export function shortlist(g: Goal, all = false) {
  const rank = (i: Item) =>
    i.score + (g.feedback[i.key] === "favorite" ? 100 : 0);
  const items = new Map<string, Item>();
  for (const i of g.sources.flatMap((s) => (s.error && !all ? [] : s.items))) {
    if (!all && (!i.active || g.feedback[i.key] === "hide")) {
      continue;
    }
    const old = items.get(i.key);
    if (!old || rank(i) > rank(old)) {
      items.set(i.key, i);
    }
  }
  return [...items.values()].toSorted(
    (a, b) =>
      rank(b) - rank(a) ||
      (a.price ?? Infinity) - (b.price ?? Infinity) ||
      a.key.localeCompare(b.key),
  );
}
export function overview(g: Goal) {
  return {
    id: g.id,
    title: g.title,
    status: g.status,
    until: g.until,
    next: g.next,
    interval: g.interval,
    sources: g.sources.map(({ input, error, checked }) => ({
      input,
      error,
      checked,
    })),
    items: shortlist(g, true).map((i) =>
      Object.assign({}, i, { vote: g.feedback[i.key] }),
    ),
  };
}
