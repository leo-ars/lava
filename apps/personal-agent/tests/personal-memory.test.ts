import { expect, test, vi } from "vitest";
import {
  editMemory,
  initializeMemory,
  listMemory,
  recallMemories,
  runMemoryCommand,
  searchPersonalMemory,
} from "../src/memory.ts";
import { openSqlite } from "./support/sqlite.ts";

function openMemory() {
  const sql = openSqlite();
  initializeMemory(sql);
  return sql;
}

test("classifies automatic facts, collapses duplicate captures, accepts edits and rejects secrets", () => {
  const sql = openMemory();
  runMemoryCommand(sql, "Remember Auto · transport: I prefer trains.");
  runMemoryCommand(sql, "Remember Auto · travel: I prefer trains");
  runMemoryCommand(sql, "Retiens domicile: Je vis à Paris.");
  runMemoryCommand(sql, "Remember work: I am working on Lava.");
  runMemoryCommand(sql, "Remember trip: I visited Lisbon.");
  initializeMemory(sql);
  expect(listMemory(sql, -1, true).map((m) => m.category)).toEqual([
    "preferences",
    "profile",
    "history",
    "projects",
  ]);
  expect(editMemory(sql, "domicile", "My password is hidden")).toBe(false);
  expect(editMemory(sql, "domicile", "Je vis à Nantes.")).toBe(true);
  expect(listMemory(sql)).toContainEqual({
    label: "domicile",
    note: "Je vis à Nantes.",
  });
  expect(
    runMemoryCommand(sql, "Remember banking: 4111 1111 1111 1111")?.kind,
  ).toBe("invalid");
});

test("temporary notes expire in FTS and exports, even after an edit", () => {
  vi.useFakeTimers();
  try {
    const sql = openMemory();
    runMemoryCommand(
      sql,
      "Retiens pour 2 heures : work: Je travaille sur Lava.",
    );
    vi.advanceTimersByTime(3_600_000);
    expect(editMemory(sql, "work", "I am building Lava.")).toBe(true);
    expect(recallMemories(sql, "Lava")).toHaveLength(1);
    vi.advanceTimersByTime(3_600_001);
    expect(recallMemories(sql, "Lava")).toEqual([]);
    expect(listMemory(sql)).toEqual([]);
    expect(
      runMemoryCommand(sql, "Remember for 0 days: I am visiting Nantes")?.kind,
    ).toBe("invalid");
  } finally {
    vi.useRealTimers();
  }
});

test("targeted forget refuses ambiguity and only removes a unique literal topic", () => {
  const sql = openMemory();
  runMemoryCommand(sql, "Remember travel: My budget is 100 EUR");
  runMemoryCommand(sql, "Remember housing: My budget is 500 EUR");
  expect(
    runMemoryCommand(sql, "Forget what I said about my budget.")?.kind,
  ).toBe("invalid");
  expect(listMemory(sql)).toHaveLength(2);
  runMemoryCommand(sql, "Oublie housing.");
  expect(
    runMemoryCommand(sql, "Forget what I said about my budget.")?.kind,
  ).toBe("forgotten");
  expect(listMemory(sql)).toEqual([]);
});

test("semantic recall uses cosine similarity, falls back on outages, and rechecks deletions", async () => {
  const sql = openMemory();
  runMemoryCommand(sql, "Remember commute: I prefer trains.");
  runMemoryCommand(sql, "Remember menu: I like pasta.");
  const found = await searchPersonalMemory(
    sql,
    "transport",
    undefined,
    (texts) =>
      Promise.resolve(
        texts.map((t) => (t.includes("pasta") ? [1, 0] : [0, 2])),
      ),
  );
  expect(found.map((n) => n.label)).toEqual(["commute"]);
  const lexical = await searchPersonalMemory(sql, "pasta", undefined, () =>
    Promise.reject(new Error("unavailable")),
  );
  expect(lexical.map((n) => n.label)).toEqual(["menu"]);
  const stale = await searchPersonalMemory(sql, "pasta", undefined, (texts) => {
    runMemoryCommand(sql, "Forget menu");
    return Promise.resolve(
      texts.map((t) => (t.includes("trains") ? [1, 0] : [0, 2])),
    );
  });
  expect(stale).toEqual([]);
});
