import type { CloudflareAIBinding } from "@flue/runtime/cloudflare/workers-ai";
import {
  getCloudflareContext,
  type CloudflareContext,
} from "@flue/runtime/cloudflare";
import { DurableObject, env as workerEnv } from "cloudflare:workers";
import { capacity, type Lane } from "./capacity.ts";
import { readerMessages } from "./goals/reader.ts";
import { assistantModelId, publicModelBudgetError } from "./model.ts";

import { publicTelegram } from "./telegram-api.ts";
import { account, utcDay, meteredResponse, type Tokens } from "./usage.ts";

export const publicOutputLimit = 1_024;

export function reserveUsage(
  kind: "model" | "embedding" | "browser" | "web",
  mission?: string,
  tokens?: Tokens,
  sql: CloudflareContext["storage"]["sql"] = getCloudflareContext().storage.sql,
  groupSize = 1,
) {
  return account(
    workerEnv,
    publicTelegram,
    sql,
    kind,
    mission,
    tokens,
    groupSize,
  );
}

export class PublicModelBudget extends DurableObject {
  reserve(personal = 0) {
    return this.#reserve("usage", personal);
  }

  reserveResearch(personal = 0) {
    return this.#reserve("research", personal);
  }

  reserveMail(personal = 0) {
    return this.#reserve("email", personal);
  }

  reserveBrowser(personal = 0) {
    return this.#reserve("browser", personal);
  }

  #reserve(key: Lane, personal: number) {
    const today = utcDay();
    const { kv } = this.ctx.storage;
    const usage = kv.get<{ day: number; calls: number }>(key);
    const calls = usage?.day === today ? usage.calls : 0;
    const cost = kv.get<{ day: number; amount: number }>("estimate");
    const budget = capacity(
      key,
      calls,
      cost?.day === today ? cost.amount : 0,
      personal,
      workerEnv.PUBLIC_DAILY_BUDGET_CENTS,
    );
    if (!budget.allowed) {
      return false;
    }
    kv.put("estimate", { day: today, amount: budget.next });
    kv.put(key, { day: today, calls: calls + 1 });
    return true;
  }
}

declare global {
  namespace Cloudflare {
    interface Env {
      PUBLIC_DAILY_BUDGET_CENTS?: string;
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
      const scoped = readerMessages(sql, inputs["messages"]);
      const payload = { ...inputs };
      if (scoped) {
        payload["messages"] = scoped;
        delete payload["tools"];
        delete payload["tool_choice"];
      }
      const tokens = {
        input: Math.ceil(JSON.stringify(payload).length / 3.5),
        output: guest ? publicOutputLimit : 16384,
      };
      if (!(await account(env, guest, sql, "model", undefined, tokens))) {
        throw new Error(publicModelBudgetError);
      }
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
