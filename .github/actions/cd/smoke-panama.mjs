const origin = new URL(process.env["PANAMA_URL"] ?? "");
if (origin.protocol !== "https:" || origin.href !== `${origin.origin}/`) {
  throw new Error("PANAMA_URL must be an HTTPS origin.");
}

/** @param {string} path */
async function probe(path) {
  const response = await fetch(new URL(path, origin), {
    redirect: "manual",
    signal: AbortSignal.timeout(10_000),
  });
  await response.body?.cancel();
  return response;
}

const [home, browser, pairing] = await Promise.all(
  ["/", "/browser-control", "/api/telegram"].map(probe),
);
if (
  home.status !== 302 ||
  home.headers.get("location") !== "https://t.me/lava_telegram_bot"
) {
  throw new Error(`Laval did not redirect to Telegram (${home.status}).`);
}
if (
  browser.status !== 200 ||
  browser.headers.get("cache-control") !== "no-store"
) {
  throw new Error(
    `Laval Browser Control is not available (${browser.status}).`,
  );
}
const location = new URL(pairing.headers.get("location") ?? "", origin);
if (
  pairing.status !== 302 ||
  location.protocol !== "https:" ||
  !location.pathname.startsWith("/cdn-cgi/access/login/") ||
  (location.origin !== origin.origin &&
    !location.hostname.endsWith(".cloudflareaccess.com"))
) {
  throw new Error(`Laval pairing did not require Access (${pairing.status}).`);
}
console.log(
  "Laval redirects to Telegram, serves Browser Control, and protects pairing.",
);
