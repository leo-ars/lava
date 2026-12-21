import { cloudflare } from "@cloudflare/vite-plugin";
import { flue, flueWorkerConfig } from "@flue/vite";
import { defineConfig } from "vite";

export default defineConfig(({ command, mode }) => {
  const agent = flue();
  const configureWorker = flueWorkerConfig();
  const publicBot = mode === "public-telegram";
  const browserOrigin = process.env["LAVA_BROWSER_CONTROL_ORIGIN"];
  const webhookOrigin = process.env["LAVA_TELEGRAM_WEBHOOK_ORIGIN"];
  const mailDomain = process.env["LAVA_MAIL_DOMAIN"]?.toLowerCase();
  const storeId = process.env["LAVA_TELEGRAM_STORE_ID"];
  if (
    browserOrigin &&
    (!browserOrigin.startsWith("https://") ||
      URL.parse(browserOrigin)?.origin !== browserOrigin)
  ) {
    throw new Error("LAVA_BROWSER_CONTROL_ORIGIN must be an HTTPS origin.");
  }

  return {
    appType: "custom",
    build: { outDir: publicBot ? ".cloudflare/public-build" : "dist" },
    envDir: process.env["SKIP_ENV_FILES"] ? false : import.meta.dirname,
    plugins: [
      agent,
      {
        name: "lava-flue-log-privacy",
        apply: "build",
        transform(_code, id, { magicString }) {
          if (!id.includes("/node_modules/@flue/runtime/dist/")) {
            return null;
          }
          if (!magicString) {
            this.error("Lava's Flue log filter requires build source mapping.");
          }
          // Flue logs can contain provider errors, request data, and conversation IDs.
          // Keep the severity and error stack without forwarding the arguments.
          magicString.prepend(`
const console = {
  error: () => globalThis.console.error(new Error("Flue runtime error")),
  warn: () => globalThis.console.warn("Flue runtime warning"),
  info: () => globalThis.console.info("Flue runtime info"),
  log: () => globalThis.console.log("Flue runtime log"),
  debug: () => globalThis.console.debug("Flue runtime debug"),
};`);
          return {
            code: magicString.toString(),
            map: magicString.generateMap({ source: id, hires: true }),
          };
        },
      },
      cloudflare({
        configPath: publicBot ? "wrangler.public.jsonc" : "wrangler.jsonc",
        viteEnvironment: { name: "personal_agent" },
        inspectorPort: false,
        persistState: mode !== "test",
        config(config) {
          if (publicBot) {
            config.main = "";
          }
          configureWorker(config);
          config.vars = {
            ...config.vars,
            ...(browserOrigin && { BROWSER_CONTROL_ORIGIN: browserOrigin }),
          };
          if (mailDomain && command === "build") {
            if (!/^(?:[a-z0-9][a-z0-9-]*\.)+[a-z]{2,}$/u.test(mailDomain)) {
              throw new Error("Invalid LAVA_MAIL_DOMAIN");
            }
            config.vars["MAIL_DOMAIN"] = mailDomain;
            config.send_email = [{ name: "EMAIL" }];
          }
          if (storeId) {
            for (const secret of config.secrets_store_secrets) {
              secret.store_id = storeId;
            }
          }
          if (!publicBot && webhookOrigin) {
            const webhook = new URL(webhookOrigin);
            if (
              webhook.protocol !== "https:" ||
              webhook.origin !== webhookOrigin
            ) {
              throw new Error(
                "LAVA_TELEGRAM_WEBHOOK_ORIGIN must be an HTTPS origin.",
              );
            }
            config.vars["TELEGRAM_WEBHOOK_ORIGIN"] = webhook.origin;
            config.routes = [
              { pattern: webhook.hostname, custom_domain: true },
            ];
          }
          if (
            command === "serve" &&
            (mode === "development" || mode === "test")
          ) {
            config.vars = {
              ...config.vars,
              LOCAL_DEMO: "on",
              TELEGRAM_WEBHOOK_ORIGIN: "",
            };
            config.ai = undefined;
            config.services = [];
            config.secrets_store_secrets = [];
            delete config.secrets;
          }
        },
      }),
    ],
    environments: {
      personal_agent: {
        optimizeDeps: {
          noDiscovery: true,
          include: [
            "@flue/runtime",
            "@flue/runtime/cloudflare",
            "@flue/runtime/cloudflare/internal",
            "@flue/runtime/cloudflare/workers-ai",
            "@flue/runtime/internal",
            "@flue/runtime/routing",
            "@flue/sdk",
            "fflate",
            "hono",
            "hono/body-limit",
            "hono/html",
            "postal-mime",
            "valibot",
            "jose",
            "zod",
          ],
        },
      },
    },
    server: { host: "127.0.0.1", port: 5175, strictPort: true },
  };
});
