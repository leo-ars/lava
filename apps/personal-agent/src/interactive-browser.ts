import type { CloudflareContext } from "@flue/runtime/cloudflare";
import { env } from "cloudflare:workers";
import { z } from "zod";
import { browserTicketSeconds } from "./browser-handoff.ts";
import {
  navigationHosts,
  runBrowserStep,
  supportsBrowserScript,
} from "./browser-navigation.ts";
import { lookupBrowserSession } from "./browser-session.ts";
import { publicUrl } from "./browser.ts";
import { publicTelegram } from "./telegram-api.ts";

type Sql = CloudflareContext["storage"]["sql"];
const sessionSchema = z.object({
  id: z.string(),
  hosts: z.array(z.string()),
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
        this.#delete(draftKey);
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
      if (
        publicTelegram &&
        !(await env.PUBLIC_MODEL_BUDGET.getByName("daily").reserveBrowser())
      ) {
        return {
          status: "browser_limit",
          message:
            "Lava has reached its shared browser session limit for today. Try again after midnight UTC.",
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
      this.#delete(draftKey);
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
        expiresInMs: minutes,
      });
      this.#put(sessionKey, { ...session, handoffUntil: Date.now() + minutes });
      return { status: "handoff", url: view.devtoolsFrontendUrl };
    });
  }
}
