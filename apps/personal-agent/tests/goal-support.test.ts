import { strFromU8, unzipSync } from "fflate";
import { expect, test } from "vitest";
import { capacity } from "../src/capacity.ts";
import { documentFile, table } from "../src/documents.ts";
import { formatFor } from "../src/goals/commands.ts";
import {
  initializeMemory,
  listMemory,
  runMemoryCommand,
  searchPersonalMemory,
} from "../src/memory.ts";
import { panelAction } from "../src/panel.ts";
import { preference } from "../src/routines.ts";
import { openSqlite } from "./support/sqlite.ts";

test("Spreadsheet cells stay literal and CSV cannot execute user-supplied formulas", () => {
  const rows = table(
    "| Nom | Prix |\n|---|---|\n|A & B|=SUM(1)|\n| @bad | 2 |",
  );
  const csv = new TextDecoder().decode(
    documentFile("csv", "Rapport", rows).data,
  );
  expect(csv).toContain('"\'=SUM(1)"');
  expect(csv).toContain('"\'@bad"');
  const files = unzipSync(documentFile("xlsx", "Rapport", rows).data);
  const xml = strFromU8(files["xl/worksheets/sheet1.xml"] ?? new Uint8Array());
  expect(xml).toContain("A &amp; B");
  expect(xml).toContain("=SUM(1)");
  expect(xml).not.toContain("<f>");
  expect(xml.match(/<row>/gu)).toHaveLength(3);
});
test("Itineraries, shopping lists and reports use explicit file requests and valid multipage PDF offsets", () => {
  expect(formatFor("Prépare un itinéraire PDF pour trois jours")).toBe("pdf");
  expect(formatFor("Fais la liste de courses en CSV")).toBe("csv");
  expect(formatFor("Telegram attachment · export PDF")).toBeUndefined();
  const file = documentFile(
    "pdf",
    "Medellín",
    Array.from({ length: 88 }, () => ["Journée (1)", "20 €"]),
  );
  const source = new TextDecoder("windows-1252").decode(file.data);
  expect(source).toContain("/Count 2");
  expect(source).toContain("Journée \\(1\\)");
  const offset = Number(/startxref\n(\d+)/u.exec(source)?.[1]);
  expect(source.slice(offset, offset + 4)).toBe("xref");
});
test("Daily guard reserves fairly under pressure, fails closed on malformed caps, and keeps hard ceilings", () => {
  expect(capacity("research", 7, 0, 2).allowed).toBe(false);
  expect(capacity("research", 7, 0, 0).allowed).toBe(true);
  expect(capacity("usage", 0, 10000, 0, "1").allowed).toBe(false);
  expect(capacity("browser", 0, 0, 0, "bad").allowed).toBe(false);
  expect(capacity("browser", 10, 0, 0, "999").allowed).toBe(false);
  expect(capacity("usage", 0, 0, 0, "1")).toEqual({
    allowed: true,
    next: 10000,
  });
});
test("Explicit changes supersede topical preferences and related people link to a project until forgotten", async () => {
  const sql = openSqlite();
  initializeMemory(sql);
  for (const text of [
    "Je préfère le train.",
    "Finalement, je préfère l’avion.",
  ]) {
    const fact = preference(text);
    expect(fact?.label).toContain("Transport");
    runMemoryCommand(
      sql,
      "Remember Auto · " + fact?.label + ": " + fact?.quote,
    );
  }
  expect(listMemory(sql)).toHaveLength(1);
  expect(listMemory(sql)[0]?.note).toContain("avion");
  runMemoryCommand(sql, "Remember Projet: Paul organise le voyage à Medellín");
  runMemoryCommand(sql, "Remember Équipe: Paul travaille sur Lava");
  const search = () =>
    searchPersonalMemory(sql, "Medellín", undefined, () =>
      Promise.resolve(undefined),
    );
  expect((await search()).map((n) => n.label)).toContain("Équipe");
  runMemoryCommand(sql, "Forget Projet");
  expect(await search()).toEqual([]);
});
test("Panel limits decisions to a known action, UUID and opaque selection key", () => {
  const action = {
    op: "goal",
    action: "favorite",
    id: crypto.randomUUID(),
    key: "a".repeat(24),
  };
  expect(panelAction.safeParse(action).success).toBe(true);
  expect(panelAction.safeParse({ ...action, action: "send" }).success).toBe(
    false,
  );
  expect(
    panelAction.safeParse({ ...action, key: "https://untrusted.test" }).success,
  ).toBe(false);
});
