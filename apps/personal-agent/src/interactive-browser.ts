import type { CloudflareContext } from "@flue/runtime/cloudflare";
import { env } from "cloudflare:workers";
import { z } from "zod";
import type { BrowserFile } from "./browser-files.ts";
import { browserTicketSeconds } from "./browser-handoff.ts";
import {
  navigationHosts,
  runBrowserStep,
  supportsBrowserScript,
} from "./browser-navigation.ts";
import {
  currentTarget,
  targets,
  fillLogin,
  fileAction,
  type Credentials,
  type UtilityResult,
} from "./browser-private.ts";
import { rememberSession, restoreSession } from "./browser-profile.ts";
import { lookupBrowserSession } from "./browser-session.ts";
import { publicUrl } from "./browser.ts";
import { reserveUsage } from "./public-model-budget.ts";

type Sql = CloudflareContext["storage"]["sql"];
const sessionSchema = z.object({
  id: z.string(),
  hosts: z.array(z.string()),
  targetId: z.string().optional(),
  handoffUntil: z.number(),
  ticket: z.object({ code: z.uuid(), expires: z.number() }).optional(),
});
type Session = z.infer<typeof sessionSchema>;
type Fields = { index: number; value: string }[];
const draftSchema = z.object({
  code: z.string(),
  expires: z.number(),
  expected: z.string(),
  fields: z.array(z.object({ index: z.number(), value: z.string() })),
  click: z.number().optional(),
});

const sessionKey = "flare-browser-session";
const draftKey = "flare-browser-draft";
const profileKey = "lava-browser-profile";
const profileSchema = z.object({
  value: z.string(),
  id: z.string(),
  expires: z.number(),
});
const minutes = 60_000;
const fillableInputTypes = new Set([
  "text",
  "email",
  "tel",
  "url",
  "search",
  "number",
  "date",
  "time",
  "datetime-local",
]);
export const browserExpiry = "expireBrowserSession";

export function initializeBrowser(sql: Sql) {
  sql.exec(
    "CREATE TABLE IF NOT EXISTS flare_browser (key TEXT PRIMARY KEY, value TEXT NOT NULL)",
  );
}

export class InteractiveBrowser {
  readonly #sql: Sql;

  constructor(sql: Sql) {
    this.#sql = sql;
  }

  #get<T>(key: string, schema: z.ZodType<T>) {
    const row = this.#sql
      .exec("SELECT value FROM flare_browser WHERE key = ?", key)
      .toArray()[0];
    return row
      ? schema.parse(JSON.parse(z.string().parse(row["value"])))
      : undefined;
  }

  #put(key: string, value: unknown) {
    this.#sql.exec(
      "INSERT OR REPLACE INTO flare_browser VALUES (?, ?)",
      key,
      JSON.stringify(value),
    );
  }

  #delete(key: string) {
    this.#sql.exec("DELETE FROM flare_browser WHERE key = ?", key);
  }

  #session() {
    return this.#get(sessionKey, sessionSchema);
  }

  async #exclusive<Result>(
    operation: () => Promise<Result>,
    destroysStorage = false,
  ) {
    const now = Date.now();
    if ((this.#get("lease", z.number()) ?? 0) > now) {
      return { status: "busy" as const };
    }
    const lease = now + minutes;
    this.#put("lease", lease);
    this.#sql.exec(
      "DELETE FROM flare_browser WHERE key = ? AND CAST(json_extract(value, '$.expires') AS INTEGER) <= ?",
      draftKey,
      now,
    );
    let destroyed = false;
    try {
      const result = await operation();
      destroyed = destroysStorage;
      return result;
    } catch {
      return { status: "unavailable" as const };
    } finally {
      if (!destroyed && this.#get("lease", z.number()) === lease) {
        this.#delete("lease");
      }
    }
  }

  async #step(session: Session, step: Parameters<typeof runBrowserStep>[2]) {
    const result = await runBrowserStep(env.BROWSER, session, step);
    if (result.status === "expired") {
      this.#forget();
    }
    return result;
  }

  #invalidateAccess(session: Session) {
    this.#delete(draftKey);
    if (session.ticket) {
      delete session.ticket;
      this.#put(sessionKey, session);
    }
  }

  #forget() {
    this.#delete(sessionKey);
    this.#delete(draftKey);
  }

  async #close(session: Session) {
    const active = await lookupBrowserSession(env.BROWSER, session.id);
    if (active && !active.endTime) {
      await env.BROWSER.closeSession(session.id);
    }
    this.#forget();
  }

  erase(destroy: () => Promise<void>) {
    return this.#exclusive(async () => {
      const session = this.#session();
      if (session) {
        await this.#close(session);
      }
      await destroy();
      return { status: "erased" as const };
    }, true);
  }

  open(
    url: string,
    extraHosts: string[],
    scheduleExpiry: (id: string, when: Date) => Promise<unknown>,
    signal?: AbortSignal,
  ) {
    return this.#exclusive(async () => {
      if (!supportsBrowserScript(env.BROWSER)) {
        return { status: "unavailable", reason: "script_unsupported" };
      }
      const target = publicUrl.safeParse(url);
      if (!target.success) {
        return { status: "invalid_url" };
      }
      let current = this.#session();
      if (current) {
        const active = await lookupBrowserSession(env.BROWSER, current.id);
        if (!active || active.endTime) {
          this.#forget();
          current = undefined;
        }
      }
      if (current?.handoffUntil) {
        return { status: "handoff" };
      }
      const currentHosts = new Set(current?.hosts);
      if (
        current &&
        currentHosts.has(target.data.hostname) &&
        extraHosts.every((host) => currentHosts.has(host))
      ) {
        this.#invalidateAccess(current);
        const result = await this.#step(current, {
          kind: "open",
          url: target.data.href,
        });
        if (result.status !== "expired") {
          return result;
        }
      } else if (current) {
        return {
          status: "another_site",
          message:
            "Send /browser close before opening a different site or adding a hostname.",
        };
      }
      const hosts = [
        ...new Set([
          ...navigationHosts(target.data.hostname),
          ...extraHosts.flatMap((host) => {
            const checked = publicUrl.safeParse(`https://${host}`);
            return checked.success && checked.data.hostname === host
              ? [host]
              : [];
          }),
        ]),
      ];
      signal?.throwIfAborted();
      if (!(await reserveUsage("browser", undefined, undefined, this.#sql))) {
        return {
          status: "browser_limit",
          message:
            "Lava has reached the browser session limit for today. Try again after midnight UTC.",
        };
      }
      signal?.throwIfAborted();
      const session = await env.BROWSER.acquire({
        keepAlive: 8 * minutes,
        guardrails: {
          allowedDomains: hosts,
          allowedDomainSets: ["common-cdns"],
        },
      }).catch(() => undefined);
      if (!session) {
        return { status: "unavailable", reason: "session_acquire" };
      }
      const state: Session = { id: session.sessionId, hosts, handoffUntil: 0 };
      this.#put(sessionKey, state);
      try {
        await scheduleExpiry(state.id, new Date(Date.now() + 15 * minutes));
      } catch {
        await this.#close(state);
        return { status: "unavailable", reason: "expiry_schedule" };
      }
      return this.#step(state, { kind: "open", url: target.data.href });
    });
  }

  expire(id: string) {
    return this.#exclusive(async () => {
      if (id.startsWith("profile:")) {
        if (this.#get(profileKey, profileSchema)?.id === id) {
          this.#delete(profileKey);
        }
        return { status: "expired" as const };
      }
      const session = this.#session();
      if (session?.id === id) {
        await this.#close(session);
      }
      return { status: "expired" as const };
    });
  }

  inspect() {
    return this.#exclusive(async () => {
      const session = this.#session();
      if (!session || session.handoffUntil) {
        return {
          status: session ? "handoff" : "no_session",
        };
      }
      return this.#step(session, { kind: "inspect" });
    });
  }

  prepare(
    expected: string,
    fields: Fields,
    click: number | undefined,
    signal?: AbortSignal,
  ) {
    return this.#exclusive(async () => {
      const session = this.#session();
      if (!session || session.handoffUntil) {
        return {
          status: session ? "handoff" : "no_session",
        };
      }
      const page = await this.#step(session, { kind: "inspect" });
      if (page.status !== "page") {
        return page;
      }
      if (page.login) {
        return { status: "login_required" };
      }
      if (page.revision !== expected) {
        return { status: "changed" };
      }
      const controls = new Map(page.controls.map((item) => [item.index, item]));
      const validFields = fields.every(({ index, value }) => {
        const item = controls.get(index);
        if (!item || item.sensitive) {
          return false;
        }
        if (item.tag === "select") {
          return item.options.some((option) => option.value === value);
        }
        return (
          item.tag === "textarea" ||
          (item.tag === "input" && fillableInputTypes.has(item.type))
        );
      });
      const button = click === undefined ? undefined : controls.get(click);
      const validClick =
        click === undefined ||
        (button &&
          !button.sensitive &&
          (!button.destination ||
            session.hosts.includes(new URL(button.destination).hostname)) &&
          (["a", "button"].includes(button.tag) ||
            ["button", "submit", "checkbox", "radio", "tab"].includes(
              button.type,
            )));
      if (
        !validFields ||
        !validClick ||
        (!fields.length && click === undefined) ||
        new Set(fields.map((field) => field.index)).size !== fields.length
      ) {
        return { status: "invalid_controls" };
      }
      signal?.throwIfAborted();
      const code = crypto.randomUUID();
      const proposed = fields.map(({ index, value }) => ({
        field: controls.get(index)?.label ?? `Champ ${index}`,
        value,
      }));
      const review = [
        page.url,
        ...proposed.map(({ field, value }) => JSON.stringify([field, value])),
        button
          ? "Clic : " +
            (button.label || "bouton " + click) +
            " " +
            (button.destination ?? "")
          : "Remplissage uniquement",
      ].join("\n");
      if (review.length > 3400) {
        return { status: "review_too_long" };
      }
      this.#put(draftKey, {
        review,
        created: Date.now(),
        code,
        expires: Date.now() + 5 * minutes,
        expected,
        fields,
        ...(click === undefined ? {} : { click }),
      });
      return {
        status: "prepared",
        page: page.url,
        title: page.title,
        click: button
          ? { label: button.label, destination: button.destination }
          : undefined,
        fields: proposed,
        approval: `/confirm-browser ${code}`,
        expiresInMinutes: 5,
      };
    });
  }

  approve(code: string, signal: AbortSignal) {
    return this.#exclusive(async () => {
      const session = this.#session();
      const draft = this.#get(draftKey, draftSchema);
      if (
        !session ||
        session.handoffUntil ||
        !draft ||
        code !== draft.code ||
        draft.expires <= Date.now()
      ) {
        return { status: "no_active_approval" };
      }
      signal.throwIfAborted();
      this.#invalidateAccess(session);
      try {
        const result = await this.#step(session, {
          kind: "apply",
          expected: draft.expected,
          fields: draft.fields,
          ...(draft.click === undefined ? {} : { click: draft.click }),
        });
        return result.status === "unavailable" || result.status === "blocked"
          ? { status: "delivery_unknown" }
          : result;
      } catch {
        return { status: "delivery_unknown" };
      }
    });
  }

  autofill(action: Credentials) {
    return this.#exclusive(async () => {
      const session = this.#session();
      if (!session || session.handoffUntil) {
        return { status: "manual" };
      }
      this.#delete(draftKey);
      delete session.ticket;
      // Pause model actions until the user signs in via Live View and resumes.
      this.#put(sessionKey, { ...session, handoffUntil: 1 });
      return fillLogin(env.BROWSER, session, action);
    });
  }

  tabs(index?: number) {
    return this.#exclusive(async () => {
      const session = this.#session();
      if (!session || session.handoffUntil) {
        return { status: session ? "handoff" : "no_session" };
      }
      const tabs = await targets(env.BROWSER, session);
      if (index === undefined) {
        return {
          status: "tabs",
          text:
            tabs
              .slice(0, 12)
              .map((tab, i) => i + 1 + ". " + tab.origin)
              .join("\n") || "No allowed tabs.",
        };
      }

      const tab = tabs[index - 1];
      if (!tab) {
        return { status: "missing", text: "Try /browser tabs." };
      }
      await env.BROWSER.devtools.activateTarget(session.id, tab.id);
      this.#delete(draftKey);
      delete session.ticket;
      this.#put(sessionKey, { ...session, targetId: tab.id });
      return { status: "selected", text: "Selected " + tab.origin };
    });
  }

  utility(
    text: string,
    file: BrowserFile | undefined,
    tenant: string,
    schedule: (id: string, when: Date) => Promise<unknown>,
  ): Promise<UtilityResult> {
    const index = /^\/browser tab (\d{1,2})$/u.exec(text)?.[1];
    if (text === "/browser tabs" || index) {
      return this.tabs(index ? Number(index) : undefined);
    }
    return this.#exclusive(async (): Promise<UtilityResult> => {
      if (text === "/browser forget") {
        this.#delete(profileKey);
        return {
          status: "forgotten",
          text: "Saved session removed. Use /browser close to end the current session.",
        };
      }
      const session = this.#session();
      if (!session || session.handoffUntil) {
        return { status: session ? "handoff" : "no_session" };
      }
      const tabs = await targets(env.BROWSER, session);
      const tab = currentTarget(tabs, session);
      if (!tab) {
        return {
          status: "missing",
          text: "Choose a page with /browser tabs and /browser tab <number>.",
        };
      }
      if (text === "/browser remember " + tab.origin) {
        const expires = Date.now() + 1440 * minutes;
        const id = "profile:" + crypto.randomUUID();
        const value = await rememberSession(
          env,
          tenant,
          session.id,
          tab,
          expires,
        );
        if (!value) {
          return {
            status: "manual",
            text: "This site does not support session saving.",
          };
        }
        await schedule(id, new Date(expires));
        this.#put(profileKey, { value, id, expires });
        return {
          status: "saved",
          text: "Session saved for up to 24 h. Use /browser forget to remove it.",
        };
      }
      if (text === "/browser restore " + tab.origin) {
        const saved = this.#get(profileKey, profileSchema);
        if (!saved || saved.expires <= Date.now()) {
          return { status: "expired", text: "No saved session." };
        }
        this.#invalidateAccess(session);
        const ok = await restoreSession(
          env,
          tenant,
          session.id,
          tab,
          saved.value,
        );
        return {
          status: ok ? "restored" : "unavailable",
          text: ok
            ? "Session restored. Open the page again to refresh it."
            : "No matching session.",
        };
      }
      if (/^\/browser (?:restore|remember)\b/u.test(text)) {
        return {
          status: "origin",
          text:
            "To save or restore this site's session for up to 24 h, include its exact origin, " +
            tab.origin,
        };
      }
      if (text.startsWith("/browser upload ")) {
        this.#invalidateAccess(session);
      }
      return fileAction(env.BROWSER, session, tab, text, file);
    });
  }

  issueHandoff() {
    return this.#exclusive(async () => {
      const session = this.#session();
      const active =
        session && (await lookupBrowserSession(env.BROWSER, session.id));
      if (!session || !active || active.endTime) {
        this.#forget();
        return { status: "no_session" as const };
      }
      if (
        session.handoffUntil > Date.now() ||
        (session.handoffUntil &&
          active.connectionId &&
          !active.connectionEndTime)
      ) {
        return { status: "handoff_pending" as const };
      }
      const code = crypto.randomUUID();
      const expires = Date.now() + browserTicketSeconds * 1000;
      this.#put(sessionKey, { ...session, ticket: { code, expires } });
      return { status: "ready" as const, code };
    });
  }

  control(action: "resume" | "close" | { ticket: string }) {
    return this.#exclusive(async () => {
      const session = this.#session();
      if (!session) {
        return { status: "no_session" };
      }
      if (action === "close") {
        await this.#close(session);
        return { status: "closed" };
      }
      if (
        typeof action !== "string" &&
        (session.ticket?.code !== action.ticket ||
          session.ticket.expires <= Date.now())
      ) {
        return { status: "expired" };
      }
      this.#delete(draftKey);
      delete session.ticket;
      this.#put(sessionKey, session);
      const active = await lookupBrowserSession(env.BROWSER, session.id);
      if (!active || active.endTime) {
        this.#forget();
        return { status: "no_session" };
      }
      if (
        session.handoffUntil > Date.now() ||
        (session.handoffUntil &&
          active.connectionId &&
          !active.connectionEndTime)
      ) {
        return { status: "handoff_pending" };
      }
      if (action === "resume") {
        this.#put(sessionKey, { ...session, handoffUntil: 0 });
        return { status: "resumed" };
      }
      const view = await env.BROWSER.getLiveView(session.id, {
        mode: "tab",
        ...(session.targetId ? { targetId: session.targetId } : {}),
        expiresInMs: minutes,
      });
      this.#put(sessionKey, { ...session, handoffUntil: Date.now() + minutes });
      return { status: "handoff", url: view.devtoolsFrontendUrl };
    });
  }
}
