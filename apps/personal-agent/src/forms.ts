import { createHash } from "node:crypto";
import * as v from "valibot";
import { z } from "zod";
import { publicUrl } from "./browser.ts";

const formLimit = 5;
const fieldLimit = 20;
const htmlLimit = 512_000;
const inputTypes = new Set([
  "text",
  "email",
  "tel",
  "url",
  "search",
  "number",
  "date",
  "time",
  "datetime-local",
  "hidden",
]);
const sensitiveField =
  /(?:password|passcode|credit.?card|card.?number|cc-|cvv|cvc|iban|passport|social.?security)/iu;
const csrfField =
  /(?:csrf|authenticity_token|requestverificationtoken|nonce)/iu;

interface Field {
  name: string;
  type: string;
  required: boolean;
  value: string;
  pattern: string | null;
  maxLength: string | null;
  options: { value: string; label: string }[];
}

interface Form {
  action: string;
  fields: Field[];
  text: string;
  supported: boolean;
}

export const formDraft = v.strictObject({
  url: v.pipe(v.string(), v.nonEmpty(), v.maxLength(2_048)),
  index: v.pipe(
    v.number(),
    v.integer(),
    v.minValue(0),
    v.maxValue(formLimit - 1),
  ),
  fingerprint: v.pipe(v.string(), v.length(64)),
  fields: v.pipe(
    v.array(
      v.strictObject({
        name: v.pipe(v.string(), v.nonEmpty(), v.maxLength(128)),
        value: v.pipe(v.string(), v.maxLength(2_000)),
      }),
    ),
    v.maxLength(fieldLimit),
  ),
});

export type FormDraft = v.InferOutput<typeof formDraft>;

function newForm(element: Element, url: URL, base: URL): Form {
  const action = element.getAttribute("action");
  const target = action ? URL.parse(action, base) : url;
  const encoding = element.getAttribute("enctype");
  return {
    action: target?.href ?? "",
    fields: [],
    text: "",
    supported:
      target?.origin === url.origin &&
      !target.username &&
      !target.password &&
      !target.hash &&
      element.getAttribute("method")?.toLowerCase() === "post" &&
      (encoding === null ||
        encoding.toLowerCase() === "application/x-www-form-urlencoded"),
  };
}

function addField(form: Form, element: Element) {
  const type =
    element.tagName === "input"
      ? (element.getAttribute("type") ?? "text").toLowerCase()
      : element.tagName;
  const name = element.getAttribute("name");
  if (
    !name ||
    element.hasAttribute("disabled") ||
    ["submit", "button", "reset"].includes(type)
  ) {
    return undefined;
  }
  if (
    form.fields.length === fieldLimit ||
    name.length > 128 ||
    form.fields.some((field) => field.name === name) ||
    sensitiveField.test(
      `${name} ${element.getAttribute("autocomplete") ?? ""}`,
    ) ||
    !(inputTypes.has(type) || type === "textarea" || type === "select") ||
    element.hasAttribute("multiple") ||
    element.hasAttribute("form") ||
    (element.hasAttribute("readonly") && type !== "hidden")
  ) {
    form.supported = false;
    return undefined;
  }
  const field: Field = {
    name,
    type,
    required: element.hasAttribute("required"),
    value: element.getAttribute("value") ?? "",
    pattern: element.getAttribute("pattern"),
    maxLength: element.getAttribute("maxlength"),
    options: [],
  };
  form.fields.push(field);
  return field;
}

function addOption(form: Form, field: Field, element: Element) {
  if (element.hasAttribute("disabled")) {
    return;
  }
  const value = element.getAttribute("value");
  if (value === null || field.options.length >= 36 || value.length > 200) {
    form.supported = false;
    return;
  }
  field.options.push({
    value,
    label: element.getAttribute("label")?.slice(0, 150) ?? value,
  });
}

function boundedHtml(body: ReadableStream<unknown>) {
  let size = 0;
  return body.pipeThrough(
    new TransformStream<unknown, Uint8Array>({
      transform(chunk, controller) {
        if (!(chunk instanceof Uint8Array)) {
          throw new Error("Expected bytes in form response.");
        }
        size += chunk.byteLength;
        if (size > htmlLimit) {
          throw new Error("Form response too large.");
        }
        controller.enqueue(chunk);
      },
    }),
  );
}

async function readForms(url: URL, signal = AbortSignal.timeout(8_000)) {
  const response = await fetch(url, {
    redirect: "manual",
    signal: AbortSignal.any([signal, AbortSignal.timeout(8_000)]),
    headers: { Accept: "text/html" },
  });
  if (
    !response.ok ||
    !response.body ||
    response.headers.has("cf-mitigated") ||
    !response.headers.get("content-type")?.toLowerCase().startsWith("text/html")
  ) {
    await response.body?.cancel();
    return null;
  }

  const data = await parseForms(
    url,
    new Response(boundedHtml(response.body), { headers: response.headers }),
  );
  return {
    ...data,
    cookies: response.headers
      .getSetCookie()
      .slice(0, 12)
      .map((cookie) => cookie.split(";", 1)[0])
      .join("; ")
      .slice(0, 8_192),
  };
}

async function parseForms(url: URL, response: Response) {
  const forms: Form[] = [];
  const emails = new Set<string>();
  let form: Form | undefined;
  let select: Field | undefined;
  let base = url;
  const rewriter = new HTMLRewriter()
    .on('a[href^="mailto:" i]', {
      element(element) {
        const address = element
          .getAttribute("href")
          ?.slice(7)
          .split(/[?#]/u, 1)[0];
        if (
          address &&
          emails.size < 8 &&
          z.email().safeParse(address).success
        ) {
          emails.add(address);
        }
      },
    })
    .on("base[href]", {
      element(element) {
        const href = URL.parse(element.getAttribute("href") ?? "", url);
        if (href) {
          base = href;
        }
      },
    })
    .on("form", {
      element(element) {
        if (forms.length === formLimit) {
          return;
        }
        form = newForm(element, url, base);
        forms.push(form);
        element.onEndTag(() => {
          form = undefined;
        });
      },
      text(chunk) {
        if (form && form.text.length < 8_000) {
          form.text += chunk.text.slice(0, 8_000 - form.text.length);
        }
      },
    })
    .on("form input, form textarea, form select", {
      element(element) {
        if (!form?.supported) {
          return;
        }
        const field = addField(form, element);
        if (field?.type === "select") {
          select = field;
          element.onEndTag(() => {
            select = undefined;
          });
        }
      },
    })
    .on("form select option", {
      element(element) {
        if (select && form) {
          addOption(form, select, element);
        }
      },
    })
    .on(
      "form [formaction], form [formmethod], form fieldset[disabled], form .g-recaptcha, form .h-captcha, form .cf-turnstile",
      {
        element() {
          if (form) {
            form.supported = false;
          }
        },
      },
    );
  await rewriter.transform(response).body?.pipeTo(new WritableStream());
  return { forms, emails: [...emails] };
}

function fingerprint(form: Form) {
  return createHash("sha256")
    .update(
      JSON.stringify({
        ...form,
        text: form.text.replace(/\s+/gu, " ").trim(),
        fields: form.fields.map((field) =>
          field.type === "hidden" && csrfField.test(field.name)
            ? { ...field, value: "" }
            : field,
        ),
      }),
    )
    .digest("hex");
}

export async function inspectForms(input: string, signal?: AbortSignal) {
  const url = publicUrl.safeParse(input);
  if (!url.success) {
    return { status: "unavailable" };
  }
  try {
    const page = await readForms(url.data, signal);
    const forms =
      page?.forms.flatMap((form, index) => {
        const fields = form.fields.filter((field) => field.type !== "hidden");
        return form.supported && fields.length > 0
          ? [
              {
                index,
                fingerprint: fingerprint(form),
                destination: form.action,
                context: form.text.replace(/\s+/gu, " ").trim().slice(0, 2_000),
                fields: fields.map(({ name, type, required, options }) => ({
                  name,
                  type,
                  required,
                  options,
                })),
              },
            ]
          : [];
      }) ?? [];
    return {
      status: forms.length > 0 ? "forms_found" : "unavailable",
      url: url.data.href,
      forms,
      emails: page?.emails ?? [],
    };
  } catch {
    return { status: "unavailable" };
  }
}

function encodeForm(form: Form, fields: FormDraft["fields"]) {
  const values = new Map(fields.map(({ name, value }) => [name, value]));
  if (values.size !== fields.length) {
    return null;
  }
  const body = new URLSearchParams();
  for (const field of form.fields) {
    if (field.type === "hidden") {
      body.append(field.name, field.value);
      continue;
    }
    const value = values.get(field.name) ?? "";
    values.delete(field.name);
    if (
      (field.required && !value.trim()) ||
      (field.maxLength !== null && value.length > Number(field.maxLength)) ||
      (value &&
        field.type === "email" &&
        !z.email().safeParse(value).success) ||
      (field.type === "select" &&
        !field.options.some((option) => option.value === value))
    ) {
      return null;
    }
    body.append(field.name, value);
  }
  return values.size === 0 ? body : null;
}

export async function verifyForm(draft: FormDraft, signal?: AbortSignal) {
  const url = publicUrl.safeParse(draft.url);
  if (!url.success) {
    return null;
  }
  try {
    const page = await readForms(url.data, signal);
    const form = page?.forms[draft.index];
    if (!page || !form?.supported || fingerprint(form) !== draft.fingerprint) {
      return null;
    }
    const body = encodeForm(form, draft.fields);
    return body
      ? { url: url.data, action: form.action, body, cookies: page.cookies }
      : null;
  } catch {
    return null;
  }
}

export async function sendForm(
  form: NonNullable<Awaited<ReturnType<typeof verifyForm>>>,
  signal: AbortSignal,
) {
  try {
    const response = await fetch(form.action, {
      method: "POST",
      redirect: "manual",
      signal: AbortSignal.any([signal, AbortSignal.timeout(8_000)]),
      headers: {
        Origin: form.url.origin,
        Referer: form.url.href,
        ...(form.cookies ? { Cookie: form.cookies } : {}),
      },
      body: form.body,
    });
    const location =
      response.status === 302 || response.status === 303
        ? response.headers.get("location")
        : null;
    const receipt = location && URL.parse(location, form.action);
    const evidence = await confirmationText(response).catch(() => "");
    return {
      status: response.ok || receipt ? "sent_unverified" : "site_response",
      httpStatus: response.status,
      ...(evidence ? { evidence } : {}),
      ...(receipt &&
      receipt.origin === form.url.origin &&
      !receipt.username &&
      !receipt.password
        ? { receipt: receipt.href }
        : {}),
    };
  } catch {
    return { status: "delivery_unknown" };
  }
}

async function confirmationText(response: Response) {
  if (
    !response.ok ||
    !response.body ||
    response.headers.has("cf-mitigated") ||
    !response.headers.get("content-type")?.toLowerCase().startsWith("text/html")
  ) {
    await response.body?.cancel();
    return "";
  }
  let text = "";
  const rewriter = new HTMLRewriter()
    .on("script, style, template", {
      element(element) {
        element.remove();
      },
    })
    .on("body", {
      text(chunk) {
        text += chunk.text.slice(0, 3_000 - text.length);
      },
    });
  await rewriter
    .transform(
      new Response(boundedHtml(response.body), {
        headers: response.headers,
      }),
    )
    .body?.pipeTo(new WritableStream());
  return text.replace(/\s+/gu, " ").trim();
}
