export { PanamaTelegram } from "./telegram.ts";
export { PublicModelBudget } from "./public-model-budget.ts";
export { PublicTelegramIngress } from "./public-telegram-ingress.ts";

declare global {
  namespace Cloudflare {
    interface Env {
      MEDIA: R2Bucket;
      MAIL_DOMAIN?: string;
      EMAIL?: SendEmail;
      BROWSER_SESSION_KEY: string;
    }
  }
}

import { email } from "./mail-routing.ts";
export default { email };
