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
import type { PersonalVm } from "../src/dashboard/src/client/vm-costs";
import type { VmSpend } from "../src/dashboard/src/client/vm-spend";

type Routes = typeof issueVmContracts & typeof vmLimitContracts;
type Fits<View, Actual extends View> = Actual;
type Body<T extends { responses: { 200: z.ZodType } }> = z.infer<T["responses"][200]>;
type List = { vms: (IssueVmRow | (PersonalVm & { own: true }))[]; allowance: IssueVmAllowanceView };
type Spend = VmSpend & { memberMonthlyLimitUsd: number; prices: Record<string, number | null> };
export type Responses = [
  Fits<List, Body<Routes["list"]>>,
  Fits<{ members: IssueVmMemberView[] }, Body<Routes["members"]>>,
  Fits<
    { grant: IssueVmGrantView },
    z.infer<Routes["create"]["responses"][201]> | Body<Routes["revoke"]>
  >,
  Fits<string[], Body<Routes["order" | "saveOrder"]>>,
  Fits<VmSpend, Body<Routes["ownSpend"]>>,
  Fits<Spend, Body<Routes["spend" | "saveSpend"]>>,
  Fits<IssueVmSettings, Body<Routes["limits" | "saveLimits"]>>,
];
