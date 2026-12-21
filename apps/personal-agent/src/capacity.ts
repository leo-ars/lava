export type Lane = "usage" | "research" | "browser" | "email";
const hardLimits = { usage: 100, research: 10, browser: 10, email: 50 };
// Conservative planning weights in millionths of a dollar, not actual invoices.
const unit = { usage: 10000, research: 20000, browser: 50000, email: 1000 };
export function capacity(
  lane: Lane,
  count: number,
  spent: number,
  personal: number,
  cents?: string,
) {
  const ceiling = Number(cents ?? "175") * 10000;
  const next = spent + unit[lane];
  const pressure = Math.max(count / hardLimits[lane], spent / ceiling);
  const share = pressure >= 0.9 ? 0.05 : pressure >= 0.7 ? 0.12 : 1;
  return {
    allowed:
      Number.isSafeInteger(ceiling) &&
      next <= ceiling &&
      count < hardLimits[lane] &&
      personal < Math.ceil(hardLimits[lane] * share),
    next,
  };
}
