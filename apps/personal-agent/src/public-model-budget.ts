import type { CloudflareAIBinding } from "@flue/runtime/cloudflare/workers-ai";
import { DurableObject } from "cloudflare:workers";
import { assistantModelId, publicModelBudgetError } from "./model.ts";

const dailyModelCalls = 100;
const dailyResearchRequests = 10;
const dailyBrowserSessions = 10;
export const publicOutputLimit = 1_024;

export function utcDay(now = Date.now()) {
  return Math.floor(now / 86_400_000);
}

export class PublicModelBudget extends DurableObject {
  reserve() {
    return this.#reserve("usage", dailyModelCalls);
  }

  reserveResearch() {
    return this.#reserve("research", dailyResearchRequests);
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
): CloudflareAIBinding {
  return {
    async run(model, inputs, options) {
      if (model !== assistantModelId) {
        throw new Error("Model unavailable for public Lava.");
      }
      if (!(await env.PUBLIC_MODEL_BUDGET.getByName("daily").reserve())) {
        throw new Error(publicModelBudgetError);
      }
      const capped: Record<string, unknown> = {
        ...inputs,
        max_completion_tokens: publicOutputLimit,
        reasoning_effort: "none",
      };
      delete capped["max_tokens"];
      return binding.run(model, capped, options);
    },
  };
}
