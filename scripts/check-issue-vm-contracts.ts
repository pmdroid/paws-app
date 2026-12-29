import type { z } from "zod";
import type {
  issueVmContracts,
  IssueVmAllowanceView,
  IssueVmGrantView,
  IssueVmMemberView,
} from "../src/issue-vm";
import type { vmLimitContracts } from "../src/settings";
import type { IssueVmSettings } from "../src/config";
import type { IssueVmRow } from "../src/dashboard/src/client/issue-vms";
import type { VmSpend } from "../src/dashboard/src/client/vm-spend";

type Routes = typeof issueVmContracts & typeof vmLimitContracts;
type Fits<View, Actual extends View> = Actual;
type Body<K extends Exclude<keyof Routes, "create">> = z.infer<Routes[K]["responses"][200]>;
type List = { vms: IssueVmRow[]; allowance: IssueVmAllowanceView };
type Spend = VmSpend & { memberMonthlyLimitUsd: number; prices: Record<string, number | null> };
export type Responses = [
  Fits<List, Body<"list">>,
  Fits<{ members: IssueVmMemberView[] }, Body<"members">>,
  Fits<{ grant: IssueVmGrantView }, z.infer<Routes["create"]["responses"][201]> | Body<"revoke">>,
  Fits<string[], Body<"order" | "saveOrder">>,
  Fits<VmSpend, Body<"ownSpend">>,
  Fits<Spend, Body<"spend" | "saveSpend">>,
  Fits<IssueVmSettings, Body<"limits" | "saveLimits">>,
];
