import type { z } from "zod";
import type { accountContracts } from "../src/account-management";
import type { AccountsView } from "../src/dashboard/src/client/agent-account-settings";
import type { ProviderKey } from "../src/dashboard/src/client/provider-keys";

type Routes = typeof accountContracts;
type Matches<Expected, Actual extends Expected> = Actual;
type Body<K extends Exclude<keyof Routes, "create" | "signIn">> = z.infer<
  Routes[K]["responses"][200]
>;
type Payer = { payer: "member" | "workspace" };
type List = Pick<AccountsView, "accounts" | "providers" | "admin" | "offAgents" | "canManage">;
type DeviceStatus = { state: "pending" | "signed-in" | "denied" | "expired" };
export type SignInResponses = [
  Matches<{ error: string }, z.infer<Routes["signIn"]["responses"][400]>>,
  Matches<DeviceStatus, Body<"poll">>,
  Matches<{ ok: true; revoked?: false }, Body<"signOut">>,
  Matches<
    { ok: true },
    Body<"token" | "finish" | "save" | "removeKey" | "saveWorkspace" | "removeWorkspace">
  >,
  Matches<
    { error: string; notice?: { text: string; url: string } },
    z.infer<Routes["finish"]["responses"][409]>
  >,
];
export type AccountResponses = [
  Matches<List, Body<"list">>,
  Matches<{ id: string; agent: string }, z.infer<Routes["create"]["responses"][201]>>,
  Matches<Payer & { machines?: boolean; keys?: ProviderKey[] }, Body<"payer">>,
  Matches<Payer, Body<"setPayer">>,
  Matches<{ ok: true }, Body<"enabled" | "extraUsage">>,
  Matches<{ ok: true; revoked?: false }, Body<"remove">>,
  Matches<{ ok: true; acceptedBy: string; acceptedAt: number }, Body<"notice">>,
];
