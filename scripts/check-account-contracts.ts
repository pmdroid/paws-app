import type { z } from "zod";
import type { accountContracts } from "../src/account-management";
import type { AccountsView } from "../src/dashboard/src/client/agent-account-settings";
import type { ProviderKey } from "../src/dashboard/src/client/provider-keys";

type Routes = typeof accountContracts;
type Matches<Expected, Actual extends Expected> = Actual;
type Body<K extends Exclude<keyof Routes, "create">> = z.infer<Routes[K]["responses"][200]>;
type Payer = { payer: "member" | "workspace" };
type List = Pick<AccountsView, "accounts" | "providers" | "admin" | "offAgents" | "canManage">;
export type AccountResponses = [
  Matches<List, Body<"list">>,
  Matches<{ id: string; agent: string }, z.infer<Routes["create"]["responses"][201]>>,
  Matches<Payer & { machines?: boolean; keys?: ProviderKey[] }, Body<"payer">>,
  Matches<Payer, Body<"setPayer">>,
  Matches<{ ok: true }, Body<"enabled" | "extraUsage">>,
  Matches<{ ok: true; revoked?: false }, Body<"remove">>,
  Matches<{ ok: true; acceptedBy: string; acceptedAt: number }, Body<"notice">>,
];
