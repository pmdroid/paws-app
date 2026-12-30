import type { z } from "zod";
import type { workspaceContracts as routes } from "../src/workspace";
import type { listWorkspaceInvites, listUserWorkspaces } from "../src/db";
import type { listDecisions, decisionAnswers } from "../src/decisions";
import type { WorkspaceMemberRow } from "../src/dashboard/src/client/workspace-members";
import type { AuditEntry } from "../src/dashboard/src/client/workspace-audit";
type Routes = typeof routes;
type Body<T extends { responses: { 200: z.ZodType } }> = z.infer<T["responses"][200]>;
type Matches<T, R extends T> = R;
type Decisions = {
  decisions: Awaited<ReturnType<typeof listDecisions>>;
  answers: Awaited<ReturnType<typeof decisionAnswers>>;
};
type Repos = { repositories: { repository: string; teamId: string }[] };
export type WorkspaceResponses = [
  Matches<{ workspaces: Awaited<ReturnType<typeof listUserWorkspaces>> }, Body<Routes["list"]>>,
  Matches<{ members: WorkspaceMemberRow[] }, Body<Routes["members"]>>,
  Matches<{ entries: AuditEntry[]; nextBefore: number | null }, Body<Routes["audit"]>>,
  Matches<Repos, Body<Routes["repositories"]>>,
  Matches<{ invites: Awaited<ReturnType<typeof listWorkspaceInvites>> }, Body<Routes["invites"]>>,
  Matches<Decisions, Body<Routes["decisions"]>>,
  Matches<{ id: string }, Body<Routes["decide"]>>,
  Matches<
    { ok: true },
    Body<Routes["select" | "logout" | "changeMember" | "replace" | "invite" | "revoke"]>
  >,
];
