import type { CloudflareContext } from "@flue/runtime/cloudflare";
import { z } from "zod";

type Sql = CloudflareContext["storage"]["sql"];
const memory = z.object({ label: z.string(), note: z.string() });
export const memories = z.array(memory);
export type Memory = z.infer<typeof memory>;

const commonWords = new Set(
  "a an and are about for how i in is it me my of on or please the that this to was what you your".split(
    " ",
  ),
);
const reviewLimit = 12;

function normalizeLabel(label: string) {
  return label
    .trim()
    .replace(/[.!?]+$/u, "")
    .trim();
}

function memoryKey(label: string) {
  return normalizeLabel(label)
    .normalize("NFKC")
    .toLowerCase()
    .replace(/\s+/gu, " ");
}

export function initializeMemory(sql: Sql) {
  sql.exec(`
    CREATE TABLE IF NOT EXISTS panama_memory (
      rowid INTEGER PRIMARY KEY,
      key TEXT NOT NULL UNIQUE,
      label TEXT NOT NULL,
      note TEXT NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS panama_memory_recent ON panama_memory(updated_at);
    CREATE VIRTUAL TABLE IF NOT EXISTS panama_memory_fts USING fts5(
      label, note, content='panama_memory', tokenize='porter unicode61'
    );
    CREATE TRIGGER IF NOT EXISTS panama_memory_insert AFTER INSERT ON panama_memory BEGIN
      INSERT INTO panama_memory_fts(rowid, label, note) VALUES (new.rowid, new.label, new.note);
    END;
    CREATE TRIGGER IF NOT EXISTS panama_memory_delete AFTER DELETE ON panama_memory BEGIN
      INSERT INTO panama_memory_fts(panama_memory_fts, rowid, label, note)
      VALUES ('delete', old.rowid, old.label, old.note);
    END;
    CREATE TRIGGER IF NOT EXISTS panama_memory_update AFTER UPDATE ON panama_memory BEGIN
      INSERT INTO panama_memory_fts(panama_memory_fts, rowid, label, note)
      VALUES ('delete', old.rowid, old.label, old.note);
      INSERT INTO panama_memory_fts(rowid, label, note) VALUES (new.rowid, new.label, new.note);
    END;
  `);
}

export function listMemory(sql: Sql, limit = -1) {
  return memories.parse(
    sql
      .exec(
        "SELECT label, note FROM panama_memory ORDER BY label COLLATE NOCASE, rowid LIMIT ?",
        limit,
      )
      .toArray(),
  );
}

function recent(sql: Sql, limit: number) {
  return memories.parse(
    sql
      .exec(
        "SELECT label, note FROM panama_memory ORDER BY updated_at DESC, rowid DESC LIMIT ?",
        limit,
      )
      .toArray(),
  );
}

function search(sql: Sql, text: string, limit: number) {
  const words = text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
  const terms = [
    ...new Set(words.filter((word) => !commonWords.has(word))),
  ].slice(0, 24);
  if (terms.length === 0) {
    return [];
  }
  return memories.parse(
    sql
      .exec(
        `SELECT label, note FROM panama_memory_fts
         WHERE panama_memory_fts MATCH ? ORDER BY rank LIMIT ?`,
        terms.map((term) => `"${term}"`).join(" OR "),
        limit,
      )
      .toArray(),
  );
}

function remember(sql: Sql, body: string) {
  const named = /^\s*([^:\r\n]{1,80}):\s*(.*)$/u.exec(body);
  const note = (named?.[2] ?? body).trim();
  const label = normalizeLabel(named?.[1] ?? note);
  const key = memoryKey(label);
  if (!key || !note || note.length > 500 || /[\r\n]/u.test(note)) {
    return {
      kind: "invalid",
      hint: "Save one note of at most 500 characters.",
    };
  }

  sql.exec(
    `INSERT INTO panama_memory (key, label, note, updated_at) VALUES (?, ?, ?, ?)
     ON CONFLICT(key) DO UPDATE SET label = excluded.label, note = excluded.note,
       updated_at = excluded.updated_at
     WHERE panama_memory.label <> excluded.label OR panama_memory.note <> excluded.note`,
    key,
    label,
    note,
    Date.now(),
  );
  return { kind: "saved", label };
}

export function runMemoryCommand(sql: Sql, text: string) {
  const save = /^remember(?:\s+([\s\S]+))?$/iu.exec(text);
  if (save) {
    return remember(sql, (save[1] ?? "").replace(/^that(?:\s+|$)/iu, ""));
  }
  const forget = /^forget(?:\s+(.+))?$/iu.exec(text);
  if (forget) {
    const label = normalizeLabel(forget[1] ?? "");
    if (!label) {
      return {
        kind: "invalid",
        hint: "Use Forget followed by the exact saved label.",
      };
    }
    sql.exec("DELETE FROM panama_memory WHERE key = ?", memoryKey(label));
    return { kind: "forgotten", label };
  }
  const review =
    /^(?:what do you remember|show (?:me )?(?:my |saved )?memories)(?: about (.+?))?[.!?]*$/iu.exec(
      text,
    );
  if (review) {
    const topic = review[1]?.trim();
    const entries =
      topic && topic.toLowerCase() !== "me"
        ? search(sql, topic, reviewLimit + 1)
        : recent(sql, reviewLimit + 1);
    return {
      kind: "review",
      entries: entries.slice(0, reviewLimit),
      more: entries.length > reviewLimit,
    };
  }
  return undefined;
}

export function recallMemories(sql: Sql, text: string) {
  const related = search(sql, text, 5);
  const entries: Memory[] = [
    ...related,
    ...recent(sql, 3).filter(
      (entry) => !related.some(({ label }) => label === entry.label),
    ),
  ];
  return entries;
}
