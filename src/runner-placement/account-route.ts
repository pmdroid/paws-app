import { isRoutedAccount } from "../core";

type SignIn = {
  id: string;
  agent: string;
  signInMethod: string | null;
  modelPin: string | null;
  position: number;
};

export function matchingAccounts(accounts: SignIn[], model?: string | null, accountId?: string) {
  const routed = (a: SignIn) => isRoutedAccount(a.agent, a.signInMethod, a.modelPin);
  if (!accounts.some(routed)) return null;
  const ordered = accounts.toSorted((a, b) => a.position - b.position);
  const requested = model ? ordered.find((a) => a.modelPin === model) : undefined;
  const selected = accountId ? ordered.find((a) => a.id === accountId) : (requested ?? ordered[0]);
  if (!selected) return [];
  if (!routed(selected)) return requested ? [] : ordered.filter((a) => !routed(a)).map((a) => a.id);
  if (
    !selected.modelPin ||
    selected.signInMethod !== "openrouter" ||
    (model && model !== selected.modelPin)
  )
    return [];
  return ordered
    .filter(
      (a) =>
        a.signInMethod === selected.signInMethod &&
        a.modelPin === selected.modelPin &&
        (!accountId || a.id === accountId),
    )
    .map((a) => a.id);
}
