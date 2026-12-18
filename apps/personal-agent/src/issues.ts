import { observe } from "@flue/runtime";

type Operation =
  | "http"
  | "chat"
  | "tool"
  | "browser"
  | "alarm"
  | "search"
  | "telegram";

export function reportIssue(
  operation: Operation,
  reference: string = crypto.randomUUID(),
) {
  console.error(new Error(`Laval ${operation} failure`), { reference });
  return reference;
}

observe((event) => {
  if (event.type === "submission_settled" && event.outcome === "failed") {
    reportIssue("chat", event.submissionId);
  }
  if (event.type === "tool" && event.isError) {
    reportIssue("tool");
  }
});
