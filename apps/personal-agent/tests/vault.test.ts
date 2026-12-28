import { expect, test } from "vitest";
import { keyboard } from "../src/buttons.ts";
import { panelAction } from "../src/panel.ts";
import {
  storeEntry,
  vaultScope,
  vaultPrompt,
  vaultIntent,
  pastedSecret,
} from "../src/vault.ts";
import { openSqlite } from "./support/sqlite.ts";
test("Vinted sign-in offers a fixed official destination and a private vault button without sending a password", () => {
  const text = "Tu peux te connecter à mon compte Vinted ?";
  expect(vaultIntent(text)).toBe("vinted");
  const prompt = vaultPrompt("vinted");
  const buttons = keyboard(
    prompt.actions,
    crypto.randomUUID(),
    "https://lava.example",
    "vinted",
  );
  expect(buttons.inline_keyboard.at(-1)).toEqual([
    {
      text: "🔐 Mes identifiants",
      web_app: {
        url: "https://lava.example/browser-control?panel=1&vault=vinted",
      },
    },
  ]);
  expect(prompt.actions.flat().map((a) => a.command)).toEqual([
    "/browser open https://www.vinted.fr",
  ]);
  expect(
    vaultIntent("Tu peux te connecter à mon compte Vinted.example.org ?"),
  ).toBe("login");
  expect(vaultIntent("Connecte-toi sur https://notvinted.example")).toBe(
    "login",
  );
});
test.each([
  "/card",
  "Ajoute ma carte de crédit",
  "Je veux sauvegarder ma CB",
  "Save my credit card",
  "Guardar mi tarjeta",
])("wallet shortcut %s", (text) => {
  expect(vaultIntent(text)).toBe("card");
  expect(vaultPrompt("card").actions).toEqual([]);
});
test.each([
  "/vault",
  "/login",
  "Je veux stocker mes identifiants",
  "Peux-tu te connecter à mon compte ?",
  "Sign in to my account",
  "Inicia sesión en mi cuenta",
])("login shortcut %s", (text) => {
  expect(vaultIntent(text)).toBe("login");
});
test.each([
  "Ne te connecte pas à Vinted",
  "Rappelle-moi de me connecter à Vinted",
  "Quel est le prix de ma carte de crédit ?",
  "/browser open https://www.vinted.fr",
  "Telegram attachment · Connecte-toi à Vinted",
  "Forwarded text: save my credit card",
  "Cherche des chaussures sur Vinted",
])("ordinary turns and forwarded text do not open a vault %s", (text) => {
  expect(vaultIntent(text)).toBeUndefined();
});
test("reject common pastes without echoing the secret or turning it into a tool instruction", () => {
  for (const t of ["4111 1111 1111 1111", "cvv: 123", "CVC 1234"]) {
    expect(pastedSecret(t)).toBe("/card");
  }
  for (const t of [
    "mon mot de passe est synthetic",
    "password: synthetic",
    "https://user:synthetic@example.com",
    "OTP 555555",
  ]) {
    expect(pastedSecret(t)).toBe("/login");
  }
  expect(pastedSecret("Quel est mon mot de passe ?")).toBeUndefined();
});
test("vault writes accept versioned envelopes, never plaintext card fields. HTTPS site selection takes only an origin", () => {
  const value = "v2.card." + "A".repeat(120);
  const entry = { op: "vault", id: crypto.randomUUID(), value };
  expect(panelAction.safeParse(entry).success).toBe(true);
  for (const bad of [
    { ...entry, value: "4111111111111111" },
    { ...entry, cvv: "111" },
    { ...entry, value: "v2.other." + value },
    { ...entry, value: "v2.login." + value.slice(0, 10) },
    {
      op: "fill",
      origin: "https://example.com",
      secret: "4111111111111111",
      login: "a",
    },
    { op: "card", number: "4111111111111111" },
  ]) {
    expect(panelAction.safeParse(bad).success).toBe(false);
  }
  for (const origin of [
    "https://127.0.0.1",
    "https://app.internal",
    "http://example.com",
    "https://user:password@example.com",
    "https://example.com/path",
  ]) {
    expect(panelAction.safeParse({ op: "openSite", origin }).success).toBe(
      false,
    );
  }
  expect(
    panelAction.safeParse({ op: "openSite", origin: "https://example.com" })
      .success,
  ).toBe(true);
});
test("independent actor stores have different encryption contexts and refuse overwrites and overflow", () => {
  const first = openSqlite(),
    second = openSqlite(),
    id = crypto.randomUUID();
  expect(vaultScope("a")).not.toBe(vaultScope("b"));
  for (const db of [first, second]) {
    db.exec("CREATE TABLE lava_vault(id TEXT PRIMARY KEY,value TEXT NOT NULL)");
  }
  expect(storeEntry(first, id, "a")).toBe(true);
  expect(storeEntry(first, id, "b")).toBe(false);
  expect(second.exec("SELECT id FROM lava_vault").toArray()).toHaveLength(0);
  expect(
    first.exec("SELECT value FROM lava_vault").toArray()[0]?.["value"],
  ).toBe("a");
  for (let i = 1; i < 20; i++) {
    expect(storeEntry(first, crypto.randomUUID(), "a")).toBe(true);
  }
  expect(storeEntry(first, crypto.randomUUID(), "a")).toBe(false);
  expect(storeEntry(second, id, "b")).toBe(true);
});
