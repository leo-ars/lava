import type { CloudflareContext } from "@flue/runtime/cloudflare";
import { z } from "zod";
import { linkedNotes } from "./context-links.ts";
import {
  categories,
  classify,
  inferredExpiry,
  literalTopic,
  sensitive,
  timedNote,
  type Category,
} from "./memory-policy.ts";

type Sql = CloudflareContext["storage"]["sql"];
const memory = z.object({
  label: z.string(),
  note: z.string(),
  category: z.enum(categories).optional(),
  expiresAt: z.number().optional(),
});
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
  const columns = new Set(
    sql
      .exec("PRAGMA table_info(panama_memory)")
      .toArray()
      .map((c) => c["name"]),
  );
  if (!columns.has("category")) {
    sql.exec("ALTER TABLE panama_memory ADD COLUMN category TEXT");
  }
  if (!columns.has("expires_at")) {
    sql.exec("ALTER TABLE panama_memory ADD COLUMN expires_at INTEGER");
  }
  if (!columns.has("canonical")) {
    sql.exec("ALTER TABLE panama_memory ADD COLUMN canonical TEXT");
  }
  sql.exec(`
    CREATE INDEX IF NOT EXISTS lava_note_expiry ON panama_memory(expires_at);
    CREATE INDEX IF NOT EXISTS lava_note_canonical ON panama_memory(canonical);
  `);
}

function expire(sql: Sql) {
  sql.exec("DELETE FROM panama_memory WHERE expires_at <= ?", Date.now());
}

export function listMemory(sql: Sql, limit = -1, details = false) {
  expire(sql);
  if (details) {
    return memories.parse(
      sql
        .exec(
          "SELECT label, note, category, expires_at FROM panama_memory ORDER BY label COLLATE NOCASE, rowid LIMIT ?",
          limit,
        )
        .toArray()
        .map((row) => ({
          label: row["label"],
          note: row["note"],
          category: row["category"] ?? classify(String(row["note"])),
          expiresAt: row["expires_at"] ?? undefined,
        })),
    );
  }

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

type Options = { category?: Category; expiresAt?: number };
const invalid = {
  kind: "invalid",
  hint: "Use a non-sensitive note of 1–500 characters. Optional duration is 1 minute to 365 days.",
};

function save(sql: Sql, label: string, note: string, options: Options = {}) {
  const now = Date.now();
  const expiresAt = options.expiresAt ?? inferredExpiry(note, now);
  const key = memoryKey(label);
  if (
    !key ||
    !note ||
    note.length > 500 ||
    /[\r\n]/u.test(note) ||
    sensitive(label + " " + note) ||
    (expiresAt !== undefined &&
      (!Number.isSafeInteger(expiresAt) ||
        expiresAt <= now ||
        expiresAt > now + 365 * 86_400_000))
  ) {
    return invalid;
  }
  const canonical = memoryKey(note);
  // Automatic captures should never rename a deliberate, explicitly named note.
  if (label.startsWith("Auto · ")) {
    const duplicate = sql
      .exec(
        "SELECT label FROM panama_memory WHERE (canonical=? OR (canonical IS NULL AND note=?)) AND key<>? LIMIT 1",
        canonical,
        note,
        key,
      )
      .toArray()[0];
    if (duplicate) {
      return { kind: "saved", label: String(duplicate["label"]) };
    }
  }
  sql.exec(
    `INSERT INTO panama_memory (key,label,note,updated_at,category,expires_at,canonical) VALUES (?,?,?,?,?,?,?)
     ON CONFLICT(key) DO UPDATE SET label=excluded.label,note=excluded.note,updated_at=excluded.updated_at,
      category=excluded.category,expires_at=excluded.expires_at,canonical=excluded.canonical`,
    key,
    label,
    note,
    now,
    options.category ?? classify(note),
    expiresAt ?? null,
    canonical,
  );
  return { kind: "saved", label, ...(expiresAt ? { expiresAt } : {}) };
}

export function editMemory(sql: Sql, label: string, note: string) {
  expire(sql);
  const row = sql
    .exec("SELECT expires_at FROM panama_memory WHERE label=?", label)
    .toArray()[0];
  if (!row) {
    return false;
  }
  const at = row["expires_at"];
  return (
    save(
      sql,
      label,
      note.trim(),
      typeof at === "number" ? { expiresAt: at } : {},
    ).kind === "saved"
  );
}

function remember(sql: Sql, body: string, options: Options) {
  const named = /^\s*([^:\r\n]{1,80}):\s*(.*)$/u.exec(body);
  const note = (named?.[2] ?? body).trim();
  const label = normalizeLabel(named?.[1] ?? note);
  return save(sql, label, note, options);
}

function forget(sql: Sql, raw: string) {
  const requested = normalizeLabel(raw);
  const topic = literalTopic(requested);
  const exact = sql
    .exec("SELECT label FROM panama_memory WHERE key=?", memoryKey(requested))
    .toArray()[0]?.["label"];
  // Never delete by semantic similarity or choose an arbitrary result.
  let label = typeof exact === "string" ? exact : undefined;
  if (!label && topic.length >= 3) {
    const entries = search(sql, topic, reviewLimit + 1);
    const matches = entries.filter((item) =>
      [item.label, item.note].some((value) =>
        (
          " " +
          memoryKey(value).replace(/[^\p{L}\p{N}]+/gu, " ") +
          " "
        ).includes(" " + memoryKey(topic) + " "),
      ),
    );
    if (entries.length <= reviewLimit && matches.length === 1) {
      label = matches[0]?.label;
    }
  }
  if (!label) {
    return {
      kind: "invalid",
      hint: "No unique note matched. Check /memory and use Forget followed by the exact saved label.",
    };
  }
  sql.exec("DELETE FROM panama_memory WHERE key=?", memoryKey(label));
  return { kind: "forgotten", label };
}

export function runMemoryCommand(
  sql: Sql,
  text: string,
  options: Options = {},
) {
  expire(sql);
  const command = text.trim().replace(/^(?:please |s['’]il te plaît,? )/iu, "");
  const saveCommand =
    /^(?:remember|retiens|souviens-toi|mémorise)(?:\s+([\s\S]+))?$/iu.exec(
      command,
    );
  if (saveCommand) {
    const body = (saveCommand[1] ?? "").replace(
      /^(?:that|que|de)(?:\s+|$)/iu,
      "",
    );
    const { text: content, expiresAt } = timedNote(body, Date.now());
    if (expiresAt === undefined && /^(?:for|pour|pendant) \d+/iu.test(body)) {
      return invalid;
    }
    return remember(
      sql,
      content,
      expiresAt === undefined ? options : { ...options, expiresAt },
    );
  }
  const remove = /^(?:forget|oublie)(?:\s+(.+))?$/iu.exec(command);
  if (remove) {
    return forget(sql, remove[1] ?? "");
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
  expire(sql);
  const related = search(sql, text, 5);
  const entries: Memory[] = [
    ...related,
    ...recent(sql, 3).filter(
      (entry) => !related.some(({ label }) => label === entry.label),
    ),
  ];
  return entries;
}

function candidates(sql: Sql, text: string, category?: Category) {
  expire(sql);
  const hits = search(sql, text, 8);
  const rows = sql
    .exec(
      "SELECT label,note,category,expires_at FROM panama_memory ORDER BY updated_at DESC,rowid DESC LIMIT 100",
    )
    .toArray();
  const notes = memories.parse(
    rows.map((row) => ({
      label: row["label"],
      note: row["note"],
      category: row["category"] ?? classify(String(row["note"])),
      expiresAt: row["expires_at"] ?? undefined,
    })),
  );
  const byLabel = new Map(notes.map((n) => [n.label, n]));
  const indexed = new Map<string, Memory>();
  for (const n of [...hits, ...notes]) {
    const entry = byLabel.get(n.label) ?? { ...n, category: classify(n.note) };
    if (
      (category === undefined || entry.category === category) &&
      !sensitive(entry.label + " " + entry.note)
    ) {
      indexed.set(n.label, entry);
    }
    if (indexed.size >= 24) {
      break;
    }
  }
  if (category === "history") {
    // Read task outcomes in place. Never duplicate task history as profile data.
    const history = sql
      .exec(`
      SELECT summary AS note, fired_at AS at FROM panama_task_results r
       JOIN panama_alarm_history h ON h.id=r.id WHERE r.status='done' AND h.outcome='completed'
      UNION ALL SELECT text AS note, updated_at AS at FROM panama_todos WHERE status='done'
      ORDER BY at DESC LIMIT 6`)
      .toArray();
    for (const row of history) {
      const note = String(row["note"]);
      if (!sensitive(note)) {
        const label =
          "Completed · " + new Date(Number(row["at"])).toISOString();
        indexed.set(label, { label, note, category: "history" });
      }
    }
  }
  return { notes: [...indexed.values()], hits };
}

function cosine(a: number[], b: number[]) {
  if (!a.length || a.length !== b.length) {
    return 0;
  }
  let dot = 0,
    lenA = 0,
    lenB = 0;
  for (const [index, x] of a.entries()) {
    const y = b[index] ?? 0;
    dot += x * y;
    lenA += x * x;
    lenB += y * y;
  }
  return lenA && lenB ? dot / Math.sqrt(lenA * lenB) : 0;
}

type Embed = (texts: string[]) => Promise<number[][] | undefined>;

export async function searchPersonalMemory(
  sql: Sql,
  query: string,
  category: Category | undefined,
  embed: Embed,
) {
  if (!query.trim() || sensitive(query)) {
    return [];
  }
  const { notes, hits } = candidates(sql, query, category);
  if (!notes.length) {
    return [];
  }
  let vectors: number[][] | undefined;
  try {
    vectors = await embed([
      query.slice(0, 250),
      ...notes.map((n) => (n.label + " " + n.note).slice(0, 300)),
    ]);
  } catch {
    // Lexical recall still works during outages. Never log the input or error.
  }
  // An edit, erase or expiry can race the remote call.
  const current = candidates(sql, query, category).notes;
  const related = linkedNotes(hits, current);
  const target = vectors?.[0] ?? [];
  return notes
    .map((entry, i) => {
      const exact = hits.some((hit) => hit.label === entry.label);
      const linked = related.some((n) => n.label === entry.label);
      const score = cosine(target, vectors?.[i + 1] ?? []) + (linked ? 0.2 : 0);
      return {
        entry,
        score: score + (exact ? 0.3 : 0),
        include:
          exact ||
          linked ||
          score >= 0.48 ||
          (!target.length && category !== undefined),
      };
    })
    .filter(
      ({ entry, include }) =>
        include &&
        current.some((n) => n.label === entry.label && n.note === entry.note),
    )
    .toSorted((a, b) => b.score - a.score)
    .slice(0, 5)
    .map(({ entry }) => entry);
}
