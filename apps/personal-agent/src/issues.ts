import { observe } from "@flue/runtime";
import { isPublicModelBudgetExhausted } from "./model.ts";

type Operation =
  | "http"
  | "chat"
  | "tool"
  | "browser"
  | "alarm"
  | "search"
  | "telegram";

export function reportIssue(operation: Operation, status?: number) {
  const reference = crypto.randomUUID();
  console.error(new Error(`Lava ${operation} failure`), { reference, status });
  return reference;
}

observe((event) => {
  if (
    event.type === "submission_settled" &&
    event.outcome === "failed" &&
    !isPublicModelBudgetExhausted(event.error)
  ) {
    reportIssue("chat");
  }
  if (event.type === "tool" && event.isError) {
    reportIssue("tool");
  }
});
