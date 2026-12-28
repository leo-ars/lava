// Synthetic Telegram Mini App. Intercept every request before opening the page.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { chromium } from "playwright-core";
import { z } from "zod";
import { panelAction } from "../../src/panel.ts";
const path = process.env["CHROMIUM_PATH"];
const browser = await chromium.launch(path ? { executablePath: path } : {});
try {
  const page = await browser.newPage({ viewport: { width: 375, height: 812 } });
  page.setDefaultTimeout(5000);
  const html = await readFile(
    new URL("../../src/panel.html", import.meta.url),
    "utf8",
  );
  const origin = "https://lava.example";
  const phrase = "a synthetic test phrase only";
  const pan = "4111111111111111";
  const pass = "synthetic-pwd";
  const scope = "a".repeat(64);
  const state = {
    settings: {},
    todos: [],
    notes: [],
    goals: [],
    activity: [],
    routines: [],
    alarms: { upcoming: [] },
    vaultScope: scope,
    vault: new Array<{ id: string; value: string }>(),
  };
  const requests: unknown[] = [];
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.name));
  page.on("dialog", (dialog) => dialog.accept());
  await page.route("**/*", async (route) => {
    const r = route.request();
    assert.equal(new URL(r.url()).origin, origin);
    if (r.method() === "GET") {
      await route.fulfill({
        contentType: "text/html",
        body: html,
        headers: {
          "Content-Security-Policy":
            "default-src 'none'; script-src 'nonce-LAVA_NONCE'; style-src 'nonce-LAVA_NONCE'; connect-src 'self'; base-uri 'none'; form-action 'none'",
        },
      });
      return;
    }
    const { auth, action } = z
      .object({ auth: z.string(), action: panelAction })
      .parse(r.postDataJSON());
    assert.equal(auth, "test");
    requests.push(action);
    if (action.op === "vault") {
      state.vault.push({ id: action.id, value: action.value });
    }
    if (action.op === "remove") {
      state.vault = state.vault.filter((v) => v.id !== action.id);
    }
    await route.fulfill({
      json:
        action.op === "fill"
          ? { fill: "filled" }
          : action.op === "openSite"
            ? { opened: "page" }
            : state,
    });
  });
  const load = async (view: string) => {
    await page.goto("about:blank");
    await page.goto(
      origin + "/browser-control?panel=1&vault=" + view + "#tgWebAppData=test",
    );
    await page.getByText("Coffre chiffré", { exact: true }).waitFor();
  };
  const click = (name: string) =>
    page.getByRole("button", { name, exact: true }).click();
  const fill = (label: string, value: string) =>
    page.getByLabel(label).fill(value);
  const save = async () => {
    await fill("Phrase du coffre ·", phrase);
    await fill("Confirmer la phrase", phrase);
    await click("Chiffrer et enregistrer");
    await page.getByText("Entrée chiffrée et enregistrée.").waitFor();
  };
  const unlock = async (value = phrase) => {
    await click("Déverrouiller");
    await fill("Phrase du coffre", value);
    await click("Ouvrir");
  };
  await load("vinted");
  assert.equal(
    await page.getByLabel("Site de connexion").inputValue(),
    "https://www.vinted.fr",
  );
  await fill("E-mail ou identifiant", "user@example.com");
  await fill("Mot de passe du site", pass);
  await save();
  assert.ok(state.vault[0]?.value.startsWith("v2.login."));
  await unlock("wrong synthetic phrase");
  await page.getByText("Phrase incorrecte ou contenu invalide.").waitFor();
  await click("Annuler");
  await unlock();
  await click("Ouvrir le site");
  await page.getByText(/Site ouvert/).waitFor();
  assert.deepEqual(requests.at(-1), {
    op: "openSite",
    origin: "https://www.vinted.fr",
  });
  assert.ok(!JSON.stringify(requests).includes(pass));
  await unlock();
  await click("Remplir la page ouverte");
  await page.getByText(/Champs remplis/).waitFor();
  assert.deepEqual(requests.at(-1), {
    op: "fill",
    origin: "https://www.vinted.fr",
    login: "user@example.com",
    secret: pass,
  });
  await click("Cartes");
  await fill("Titulaire", "Carte Test");
  await fill("Numéro de carte", "4111111111111112");
  await fill("Expiration", "1240");
  await fill("Phrase du coffre ·", phrase);
  await fill("Confirmer la phrase", phrase);
  await click("Chiffrer et enregistrer");
  await page.getByText(/Vérifie le titulaire/).waitFor();
  await fill("Numéro de carte", pan);
  await save();
  assert.ok(state.vault[1]?.value.startsWith("v2.card."));
  assert.equal(state.vault.length, 2);
  for (const field of [phrase, pan, "Carte Test", "12/40"]) {
    assert.ok(!JSON.stringify(requests).includes(field));
  }
  state.vaultScope = "b".repeat(64);
  await load("card");
  await unlock();
  await page.getByText("Phrase incorrecte ou contenu invalide.").waitFor();
  state.vaultScope = scope;
  await load("card");
  await unlock();
  await page.getByText("•••• 1111").waitFor();
  assert.ok(!(await page.locator("body").innerText()).includes("4111"));
  assert.equal(await page.getByText("Remplir la page ouverte").count(), 0);
  await click("Voir le numéro");
  await page.getByText("4111 1111 1111 1111").waitFor();
  assert.ok(await page.evaluate(() => document.body.scrollWidth <= innerWidth));
  await page.evaluate(() => window.dispatchEvent(new Event("pagehide")));
  assert.equal(await page.getByText("4111 1111 1111 1111").count(), 0);
  await click("Supprimer");
  await page.getByText("Entrée supprimée.").waitFor();
  assert.equal(state.vault.length, 1);
  const old = await page.evaluate(async (legacyPass) => {
    const salt = crypto.getRandomValues(new Uint8Array(16));
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const id = crypto.randomUUID();
    const bytes = new TextEncoder();
    const base = await crypto.subtle.importKey(
      "raw",
      bytes.encode(legacyPass),
      "PBKDF2",
      false,
      ["deriveKey"],
    );
    const derived = await crypto.subtle.deriveKey(
      { name: "PBKDF2", hash: "SHA-256", iterations: 600000, salt },
      base,
      { name: "AES-GCM", length: 256 },
      false,
      ["encrypt"],
    );
    const encrypted = await crypto.subtle.encrypt(
      { name: "AES-GCM", iv, additionalData: bytes.encode(id) },
      derived,
      bytes.encode(
        JSON.stringify(["https://legacy.example", "old-user", "test-secret"]),
      ),
    );
    return {
      id,
      value: btoa(
        String.fromCharCode(...salt, ...iv, ...new Uint8Array(encrypted)),
      ),
    };
  }, phrase);
  state.vault = [old];
  await load("login");
  await unlock();
  await page.getByText("https://legacy.example").waitFor();
  await click("Verrouiller");
  assert.equal(await page.getByText("old-user").count(), 0);
  assert.deepEqual(errors, []);
  console.log(
    "Vault mobile smoke passed. Only synthetic requests were served.",
  );
} finally {
  await browser.close();
}
