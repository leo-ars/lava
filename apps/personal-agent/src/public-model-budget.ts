import type { CloudflareAIBinding } from "@flue/runtime/cloudflare/workers-ai";
import {
  getCloudflareContext,
  type CloudflareContext,
} from "@flue/runtime/cloudflare";
import { DurableObject, env as workerEnv } from "cloudflare:workers";
import { assistantModelId, publicModelBudgetError } from "./model.ts";

import { publicTelegram } from "./telegram-api.ts";
import { account, utcDay, meteredResponse, type Tokens } from "./usage.ts";

const dailyModelCalls = 100;
const dailyResearchRequests = 10;
const dailyBrowserSessions = 10;
export const publicOutputLimit = 1_024;

export function reserveUsage(
  kind: "model" | "embedding" | "browser" | "web",
  mission?: string,
  tokens?: Tokens,
  sql: CloudflareContext["storage"]["sql"] = getCloudflareContext().storage.sql,
) {
  return account(workerEnv, publicTelegram, sql, kind, mission, tokens);
}

export class PublicModelBudget extends DurableObject {
  reserve() {
    return this.#reserve("usage", dailyModelCalls);
  }

  reserveResearch() {
    return this.#reserve("research", dailyResearchRequests);
  }

  reserveMail() {
    return this.#reserve("email", 50);
  }

  reserveBrowser() {
    return this.#reserve("browser", dailyBrowserSessions);
  }

  #reserve(key: string, limit: number) {
    const today = utcDay();
    const { kv } = this.ctx.storage;
    const usage = kv.get<{ day: number; calls: number }>(key);
    const calls = usage?.day === today ? usage.calls : 0;
    if (calls >= limit) {
      return false;
    }
    kv.put(key, { day: today, calls: calls + 1 });
    return true;
  }
}

declare global {
  namespace Cloudflare {
    interface Env {
      PUBLIC_MODEL_BUDGET: DurableObjectNamespace<PublicModelBudget>;
    }
  }
}

export function publicModelBinding(
  env: Cloudflare.Env,
  binding: CloudflareAIBinding,
  guest = true,
): CloudflareAIBinding {
  return {
    async run(model, inputs, options) {
      if (guest && model !== assistantModelId) {
        throw new Error("Model unavailable for public Lava.");
      }
      const sql = getCloudflareContext().storage.sql;
      const day = utcDay();
      const tokens = {
        input: Math.ceil(JSON.stringify(inputs).length / 3.5),
        output: guest ? publicOutputLimit : 16384,
      };
      if (!(await account(env, guest, sql, "model", undefined, tokens))) {
        throw new Error(publicModelBudgetError);
      }
      const payload = { ...inputs };
      if (guest) {
        payload["max_completion_tokens"] = publicOutputLimit;
        payload["reasoning_effort"] = "none";
        delete payload["max_tokens"];
      }
      const response = await binding.run(model, payload, options);
      return response instanceof Response
        ? meteredResponse(response, sql, tokens, day)
        : response;
    },
  };
}
