import { Buffer } from "node:buffer";
import { z } from "zod";
import { connectTarget, pageOperation } from "./browser-connection.ts";
import {
  browserResultFile,
  fileLimit,
  safeFile,
  type BrowserFile,
} from "./browser-files.ts";
import { publicUrl } from "./browser.ts";

type Session = { id: string; hosts: string[]; targetId?: string | undefined };
export type Credentials = { origin: string; login: string; secret: string };
export type UtilityResult = {
  status: string;
  text?: string;
  file?: BrowserFile & { name: string };
};
export type BrowserPage = { id: string; origin: string };

export async function targets(browser: BrowserRun, session: Session) {
  const tabs = await browser.devtools.listTargets(session.id);
  return tabs.flatMap(({ type, id, url }) => {
    const checked = publicUrl.safeParse(url);
    return type === "page" &&
      checked.success &&
      session.hosts.includes(checked.data.hostname)
      ? [{ id, origin: checked.data.origin }]
      : [];
  });
}

export function currentTarget(tabs: BrowserPage[], session: Session) {
  return session.targetId
    ? tabs.find((tab) => tab.id === session.targetId)
    : tabs.length === 1
      ? tabs[0]
      : undefined;
}

const loginScript = String.raw`
  const visible = el => !el.disabled && !el.readOnly && el.getClientRects().length && getComputedStyle(el).visibility==="visible";
  const passwords=[...document.querySelectorAll('input[type="password"]')].filter(visible);
  if(passwords.length!==1)return false;
  const password=passwords[0], form=password.form;
  if(!form || password.autocomplete==="new-password" || new URL(form.action,location.href).origin!==origin ||
    form.method.toLowerCase()!=="post" || form.querySelector('[formaction], [autocomplete^="cc-"], [autocomplete="one-time-code"]'))return false;
  const users=[...form.elements].filter(el=>el instanceof HTMLInputElement && visible(el) &&
    ["email","text","tel"].includes(el.type) && !/code|cvv|cvc|card|token/i.test(el.name));
  if(users.length!==1)return false;
  const field=users[0];
  field.value=input.login;
  password.value=input.secret;
  for(const el of [field,password]){
    el.dispatchEvent(new Event('input',{bubbles:true}));
    el.dispatchEvent(new Event('change',{bubbles:true}));
  }
  return true;
`;

export async function fillLogin(
  browser: BrowserRun,
  session: Session,
  auth: Credentials,
) {
  const tab = currentTarget(await targets(browser, session), session);
  if (!tab || tab.origin !== auth.origin) {
    return { status: "wrong_origin" };
  }
  const done = await connectTarget(browser, session.id, tab.id, (call) =>
    pageOperation(call, tab.origin, loginScript, auth),
  );
  return { status: done === true ? "filled" : "manual" };
}

const filePage = String.raw`
  if(document.querySelector('input[type="password"],input[autocomplete^="cc-"],input[autocomplete="one-time-code"]')) return false;
  const control = document.querySelectorAll('a[href],button,input,textarea,select,[role="button"],[role="tab"],[contenteditable="true"]')[input.index];
  if(input.kind==="screen") return document.querySelector("iframe,embed,object")===null;
  if(!control?.getClientRects().length)return false;
  if(input.kind==="upload"){
    if(control.type!=="file" || control.disabled || (control.form && new URL(control.form.action,location.href).origin!==origin))return false;
    const dt=new DataTransfer();
    const bytes=Uint8Array.from(atob(input.file.data), c=>c.charCodeAt(0));
    dt.items.add(new File([bytes],input.file.name,{type:input.file.mime}));
    control.files=dt.files;
    control.dispatchEvent(new Event('input',{bubbles:true}));
    control.dispatchEvent(new Event('change',{bubbles:true}));
    return true;
  }
  if(control.tagName!=="A" || new URL(control.href).origin!==origin)return false;
  const response=await fetch(control.href,{credentials:"same-origin",mode:"same-origin",redirect:"error",cache:"no-store"});
  const mime=response.headers.get("content-type")?.split(";")[0];
  if(!response.ok || !response.body || !["image/png","image/jpeg","image/webp","application/pdf"].includes(mime))return false;
  const reader=response.body.getReader();
  let binary="";
  for(;;){
    const {value,done}=await reader.read();
    if(done)break;
    if(binary.length+value.length>input.limit){await reader.cancel();return false;}
    for(let i=0;i<value.length;i+=8192) binary+=String.fromCharCode(...value.subarray(i,i+8192));
  }
  return {mime,data:btoa(binary)};
`;

export async function fileAction(
  browser: BrowserRun,
  session: Session,
  tab: BrowserPage,
  text: string,
  upload?: BrowserFile,
): Promise<UtilityResult> {
  const index = /^\/browser download (\d{1,5})$/u.exec(text)?.[1];
  const attach =
    /^\/browser upload (\d{1,5}) ([\da-f-]{36}) (https:\/\/[^/\s]+)$/u.exec(
      text,
    );
  const screenshot = text === "/browser screenshot";
  const file = upload && safeFile(upload);
  if (
    !screenshot &&
    !index &&
    !(
      attach &&
      tab.origin === attach[3] &&
      file &&
      z.uuid().safeParse(attach[2]).success
    )
  ) {
    return {
      status: "invalid",
      text: "Use /browser screenshot, /browser download <link index> or /browser upload <file input index> <file UUID> <HTTPS origin>. Upload makes the file immediately accessible to that site. Images and PDFs up to 3 MiB.",
    };
  }
  return connectTarget(browser, session.id, tab.id, async (call) => {
    const action = await pageOperation(call, tab.origin, filePage, {
      kind: screenshot ? "screen" : attach ? "upload" : "download",
      index: Number(index ?? attach?.[1] ?? 0),
      limit: fileLimit,
      ...(attach && file
        ? { file: { ...file, data: Buffer.from(file.data).toString("base64") } }
        : {}),
    });
    if (attach) {
      return action === true
        ? {
            status: "attached",
            text: "File shared with the site. Check it before submitting.",
          }
        : { status: "manual" };
    }
    const result = browserResultFile(
      screenshot && action === true
        ? {
            mime: "image/jpeg",
            data: z.object({ data: z.string() }).parse(
              await call("Page.captureScreenshot", {
                format: "jpeg",
                quality: 75,
              }),
            ).data,
          }
        : action,
    );
    return result
      ? { status: "file", file: result }
      : {
          status: "manual",
          text: "File unavailable or this page contains sensitive fields. Use /browser for Live View.",
        };
  });
}
