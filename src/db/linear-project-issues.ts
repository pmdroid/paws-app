import { and, eq, isNotNull } from "drizzle-orm";
import { LINEAR_PROVIDER } from "../core";
import type { Q } from "./db";

type LinearIssueScope = { organizationId: string; id: string };

// Security: Work the Linear plugin started has no Linear session. Its workspace must be the one of the Linear organization that asks.
export const pluginIssueWhere = (q: Q, scope: LinearIssueScope) =>
  and(
    eq(q.t.workItem.issueProvider, LINEAR_PROVIDER),
    eq(q.t.workItem.issueExternalId, scope.id),
    isNotNull(q.t.workItem.issueInstance),
    eq(q.t.workspace.linearOrganizationId, scope.organizationId),
  );
