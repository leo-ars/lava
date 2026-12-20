import { z } from "zod";

const control = z.object({
  index: z.number().int().nonnegative(),
  tag: z.string(),
  type: z.string(),
  label: z.string(),
  destination: z.string().optional(),
  sensitive: z.boolean(),
  options: z.array(z.object({ label: z.string(), value: z.string() })),
});

const pageState = z.object({
  status: z.literal("page"),
  url: z.string(),
  title: z.string(),
  revision: z.string(),
  text: z.string(),
  login: z.boolean(),
  controls: z.array(control),
});

const response = z.object({
  success: z.literal(true),
  result: z.union([
    pageState,
    z.object({ status: z.enum(["changed", "blocked"]) }),
  ]),
});

type BrowserStep =
  | { kind: "open"; url: string }
  | { kind: "inspect" }
  | {
      kind: "apply";
      expected: string;
      fields: { index: number; value: string }[];
      click?: number;
    };

interface ScriptBinding {
  script(
    code: string,
    options: {
      library: "playwright";
      timeout: number;
      sessionId: string;
      targetId?: string;
    },
  ): Promise<Response>;
}

export function supportsBrowserScript(
  binding: object,
): binding is ScriptBinding {
  const script: unknown = Reflect.get(binding, "script");
  return typeof script === "function";
}

// Browser Run freezes its allowlist at acquisition. A bare domain may
// redirect to its www child before Playwright can inspect the document.
export function navigationHosts(host: string) {
  return host.split(".").length === 2 && host.length <= 249
    ? [host, `www.${host}`]
    : [host];
}

const browserProgram = String.raw`
  const selector = 'a[href],button,input,textarea,select,[role="button"],[role="tab"],[contenteditable="true"]';
  const snapshot = () => page.evaluate(async (selector) => {
    const clean = (text, length) => text.replace(/\s+/g, " ").trim().slice(0, length);
    const login = [...document.querySelectorAll('input[type="password"],input[autocomplete="one-time-code"],input[autocomplete="current-password"],input[autocomplete="new-password"]')]
      .some(element => element.getClientRects().length > 0);
    const controls = [];
    const identity = [];
    for (const [index, element] of [...document.querySelectorAll(selector)].entries()) {
      if (!element.getClientRects().length || element.matches(':disabled,[aria-disabled="true"]')) continue;
      const tag = element.localName;
      const type = element.getAttribute("role") ?? element.type ?? tag;
      if (type === "hidden") continue;
      const label = clean(element.getAttribute("aria-label") || [...(element.labels ?? [])].map(l => l.innerText).join(" ") ||
        element.getAttribute("placeholder") || element.innerText || element.getAttribute("name") || element.getAttribute("title") || (type === "submit" ? element.value : "") || "", 180);
      const address = tag === "a" ? element.href :
        element.type === "submit" && element.form ? (element.hasAttribute("formaction") ? element.formAction : element.form.action) : "";
      const destination = address ? URL.parse(address, location.href) : null;
      const unsafe = Boolean(address && (!destination || destination.protocol!=="https:" ||
        destination.username || destination.password || destination.port));
      const sensitive = unsafe || login && (tag === "input" || tag === "textarea" || element.isContentEditable) ||
        /password|one.time.code|passcode|card.number|cvv|cvc|cc-|security.code|secret|recovery.code/i.test(
          [type, label, element.name, element.autocomplete].join(" "));
      const visible = {
        index, tag, type, label, sensitive,
        ...(!unsafe && destination ? {destination: destination.origin + destination.pathname} : {}),
        options: tag === "select" && !sensitive
          ? [...element.options].filter(option => !option.disabled).slice(0, 40)
            .map(option => ({label: clean(option.label, 120), value: option.value.slice(0, 200)}))
          : [],
      };
      controls.push(visible);
      identity.push([visible, element.id, element.name, address, element.getAttribute("target"),
        element.getAttribute("formmethod"), element.form?.method, element.form?.target,
        !sensitive && ["input", "textarea", "select"].includes(tag) ? element.value : null,
        !sensitive && (element.type === "checkbox" || element.type === "radio") ? element.checked : null]);
      if (controls.length === 60) break;
    }
    const {origin, pathname} = location;
    const text = login ? "" : clean(document.body?.innerText ?? "", 3_000);
    const revision = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify([location.href, text, identity])));
    return {
      status: "page", url: origin === "null" ? "about:blank" : origin + pathname,
      title: clean(document.title, 180), text,
      revision: Array.from(new Uint8Array(revision), byte => byte.toString(16).padStart(2, "0")).join(""),
      login, controls: login ? [] : controls,
    };
  }, selector);
  const checkHost = (value) => {
    const url = new URL(value);
    return url.protocol === "https:" && hosts.includes(url.hostname) && !url.port && !url.username && !url.password;
  };
  let allowWrites = false;
  const route = async route => {
    const request = route.request();
    const url = new URL(request.url());
    const read = ["GET", "HEAD", "OPTIONS"].includes(request.method());
    const asset = ["script", "stylesheet", "image", "font", "media"].includes(request.resourceType());
    if ((!checkHost(request.url()) && !(url.protocol === "https:" && read && asset)) ||
        (!read && !allowWrites)) {
      await route.abort();
      return;
    }
    await route.continue();
  };
  const context = page.context();
  await context.route("**/*", route);
  try {
    if (step.kind === "open") {
      const navigate = () => page.goto(step.url, {waitUntil: "domcontentloaded", timeout: 4500});
      let reply = await navigate();
      if ([502,503,504].includes(reply?.status()) && page.url()===step.url && checkHost(page.url())) reply=await navigate();
      if (!reply?.ok() || !checkHost(page.url())) return {status:"blocked"};
    } else if (!checkHost(page.url())) {
      return {status:"blocked"};
    }
    if (step.kind !== "apply") return snapshot();
    const targets = await page.$$(selector);
    const current = await snapshot();
    if (current.login || current.revision !== step.expected) return {status:"changed"};
    allowWrites = true;
    for (const {index,value} of step.fields) {
      const field = current.controls.find(control => control.index === index);
      if (!field || field.sensitive) return {status:"changed"};
      const target = targets[index];
      if (field.tag === "select") await target.selectOption({value}, {timeout: 2500});
      else await target.fill(value, {timeout: 2500});
    }
    if (step.click !== undefined) {
      if (!checkHost(page.url())) return {status:"blocked"};
      const before = current.controls.find(item=>item.index===step.click);
      const after = (await snapshot()).controls.find(item=>item.index===step.click);
      if(!before || before.sensitive || JSON.stringify(after)!==JSON.stringify(before))return {status:"blocked"};
      await targets[step.click].click({timeout: 3500});
      await page.waitForLoadState("domcontentloaded", {timeout: 2000}).catch(() => {});
    }
    return checkHost(page.url()) ? await snapshot() : {status:"blocked"};
  } finally {
    await context.unroute("**/*", route);
  }`;

export async function runBrowserStep(
  binding: object,
  session: { id: string; hosts: string[]; targetId?: string | undefined },
  step: BrowserStep,
) {
  if (!supportsBrowserScript(binding)) {
    return { status: "unavailable" as const, reason: "script_unsupported" };
  }
  const code = `async ({page}) => {
    const step = ${JSON.stringify(step)};
    const hosts = ${JSON.stringify(session.hosts)};
    ${browserProgram}
  }`;
  const request = async () => {
    try {
      return await binding.script(code, {
        library: "playwright",
        timeout: 12_000,
        sessionId: session.id,
        ...(session.targetId ? { targetId: session.targetId } : {}),
      });
    } catch {
      return undefined;
    }
  };
  let result = await request();
  // Only inspection is safe to replay. The first call may have finished even when its response was lost.
  if (
    step.kind === "inspect" &&
    (!result || [502, 503, 504].includes(result.status))
  ) {
    await result?.body?.cancel();
    result = await request();
  }
  if (!result) {
    return { status: "unavailable" as const, reason: "script_request" };
  }
  if (!result.ok) {
    await result.body?.cancel();
    return {
      status:
        result.status === 404 || result.status === 410
          ? ("expired" as const)
          : ("unavailable" as const),
      httpStatus: result.status,
      reason: "script_http",
    };
  }
  const parsed = response.safeParse(await result.json().catch(() => null));
  return parsed.success
    ? parsed.data.result
    : { status: "unavailable" as const, reason: "script_response" };
}

// Keep page text, form values, URLs and session identifiers out of direct replies.
export function browserOpenReply(result: {
  status: string;
  reason?: string;
  httpStatus?: number;
  login?: boolean;
  controls?: { tag: string; sensitive: boolean }[];
}) {
  switch (result.status) {
    case "page": {
      if (result.login) {
        return "Page opened. Use /browser to sign in yourself.";
      }
      const fields =
        result.controls?.filter(
          (item) =>
            !item.sensitive &&
            ["input", "select", "textarea"].includes(item.tag),
        ).length ?? 0;
      return `Page opened in Chromium. Visible non-sensitive form fields: ${fields}. Tell me what to prepare on the open page, or use /browser to take over.`;
    }
    case "another_site":
      return "Another site is open. Send /browser close before opening a different site.";
    case "browser_limit":
      return "Today's browser limit has been reached. Try again after midnight UTC.";
    case "handoff":
      return "Close Live View and send /browser resume first.";
    case "invalid_url":
      return "Use /browser open with a public HTTPS URL.";
    case "busy":
      return "The browser is busy. Try again when the current action finishes.";
    default:
      return `Browser error (${result.reason ?? result.status}${result.httpStatus ? ` HTTP ${result.httpStatus}` : ""}). Send /browser close to reset the session before retrying.`;
  }
}
