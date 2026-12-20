import type { CloudflareContext } from "@flue/runtime/cloudflare";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { onTestFinished } from "vitest";

export function openSqlite() {
  const db = new DatabaseSync(":memory:");
  onTestFinished(() => db.close());
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Adapt Node SQLite results to the exec().toArray() subset used by the Worker.
  const sql = {
    exec(query: string, ...values: SQLInputValue[]) {
      if (query.trim().startsWith("CREATE")) {
        db.exec(query);
        return { toArray: () => [] };
      }
      const rows = db.prepare(query).all(...values);
      return { toArray: () => rows };
    },
  } as unknown as CloudflareContext["storage"]["sql"];
  return sql;
}
