export const LOW_BUDGET_FRACTION = 0.2;

export function linearBudgetIsLow(
  budget: {
    requestsRemaining: number | null;
    requestsLimit: number | null;
    requestsResetMs: number | null;
  } | null,
  now: number,
): boolean {
  if (budget === null) return false;
  const { requestsRemaining, requestsLimit, requestsResetMs } = budget;
  if (requestsRemaining === null || requestsLimit === null || requestsLimit <= 0) return false;
  if (requestsResetMs !== null && now >= requestsResetMs) return false;
  return requestsRemaining / requestsLimit < LOW_BUDGET_FRACTION;
}
