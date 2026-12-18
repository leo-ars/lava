export const assistantModelId = "@cf/deepseek-ai/deepseek-v4.1-flash-1214";
export const publicModelBudgetError =
  "Public Lava daily model budget exhausted.";

export function isPublicModelBudgetExhausted(error: unknown) {
  return (
    typeof error === "object" &&
    error !== null &&
    "meta" in error &&
    typeof error.meta === "object" &&
    error.meta !== null &&
    "reason" in error.meta &&
    error.meta.reason === publicModelBudgetError
  );
}
