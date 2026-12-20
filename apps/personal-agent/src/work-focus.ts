import type { CloudflareContext } from "@flue/runtime/cloudflare";

type Sql = CloudflareContext["storage"]["sql"];

export function initializeFocus(sql: Sql) {
  sql.exec(`
    CREATE TABLE IF NOT EXISTS lava_work_focus (
      slot INTEGER PRIMARY KEY, id TEXT, kind TEXT, touched INTEGER, fresh INTEGER
    );
    CREATE TABLE IF NOT EXISTS lava_cancel_preview (
      slot INTEGER PRIMARY KEY, day TEXT, zone TEXT, digest TEXT, expires INTEGER, token TEXT, french INTEGER
    );
    CREATE TABLE IF NOT EXISTS lava_skipped_runs (
      id TEXT, occurrence INTEGER, PRIMARY KEY(id, occurrence)
    );
  `);
}

// Two changes in one turn make "that" ambiguous. Never pick an item by
// insertion order. Retain only the id and only through the next user turn.
export function rememberFocus(
  sql: Sql,
  id: string,
  kind: "alarm" | "todo" | "routine",
) {
  sql.exec(
    `INSERT INTO lava_work_focus VALUES (1, ?, ?, ?, 1)
      ON CONFLICT(slot) DO UPDATE SET
        id = CASE WHEN fresh = 1 AND (id IS NULL OR id <> excluded.id) THEN NULL ELSE excluded.id END,
        kind = excluded.kind, touched = excluded.touched, fresh = 1`,
    id,
    kind,
    Date.now(),
  );
}

export function recentFocus(sql: Sql) {
  const row = sql
    .exec(
      "SELECT id,kind FROM lava_work_focus WHERE id IS NOT NULL AND touched > ?",
      Date.now() - 1_800_000,
    )
    .toArray()[0];
  return row ? { id: String(row["id"]), kind: String(row["kind"]) } : null;
}

export function beginWorkTurn(sql: Sql) {
  sql.exec(
    "DELETE FROM lava_work_focus WHERE fresh = 0 OR touched <= ?",
    Date.now() - 1_800_000,
  );
  sql.exec("UPDATE lava_work_focus SET fresh = 0");
  sql.exec(
    "DELETE FROM lava_skipped_runs WHERE occurrence < ?",
    Date.now() - 7 * 86_400_000,
  );
  return recentFocus(sql);
}
