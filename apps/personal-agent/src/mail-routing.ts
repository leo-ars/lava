import { mailTarget, parseLetter, type Letter } from "./mail.ts";
import { publicTelegram } from "./telegram-api.ts";

export async function deliverLetter(
  env: Cloudflare.Env,
  alias: string,
  letter: Letter,
): Promise<boolean> {
  if (
    !env.MAIL_DOMAIN ||
    mailTarget(alias + "@" + env.MAIL_DOMAIN, env.MAIL_DOMAIN) !== alias ||
    alias.startsWith("g-") !== publicTelegram
  ) {
    return false;
  }
  const target = await env.PANAMA_TELEGRAM.getByName(
    "route:" + alias,
  ).mailRoute();
  if (!target) {
    return false;
  }
  return env.PANAMA_TELEGRAM.getByName(target).receiveMail(alias, letter);
}

export async function email(
  message: ForwardableEmailMessage,
  env: Cloudflare.Env,
) {
  const alias = mailTarget(message.to, env.MAIL_DOMAIN ?? "");
  if (
    !alias ||
    publicTelegram ||
    !message.from ||
    message.headers.get("auto-submitted")?.toLowerCase().startsWith("auto-")
  ) {
    message.setReject("Unknown recipient or automated mail");
    return;
  }
  const letter = await parseLetter(message.raw, message.rawSize).catch(
    () => null,
  );
  if (!letter) {
    message.setReject("Invalid message or over 1 MiB");
    return;
  }
  const ok = alias.startsWith("g-")
    ? await env.PUBLIC_TELEGRAM.receiveMail(alias, letter)
    : await deliverLetter(env, alias, letter);
  if (!ok) {
    message.setReject("Mailbox unavailable");
  }
}
